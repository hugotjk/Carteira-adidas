/**
 * Acompanhamento semanal da carteira.
 *
 * Toda vez que a carteira do app muda (nova "Data de Atualização"), o login master grava uma
 * FOTO compacta dela no Firebase (coleção "carteiraFotos"). A tela Acompanhamento compara duas
 * fotos (ou a última foto com a carteira atual) linha a linha e lista o que mudou:
 * sumiu, apareceu, quantidade mudou, cancelou, faturou, data mudou, bloqueio novo, atrasado.
 *
 * Linha = Pedido + Item + Material (as entregas parciais da mesma linha são somadas).
 * A foto guarda as quantidades em aberto / faturadas / canceladas de cada linha.
 *
 * Firebase: carteiraFotos/{AAAA-MM-DD} = resumo; carteiraFotos/{id}/partes/{n} = pedaços
 * do JSON compactado (gzip). Regras em firestore.rules (admin lê, master grava).
 */
import { gzipSync, gunzipSync, strToU8, strFromU8 } from "fflate";
import { collection, doc, getDoc, getDocs, setDoc, Bytes, writeBatch } from "firebase/firestore";
import { db } from "../firebase";
import { Order } from "../types";
import { normalizeHeader } from "./sheetColumns";
import { parseSheetDate } from "../lib/dates";

const COLECAO = "carteiraFotos";
const PARTE_MAX = 700 * 1024; // bytes por documento (limite do Firestore: 1 MB)

// ---------------------------------------------------------------------------
// Formato da foto (versão 1) — o script scripts/foto-carteira.py gera o mesmo formato
// ---------------------------------------------------------------------------

/** [pedido, item, mat, cust, loja, gestor, mes, aberto, faturado, cancelado, status, rdd, chegada, bloqueio, valorNF, ref, dataFat] */
export type LinhaFoto = [string, string, number, number, number, number, string, number, number, number, number, string, string, string, number, number, string];

export interface FotoCarteira {
  v: 1;
  /** AAAA-MM-DD da "Data de Atualização" da carteira */
  data: string;
  /** Data/hora da atualização, como veio na planilha */
  atualizacao: string;
  origem: "app" | "importado";
  mats: string[];
  descs: string[];   // mesma posição de mats
  custs: string[];
  custNomes: string[]; // mesma posição de custs
  lojas: string[];
  gestores: string[];
  sts: string[];
  refs: string[];
  /** SubGrupo de cada material (mesma posição de mats); fotos antigas podem não ter */
  subgrupos?: string[];
  linhas: LinhaFoto[];
}

export interface FotoResumo {
  id: string;
  data: string;
  atualizacao: string;
  origem: string;
  linhas: number;
  partes: number;
  criadoEm: string;
  criadoPor: string;
  /** Semana com problema na carteira: não entra como "semana anterior" padrão. */
  ignorada?: boolean;
}

// ---------------------------------------------------------------------------
// Montar a foto a partir da carteira do app
// ---------------------------------------------------------------------------

/** Cache dos nomes de coluna normalizados (a planilha tem ~60 colunas e 70 mil linhas). */
function leitor(row: Record<string, any>) {
  const mapa: Record<string, string> = {};
  for (const k of Object.keys(row || {})) mapa[normalizeHeader(k)] = k;
  return (nomes: string[]) => {
    for (const n of nomes) {
      const k = mapa[normalizeHeader(n)];
      if (k !== undefined) {
        const v = row[k];
        return v === null || v === undefined ? "" : String(v).trim();
      }
    }
    return "";
  };
}

const pad = (n: number) => String(n).padStart(2, "0");
const iso = (d: Date | null) => (d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : "");

/** "2026-12", "12/2026", "2026-12-01" → "2026-12" */
export function mesNormal(v: string): string {
  const s = String(v || "").trim();
  let m = s.match(/^(\d{4})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad(+m[2])}`;
  m = s.match(/^(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[2]}-${pad(+m[1])}`;
  const d = parseSheetDate(s);
  return d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}` : "";
}

const dataNormal = (v: string) => iso(parseSheetDate(v));
const inteiro = (v: string) => String(v || "").replace(/\.0+$/, "").trim();

function bloqueio(cred: string, mat: string, vend: string): string {
  const c = cred && cred !== "No Block" ? (cred === "Blocked" ? "C" : cred[0].toUpperCase()) : "";
  return (c ? c : "") + (mat === "Blocked" ? "M" : "") + (vend === "Blocked" ? "V" : "");
}

class Dic {
  lista: string[] = [];
  private idx = new Map<string, number>();
  pega(v: string): number {
    if (!v) return -1;
    let i = this.idx.get(v);
    if (i === undefined) { i = this.lista.length; this.lista.push(v); this.idx.set(v, i); }
    return i;
  }
}

export function montarFoto(orders: Order[], dataSourceDate: string, origem: "app" | "importado" = "app"): FotoCarteira {
  const d = parseSheetDate(dataSourceDate);
  const mats = new Dic(), custs = new Dic(), lojas = new Dic(), gestores = new Dic(), sts = new Dic(), refs = new Dic();
  const descs: string[] = [];
  const subgrupos: string[] = [];
  const custNomes: string[] = [];
  type Acc = { l: LinhaFoto; stAberto: Set<string> };
  const porChave = new Map<string, Acc>();

  for (const o of orders) {
    const row = o.originalRow || {};
    const f = leitor(row);
    const pedido = inteiro(o.pedido || f(["Pedido"]));
    const item = inteiro(f(["Item"]));
    const material = o.material;
    if (!material) continue;
    const chave = `${pedido}|${item}|${material}`;
    const status = (o.status || f(["Status"])).trim();
    const q = o.qtdeConfirmada || 0;
    const st = status.toLowerCase();

    let acc = porChave.get(chave);
    if (!acc) {
      const mi = mats.pega(material);
      if (descs[mi] === undefined) descs[mi] = o.materialDescription || "";
      if (!subgrupos[mi] && o.subGrupo) subgrupos[mi] = o.subGrupo;
      const cust = inteiro(o.customer || f(["Customer"]));
      const ci = custs.pega(cust);
      if (ci >= 0 && custNomes[ci] === undefined) custNomes[ci] = f(["Ship to Name", "Nome do Customer"]);
      acc = {
        l: [pedido, item, mi, ci, lojas.pega(o.loja), gestores.pega(o.gestor), "", 0, 0, 0, -1, "", "", "", 0,
          refs.pega(f(["Referência do Pedido", "Referencia do Pedido"])), ""],
        stAberto: new Set(),
      };
      porChave.set(chave, acc);
    }
    const l = acc.l;
    const mes = mesNormal(o.mesRecebMaterial || f(["Mês Receb do Material"]));
    if (mes > l[6]) l[6] = mes;
    if (st === "faturado") {
      l[8] += q;
      const df = dataNormal(f(["Data de Faturamento"]));
      if (df > l[16]) l[16] = df;
    } else if (st === "cancelado") {
      l[9] += q;
    } else {
      l[7] += q;
      acc.stAberto.add(status);
      const rdd = dataNormal(f(["Data de Programação", "Data de Programacao"]));
      if (rdd > l[11]) l[11] = rdd;
      const cheg = dataNormal(f(["Data de Cheg do Material"]));
      if (cheg > l[12]) l[12] = cheg;
      const b = bloqueio(f(["Bloqueio por Crédito", "Bloqueio por Credito"]), f(["Bloqueio de Material"]), f(["Bloqueio por Vendas"]));
      if (b) l[13] = Array.from(new Set((l[13] + b).split(""))).sort().join("");
    }
    l[14] += o.valorNF || 0;
  }

  const linhas: LinhaFoto[] = [];
  for (const { l, stAberto } of porChave.values()) {
    l[10] = sts.pega(Array.from(stAberto).sort().join(" / "));
    l[14] = Math.round(l[14] * 100) / 100;
    linhas.push(l);
  }
  return {
    v: 1,
    data: iso(d) || iso(new Date()),
    atualizacao: dataSourceDate || "",
    origem,
    mats: mats.lista, descs: mats.lista.map((_, i) => descs[i] || ""),
    custs: custs.lista, custNomes: custs.lista.map((_, i) => custNomes[i] || ""),
    lojas: lojas.lista, gestores: gestores.lista, sts: sts.lista, refs: refs.lista,
    subgrupos: mats.lista.map((_, i) => subgrupos[i] || ""),
    linhas,
  };
}

// ---------------------------------------------------------------------------
// Firebase
// ---------------------------------------------------------------------------

export async function listarFotos(): Promise<FotoResumo[]> {
  const snap = await getDocs(collection(db, COLECAO));
  const out: FotoResumo[] = [];
  snap.forEach((d) => out.push({ id: d.id, ...(d.data() as any) }));
  return out.sort((a, b) => b.data.localeCompare(a.data));
}

const cacheFotos = new Map<string, FotoCarteira>();

export async function carregarFoto(id: string): Promise<FotoCarteira> {
  const c = cacheFotos.get(id);
  if (c) return c;
  const resumo = await getDoc(doc(db, COLECAO, id));
  if (!resumo.exists()) throw new Error(`Foto ${id} não encontrada.`);
  const n = (resumo.data() as any).partes as number;
  const pedacos: Uint8Array[] = [];
  for (let i = 0; i < n; i++) {
    const p = await getDoc(doc(db, COLECAO, id, "partes", String(i)));
    if (!p.exists()) throw new Error(`Foto ${id}: parte ${i + 1} de ${n} não encontrada.`);
    pedacos.push((p.data().b as Bytes).toUint8Array());
  }
  const total = pedacos.reduce((s, p) => s + p.length, 0);
  const tudo = new Uint8Array(total);
  let pos = 0;
  for (const p of pedacos) { tudo.set(p, pos); pos += p.length; }
  const foto = JSON.parse(strFromU8(gunzipSync(tudo))) as FotoCarteira;
  cacheFotos.set(id, foto);
  return foto;
}

export function compactar(foto: FotoCarteira): Uint8Array {
  return gzipSync(strToU8(JSON.stringify(foto)), { level: 9 });
}

export function descompactar(bytes: Uint8Array): FotoCarteira {
  const foto = JSON.parse(strFromU8(gunzipSync(bytes))) as FotoCarteira;
  if (foto.v !== 1 || !Array.isArray(foto.linhas)) throw new Error("Arquivo não é uma foto de carteira válida.");
  return foto;
}

export async function salvarFoto(foto: FotoCarteira, quem: string): Promise<FotoResumo> {
  const bytes = compactar(foto);
  const partes: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += PARTE_MAX) partes.push(bytes.slice(i, i + PARTE_MAX));
  const id = foto.data;
  // partes primeiro; o resumo por último (só aparece na lista quando a foto está completa)
  for (let i = 0; i < partes.length; i++) {
    await setDoc(doc(db, COLECAO, id, "partes", String(i)), { b: Bytes.fromUint8Array(partes[i]) });
  }
  const resumo: Omit<FotoResumo, "id"> = {
    data: foto.data, atualizacao: foto.atualizacao, origem: foto.origem, linhas: foto.linhas.length,
    partes: partes.length, criadoEm: new Date().toISOString(), criadoPor: quem,
  };
  await setDoc(doc(db, COLECAO, id), resumo);
  cacheFotos.set(id, foto);
  return { id, ...resumo };
}

/** Marca/desmarca a semana como "com problema" (a comparação padrão pula essa foto). */
export async function marcarIgnorada(id: string, ignorada: boolean) {
  await setDoc(doc(db, COLECAO, id), { ignorada }, { merge: true });
}

export async function apagarFoto(id: string, partes: number) {
  const b = writeBatch(db);
  for (let i = 0; i < Math.max(partes, 1); i++) b.delete(doc(db, COLECAO, id, "partes", String(i)));
  b.delete(doc(db, COLECAO, id));
  await b.commit();
  cacheFotos.delete(id);
}

/** Grava a foto da carteira atual se ainda não existir foto dessa data (chamado no login master). */
export async function garantirFotoAtual(orders: Order[], dataSourceDate: string | null, quem: string): Promise<FotoResumo | null> {
  if (!orders.length || !dataSourceDate) return null;
  const d = parseSheetDate(dataSourceDate);
  if (!d) return null;
  const id = iso(d);
  const existe = await getDoc(doc(db, COLECAO, id));
  if (existe.exists()) return null;
  return salvarFoto(montarFoto(orders, dataSourceDate, "app"), quem);
}

// ---------------------------------------------------------------------------
// Comparação
// ---------------------------------------------------------------------------

export type TipoAlerta =
  | "sumiu" | "apareceu" | "caiu" | "subiu" | "cancelado" | "faturado"
  | "adiou" | "antecipou" | "chegada" | "bloqueio" | "atrasado" | "travado";

export const TIPOS: { id: TipoAlerta; nome: string; ajuda: string; grave: boolean }[] = [
  { id: "sumiu", nome: "Sumiu", ajuda: "Estava em aberto e não está mais na carteira, sem faturar nem cancelar.", grave: true },
  { id: "apareceu", nome: "Apareceu", ajuda: "Linha nova que não estava na carteira anterior.", grave: true },
  { id: "caiu", nome: "Quantidade caiu", ajuda: "A quantidade da linha diminuiu sem cancelamento.", grave: true },
  { id: "subiu", nome: "Quantidade subiu", ajuda: "A quantidade da linha aumentou.", grave: false },
  { id: "cancelado", nome: "Cancelado na semana", ajuda: "Peças que passaram para Cancelado.", grave: true },
  { id: "faturado", nome: "Faturado na semana", ajuda: "Peças que passaram para Faturado.", grave: false },
  { id: "adiou", nome: "Mês de recebimento adiado", ajuda: "O Mês Receb. do Material passou para depois.", grave: true },
  { id: "antecipou", nome: "Mês de recebimento antecipado", ajuda: "O Mês Receb. do Material passou para antes.", grave: false },
  { id: "chegada", nome: "Chegada do material adiada", ajuda: "A Data de Chegada do Material passou mais de 7 dias para frente.", grave: false },
  { id: "bloqueio", nome: "Bloqueio novo", ajuda: "Linha em aberto que ganhou bloqueio de crédito ou de vendas.", grave: true },
  { id: "atrasado", nome: "Atrasado", ajuda: "Ainda em aberto com o mês de recebimento já passado.", grave: true },
  { id: "travado", nome: "Disponível travado no crédito", ajuda: "Disponível ou liberado, mas com bloqueio de crédito.", grave: true },
];

export interface Alerta {
  tipo: TipoAlerta;
  /** O que mudou, para filtrar (ex.: "Sem explicação", "Trocou de pedido") */
  motivo: string;
  detalhe: string;
  subgrupo: string;
  pedido: string;
  item: string;
  material: string;
  descricao: string;
  loja: string;
  gestor: string;
  customer: string;
  mesAntes: string;
  mesAgora: string;
  statusAntes: string;
  statusAgora: string;
  qtdAntes: number;
  qtdAgora: number;
  pecas: number;
  valor: number;
  referencia: string;
  /** loja do par (troca de pedido / transferência) */
  par?: string;
}

interface Lin {
  chave: string; pedido: string; item: string; material: string; descricao: string; subgrupo: string;
  customer: string; custNome: string; loja: string; gestor: string; mes: string;
  aberto: number; faturado: number; cancelado: number; status: string; rdd: string; chegada: string;
  bloqueio: string; valor: number; ref: string;
}

function linhasDe(f: FotoCarteira): Map<string, Lin> {
  const m = new Map<string, Lin>();
  for (const l of f.linhas) {
    const material = f.mats[l[2]] || "";
    const chave = `${l[0]}|${l[1]}|${material}`;
    m.set(chave, {
      chave, pedido: l[0], item: l[1], material, descricao: f.descs[l[2]] || "", subgrupo: f.subgrupos?.[l[2]] || "",
      customer: f.custs[l[3]] || "", custNome: f.custNomes[l[3]] || "",
      loja: f.lojas[l[4]] || "", gestor: f.gestores[l[5]] || "", mes: l[6],
      aberto: l[7], faturado: l[8], cancelado: l[9], status: f.sts[l[10]] || "",
      rdd: l[11], chegada: l[12], bloqueio: l[13], valor: l[14], ref: f.refs[l[15]] || "",
    });
  }
  return m;
}

const fmtMes = (m: string) => (m ? `${m.slice(5, 7)}/${m.slice(2, 4)}` : "");
const dias = (a: string, b: string) => Math.round((new Date(b).getTime() - new Date(a).getTime()) / 86400000);

export interface OpcoesComparacao {
  /** só linhas com Mês Receb. (antes ou agora) nestes meses (AAAA-MM); vazio = todos */
  meses: string[];
  /** SubGrupo por material, da carteira atual (para fotos sem subgrupo) */
  subgrupoPorMaterial?: Map<string, string>;
  /** loja/gestor por customer da carteira atual, para fotos importadas sem loja */
  lojaPorCustomer?: Map<string, { loja: string; gestor: string }>;
}

export function comparar(antes: FotoCarteira, agora: FotoCarteira, op: OpcoesComparacao): Alerta[] {
  const A = linhasDe(antes), B = linhasDe(agora);
  const meses = new Set(op.meses || []);
  const noEscopo = (a?: Lin, b?: Lin) => meses.size === 0 || (!!a && meses.has(a.mes)) || (!!b && meses.has(b.mes));
  const unit = (l: Lin) => { const t = l.aberto + l.faturado + l.cancelado; return t ? l.valor / t : 0; };

  const lojaDe = (l: Lin) => {
    if (l.loja) return { loja: l.loja, gestor: l.gestor };
    const x = op.lojaPorCustomer?.get(l.customer);
    return x || { loja: l.custNome || l.customer, gestor: "" };
  };
  // loja/gestor da linha: a versão mais nova que tiver
  const base = (tipo: TipoAlerta, a: Lin | undefined, b: Lin | undefined, pecas: number, detalhe: string, motivo = ""): Alerta => {
    const l = (b || a)!;
    const lb = b ? lojaDe(b) : null; const la = a ? lojaDe(a) : null;
    const lg = lb && lb.gestor ? lb : la && la.gestor ? la : (lb || la)!;
    return {
      tipo, motivo, detalhe, pedido: l.pedido, item: l.item, material: l.material, descricao: l.descricao || a?.descricao || "",
      subgrupo: l.subgrupo || a?.subgrupo || op.subgrupoPorMaterial?.get(l.material) || "",
      loja: lg.loja, gestor: lg.gestor, customer: l.customer,
      mesAntes: a?.mes || "", mesAgora: b?.mes || "", statusAntes: a?.status || "", statusAgora: b?.status || "",
      qtdAntes: a ? a.aberto + a.faturado + a.cancelado : 0, qtdAgora: b ? b.aberto + b.faturado + b.cancelado : 0,
      pecas, valor: Math.round(pecas * unit(l) * 100) / 100, referencia: l.ref || a?.ref || "",
    };
  };

  const out: Alerta[] = [];
  const sumiu: Alerta[] = [], apareceu: Alerta[] = [], caiu: Alerta[] = [];

  for (const [k, a] of A) {
    const b = B.get(k);
    if (!noEscopo(a, b)) continue;
    if (!b) {
      if (a.aberto > 0) sumiu.push(base("sumiu", a, undefined, a.aberto, `${a.aberto} pç em aberto (${a.status})`));
      continue;
    }
    const ta = a.aberto + a.faturado + a.cancelado, tb = b.aberto + b.faturado + b.cancelado;
    if (tb < ta) caiu.push(base("caiu", a, b, ta - tb, `${ta} → ${tb} pç`));
    if (tb > ta) out.push(base("subiu", a, b, tb - ta, `${ta} → ${tb} pç`));
    if (b.cancelado > a.cancelado) out.push(base("cancelado", a, b, b.cancelado - a.cancelado, `${b.cancelado - a.cancelado} pç canceladas`, a.aberto > 0 ? "Estava em aberto" : "Outro"));
    if (b.faturado > a.faturado) out.push(base("faturado", a, b, b.faturado - a.faturado, `${b.faturado - a.faturado} pç faturadas`, "Linha existente"));
    if (b.aberto > 0 && a.mes && b.mes && b.mes !== a.mes) {
      out.push(base(b.mes > a.mes ? "adiou" : "antecipou", a, b, b.aberto, `${fmtMes(a.mes)} → ${fmtMes(b.mes)}`, `${fmtMes(a.mes)} → ${fmtMes(b.mes)}`));
    }
    if (b.aberto > 0 && a.chegada && b.chegada && dias(a.chegada, b.chegada) > 7) {
      out.push(base("chegada", a, b, b.aberto, `${a.chegada.split("-").reverse().join("/")} → ${b.chegada.split("-").reverse().join("/")} (+${dias(a.chegada, b.chegada)} dias)`, dias(a.chegada, b.chegada) > 30 ? "Mais de 30 dias" : "8 a 30 dias"));
    }
    const novoBloq = (s: string) => s.replace(/M/g, "");
    if (b.aberto > 0 && /dispon|liberad/i.test(b.status) && novoBloq(b.bloqueio) && !novoBloq(a.bloqueio)) {
      out.push(base("bloqueio", a, b, b.aberto, b.bloqueio.includes("V") ? "bloqueio de vendas" : "bloqueio de crédito", b.bloqueio.includes("V") ? "Vendas" : "Crédito"));
    }
  }
  for (const [k, b] of B) {
    if (A.has(k) || !noEscopo(undefined, b)) continue;
    const t = b.aberto + b.faturado + b.cancelado;
    if (t > 0) apareceu.push(base("apareceu", undefined, b, t, `${t} pç (${b.status || (b.faturado ? "Faturado" : "Cancelado")})`));
    if (b.faturado > 0) out.push(base("faturado", undefined, b, b.faturado, `${b.faturado} pç faturadas (linha nova)`, "Linha nova"));
  }

  // Sumiu (ou quantidade caiu) x apareceu: mesmo material na mesma loja = trocou de pedido;
  // em outra loja com a mesma quantidade = possível transferência
  const livres = new Map<string, Alerta[]>();
  for (const x of apareceu) {
    const l = livres.get(x.material) || [];
    l.push(x); livres.set(x.material, l);
  }
  const usar = (x: Alerta, cand: Alerta) => {
    const lst = livres.get(x.material)!; lst.splice(lst.indexOf(cand), 1);
  };
  // Ordem da busca: mesma loja (customer ou nome da loja sem INATIVA/NAOUSAR) → mesmo gestor → qualquer loja.
  // Dentro de cada nível, primeiro a mesma quantidade.
  const lojaBase = (x: Alerta) => x.loja.replace(/\s+(INATIVA|NAOUSAR)\s*$/i, "").trim().toUpperCase();
  const mesmaLoja = (s: Alerta, c: Alerta) => c.customer === s.customer || (!!c.loja && lojaBase(c) === lojaBase(s));
  const mesmoGestor = (s: Alerta, c: Alerta) => !!c.gestor && c.gestor === s.gestor;
  type Nivel = "loja" | "gestor" | "outro";
  const regras: [Nivel, (s: Alerta, c: Alerta) => boolean][] = [
    ["loja", (s, c) => mesmaLoja(s, c) && c.pecas === s.pecas],
    ["loja", (s, c) => mesmaLoja(s, c)],
    ["gestor", (s, c) => mesmoGestor(s, c) && c.pecas === s.pecas],
    ["gestor", (s, c) => mesmoGestor(s, c)],
    ["outro", (s, c) => c.pecas === s.pecas],
  ];
  // Uma perda pode ser explicada por mais de uma linha nova (ex.: 20 pç viram 10 + 10) e vice-versa.
  const restoP = new Map<Alerta, number>(), restoG = new Map<Alerta, number>();
  const pares = new Map<Alerta, { outro: Alerta; pecas: number; nivel: Nivel }[]>();
  const perdas = [...sumiu, ...caiu];
  for (const x of perdas) restoP.set(x, x.pecas);
  for (const x of apareceu) restoG.set(x, x.pecas);
  const liga = (s: Alerta, c: Alerta, q: number, nivel: Nivel) => {
    restoP.set(s, restoP.get(s)! - q); restoG.set(c, restoG.get(c)! - q);
    (pares.get(s) || pares.set(s, []).get(s)!).push({ outro: c, pecas: q, nivel });
    (pares.get(c) || pares.set(c, []).get(c)!).push({ outro: s, pecas: q, nivel });
  };
  for (const [nivel, regra, exata] of regras.map(([n, r], i) => [n, r, i % 2 === 0 || n === "outro"] as const)) {
    for (const s of perdas) {
      const cands = (livres.get(s.material) || []).filter((c) => restoG.get(c)! > 0 && regra(s, c));
      for (const c of cands) {
        const rp = restoP.get(s)!, rg = restoG.get(c)!;
        if (rp <= 0) break;
        if (exata && rg !== rp) continue;
        liga(s, c, Math.min(rp, rg), nivel);
      }
    }
  }
  const MOTIVO: Record<Nivel, string> = { loja: "Trocou de pedido", gestor: "Transferência mesmo gestor", outro: "Transferência outro gestor" };
  const descreve = (x: Alerta, ps: { outro: Alerta; pecas: number; nivel: Nivel }[], seta: string) => {
    const partes: string[] = [];
    for (const nivel of ["loja", "gestor", "outro"] as Nivel[]) {
      const g = ps.filter((p) => p.nivel === nivel);
      if (!g.length) continue;
      if (nivel === "loja") {
        const outraLoja = g.find((p) => p.outro.loja && x.loja && p.outro.loja !== x.loja);
        partes.push(`Trocou de pedido ${seta} ${g.map((p) => `${p.outro.pedido} (${p.pecas} pç)`).join(", ")}` +
          (outraLoja ? ` · ${seta === "→" ? `${x.loja} → ${outraLoja.outro.loja}` : `${outraLoja.outro.loja} → ${x.loja}`}` : ""));
      } else {
        partes.push(`Possível transferência ${seta} ${g.map((p) => `${p.outro.loja} (${p.pecas} pç${nivel === "outro" ? `, ${p.outro.gestor || "?"}` : ""})`).join(", ")}` +
          (nivel === "gestor" ? " · mesmo gestor" : " · outro gestor"));
      }
    }
    return partes.join(" + ");
  };
  for (const s of perdas) {
    const ps = pares.get(s) || [];
    const ini = s.tipo === "caiu" ? `${s.detalhe} · ` : "";
    const sobra = restoP.get(s)!;
    if (!ps.length) {
      s.motivo = s.tipo === "caiu" ? "Sem cancelamento" : "Sem explicação";
      s.detalhe = s.tipo === "caiu" ? `${s.detalhe} · sem cancelamento` : `Sem explicação · ${s.detalhe}`;
      continue;
    }
    s.motivo = sobra > 0 ? (s.tipo === "caiu" ? "Sem cancelamento" : "Sem explicação") : MOTIVO[ps[0].nivel];
    s.par = ps[0].outro.loja;
    s.detalhe = ini + descreve(s, ps, "→") + (sobra > 0 ? ` · ${sobra} pç sem explicação` : "");
  }
  for (const c of apareceu) {
    const ps = pares.get(c) || [];
    if (!ps.length) continue;
    const sobra = restoG.get(c)!;
    c.motivo = sobra > 0 ? "Pedido novo" : MOTIVO[ps[0].nivel];
    c.par = ps[0].outro.loja;
    c.detalhe = descreve(c, ps, "←") + (sobra > 0 ? ` · ${sobra} pç de pedido novo` : "");
  }
  const parDe = pares;
  for (const c of apareceu) if (!parDe.has(c)) { c.motivo = "Pedido novo"; c.detalhe = `Pedido novo · ${c.detalhe}`; }
  out.push(...sumiu, ...caiu, ...apareceu);

  // Estado na carteira mais nova
  const hoje = agora.data.slice(0, 7);
  for (const b of B.values()) {
    if (b.aberto <= 0 || !noEscopo(undefined, b)) continue;
    if (b.mes && b.mes < hoje) out.push(base("atrasado", A.get(b.chave), b, b.aberto, `receb. ${fmtMes(b.mes)} · ${b.status}`, b.status));
    if (/dispon|liberad/i.test(b.status) && /[CS]/.test(b.bloqueio.replace(/M|V/g, "")) ) {
      out.push(base("travado", A.get(b.chave), b, b.aberto, `${b.status} · crédito bloqueado`, b.status));
    }
  }
  return out;
}

/** Material → SubGrupo a partir da carteira atual do app. */
export function subgruposPorMaterial(orders: Order[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const o of orders) if (o.material && o.subGrupo && !m.has(o.material)) m.set(o.material, o.subGrupo);
  return m;
}

/** Meses de recebimento (AAAA-MM) que aparecem nas fotos. */
export function mesesDasFotos(...fotos: (FotoCarteira | null)[]): string[] {
  const s = new Set<string>();
  for (const f of fotos) if (f) for (const l of f.linhas) if (l[6]) s.add(l[6]);
  return Array.from(s).sort();
}

/** Customer → loja/gestor a partir da carteira atual do app. */
export function lojasPorCustomer(orders: Order[]): Map<string, { loja: string; gestor: string }> {
  const m = new Map<string, { loja: string; gestor: string }>();
  for (const o of orders) {
    const c = inteiro(o.customer || "");
    if (c && o.loja && !m.has(c)) m.set(c, { loja: o.loja, gestor: o.gestor });
  }
  return m;
}
