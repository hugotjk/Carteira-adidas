import React from "react";
import * as XLSX from "xlsx-js-style";
import { Loader2, Download, Upload, Camera, Trash2, AlertTriangle, Search, RefreshCw, ChevronDown, Check } from "lucide-react";
import { useData } from "../context/DataContext";
import { useAuth } from "../context/AuthContext";
import { cn, formatCurrency, formatNumber } from "../lib/utils";
import { salvarArquivo } from "../lib/salvarArquivo";
import {
  Alerta, FotoCarteira, FotoResumo, TIPOS, TipoAlerta,
  apagarFoto, carregarFoto, marcarIgnorada, comparar, descompactar, listarFotos, lojasPorCustomer, montarFoto, salvarFoto,
  mesesDasFotos, subgruposPorMaterial,
} from "../services/carteiraFotos";

const ATUAL = "__atual__";
const nomeMes = (m: string) => {
  const n = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];
  return `${n[+m.slice(5, 7) - 1]}/${m.slice(2, 4)}`;
};
const dataBR = (d: string) => (d ? d.slice(0, 10).split("-").reverse().join("/") : "");
const POR_PAGINA = 200;

type Opcao = { valor: string; rotulo: string; pecas: number };

/** Lista com caixas de marcar. Nada marcado = todos. Opções na ordem recebida (maior quantidade primeiro). */
const MultiFiltro: React.FC<{
  titulo: string; opcoes: Opcao[]; marcados: string[]; onChange: (v: string[]) => void; largura?: string;
  atalhos?: { rotulo: string; valores: string[] }[];
}> = ({ titulo, opcoes, marcados, onChange, largura, atalhos }) => {
  const [aberto, setAberto] = React.useState(false);
  const [q, setQ] = React.useState("");
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!aberto) return;
    const fora = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setAberto(false); };
    document.addEventListener("mousedown", fora);
    return () => document.removeEventListener("mousedown", fora);
  }, [aberto]);
  const sel = new Set(marcados);
  const vis = opcoes.filter((o) => !q || o.rotulo.toLowerCase().includes(q.toLowerCase()));
  const texto = marcados.length === 0 ? "Todos" : marcados.length === 1 ? (opcoes.find((o) => o.valor === marcados[0])?.rotulo || marcados[0]) : `${marcados.length} selecionados`;
  const alterna = (v: string) => onChange(sel.has(v) ? marcados.filter((x) => x !== v) : [...marcados, v]);
  return (
    <div className="space-y-1 relative" ref={ref}>
      <div className="text-[10px] font-bold text-gray-500 uppercase">{titulo}</div>
      <button onClick={() => setAberto(!aberto)}
        className={cn("h-9 rounded-xl border bg-white px-3 text-xs font-bold flex items-center gap-2 justify-between", largura || "min-w-[120px] max-w-[220px]",
          marcados.length ? "border-black" : "border-gray-200")}>
        <span className="truncate">{texto}</span><ChevronDown size={13} className="shrink-0" />
      </button>
      {aberto && (
        <div className="absolute z-30 mt-1 w-72 bg-white rounded-xl border border-gray-200 shadow-xl p-2 space-y-1">
          {opcoes.length > 8 && <input autoFocus className="w-full h-8 rounded-lg border border-gray-200 px-2 text-xs" placeholder="Buscar…" value={q} onChange={(e) => setQ(e.target.value)} />}
          <div className="flex flex-wrap gap-1">
            <button onClick={() => onChange([])} className="text-[10px] font-bold px-2 py-1 rounded-lg bg-gray-100 hover:bg-gray-200">Todos</button>
            {atalhos?.map((a) => <button key={a.rotulo} onClick={() => onChange(a.valores)} className="text-[10px] font-bold px-2 py-1 rounded-lg bg-gray-100 hover:bg-gray-200">{a.rotulo}</button>)}
          </div>
          <div className="max-h-72 overflow-auto">
            {vis.map((o) => (
              <label key={o.valor} className="flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-gray-50 cursor-pointer text-xs">
                <span className={cn("w-4 h-4 rounded border flex items-center justify-center shrink-0", sel.has(o.valor) ? "bg-black border-black text-white" : "border-gray-300")}>
                  {sel.has(o.valor) && <Check size={11} />}
                </span>
                <input type="checkbox" className="hidden" checked={sel.has(o.valor)} onChange={() => alterna(o.valor)} />
                <span className="flex-1 truncate">{o.rotulo}</span>
                <span className="text-[10px] text-gray-400 whitespace-nowrap">{o.pecas ? `${formatNumber(o.pecas)} pç` : ""}</span>
              </label>
            ))}
            {!vis.length && <div className="text-xs text-gray-400 p-2">Nada aqui.</div>}
          </div>
        </div>
      )}
    </div>
  );
};

const AcompanhamentoPage: React.FC = () => {
  const { rawOrders, dataSourceDate, loading } = useData();
  const { userProfile } = useAuth();
  const master = userProfile?.role === "master";

  const [fotos, setFotos] = React.useState<FotoResumo[] | null>(null);
  const [erro, setErro] = React.useState<string | null>(null);
  const [aviso, setAviso] = React.useState<string | null>(null);
  const [idA, setIdA] = React.useState<string>("");
  const [idB, setIdB] = React.useState<string>(ATUAL);
  const [meses, setMeses] = React.useState<string[] | null>(null);
  const [tipo, setTipo] = React.useState<TipoAlerta>("sumiu");
  const [gestores, setGestores] = React.useState<string[]>([]);
  const [lojasSel, setLojasSel] = React.useState<string[]>([]);
  const [subgrupos, setSubgrupos] = React.useState<string[]>([]);
  const [motivos, setMotivos] = React.useState<string[]>([]);
  const [busca, setBusca] = React.useState("");
  const [mostrar, setMostrar] = React.useState(POR_PAGINA);
  const [ocupado, setOcupado] = React.useState<string | null>(null);
  const [fotoA, setFotoA] = React.useState<FotoCarteira | null>(null);
  const [fotoB, setFotoB] = React.useState<FotoCarteira | null>(null);
  const arquivoRef = React.useRef<HTMLInputElement>(null);

  const atual = React.useMemo(
    () => (rawOrders.length && dataSourceDate ? montarFoto(rawOrders, dataSourceDate, "app") : null),
    [rawOrders, dataSourceDate],
  );
  const mapaLojas = React.useMemo(() => lojasPorCustomer(rawOrders), [rawOrders]);
  const mapaSub = React.useMemo(() => subgruposPorMaterial(rawOrders), [rawOrders]);
  const mesesDisp = React.useMemo(() => mesesDasFotos(fotoA, fotoB), [fotoA, fotoB]);
  const desdeDez = React.useMemo(() => mesesDisp.filter((m) => m >= "2026-12"), [mesesDisp]);
  // padrão: recebimento a partir de dez/26
  const mesesSel = meses ?? desdeDez;

  const recarregar = React.useCallback(async () => {
    try {
      setErro(null);
      setFotos(await listarFotos());
    } catch (e: any) {
      setErro(`Não foi possível ler as fotos salvas: ${e?.message || e}`);
      setFotos([]);
    }
  }, []);
  React.useEffect(() => { recarregar(); }, [recarregar]);

  // Foto "antes" padrão: a mais recente anterior à carteira comparada
  React.useEffect(() => {
    if (!fotos || idA) return;
    const dataB = idB === ATUAL ? atual?.data || "9999" : idB;
    // pula as semanas marcadas "com problema"
    const ant = fotos.find((f) => f.data < dataB && !f.ignorada);
    if (ant) setIdA(ant.id);
  }, [fotos, idA, idB, atual]);

  React.useEffect(() => {
    let vivo = true;
    setFotoA(null);
    if (!idA) return;
    setOcupado("Carregando foto…");
    carregarFoto(idA).then((f) => vivo && setFotoA(f)).catch((e) => vivo && setErro(String(e?.message || e))).finally(() => vivo && setOcupado(null));
    return () => { vivo = false; };
  }, [idA]);

  React.useEffect(() => {
    let vivo = true;
    if (idB === ATUAL) { setFotoB(atual); return; }
    setFotoB(null);
    setOcupado("Carregando foto…");
    carregarFoto(idB).then((f) => vivo && setFotoB(f)).catch((e) => vivo && setErro(String(e?.message || e))).finally(() => vivo && setOcupado(null));
    return () => { vivo = false; };
  }, [idB, atual]);

  const alertas = React.useMemo<Alerta[]>(() => {
    if (!fotoA || !fotoB) return [];
    return comparar(fotoA, fotoB, { meses: mesesSel, lojaPorCustomer: mapaLojas, subgrupoPorMaterial: mapaSub });
  }, [fotoA, fotoB, mesesSel, mapaLojas, mapaSub]);

  // filtros: cada um conta peças com os outros filtros aplicados (opções do maior para o menor)
  type Dim = "gestor" | "loja" | "subgrupo" | "motivo";
  const valorDe = (a: Alerta, d: Dim) => (d === "gestor" ? a.gestor : d === "loja" ? a.loja : d === "subgrupo" ? a.subgrupo : a.motivo) || "";
  const marc: Record<Dim, string[]> = { gestor: gestores, loja: lojasSel, subgrupo: subgrupos, motivo: motivos };
  const passa = (a: Alerta, menos?: Dim) => {
    for (const d of ["gestor", "loja", "subgrupo", "motivo"] as Dim[]) {
      if (d === menos || d === "motivo" && a.tipo !== tipo) continue;
      const m = marc[d];
      if (m.length && !m.includes(valorDe(a, d))) return false;
    }
    return true;
  };
  const textoOk = React.useCallback((a: Alerta) => {
    const b = busca.trim().toLowerCase();
    return !b || `${a.material} ${a.descricao} ${a.pedido} ${a.referencia} ${a.detalhe}`.toLowerCase().includes(b);
  }, [busca]);

  const filtrados = React.useMemo(
    () => alertas.filter((a) => textoOk(a) && passa(a)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [alertas, gestores, lojasSel, subgrupos, motivos, tipo, textoOk]);

  const opcoesDe = (d: Dim): Opcao[] => {
    const m = new Map<string, number>();
    for (const a of alertas) {
      if (a.tipo !== tipo || !textoOk(a) || !passa(a, d)) continue;
      const v = valorDe(a, d);
      if (!v) continue;
      m.set(v, (m.get(v) || 0) + a.pecas);
    }
    for (const v of marc[d]) if (!m.has(v)) m.set(v, 0);
    return Array.from(m.entries()).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([valor, pecas]) => ({ valor, rotulo: valor, pecas }));
  };

  const porTipo = React.useMemo(() => {
    const m = new Map<TipoAlerta, { linhas: number; pecas: number; valor: number }>();
    for (const t of TIPOS) m.set(t.id, { linhas: 0, pecas: 0, valor: 0 });
    for (const a of filtrados) { const x = m.get(a.tipo)!; x.linhas++; x.pecas += a.pecas; x.valor += a.valor; }
    return m;
  }, [filtrados]);

  const linhas = React.useMemo(
    () => filtrados.filter((a) => a.tipo === tipo).sort((x, y) => y.pecas - x.pecas || x.loja.localeCompare(y.loja)),
    [filtrados, tipo],
  );
  React.useEffect(() => setMostrar(POR_PAGINA), [tipo, gestores, lojasSel, subgrupos, motivos, busca, idA, idB, mesesSel]);
  React.useEffect(() => setMotivos([]), [tipo]);

  const resumoGestor = React.useMemo(() => {
    const m = new Map<string, { linhas: number; pecas: number }>();
    for (const a of linhas) { const g = a.gestor || "(sem gestor)"; const x = m.get(g) || { linhas: 0, pecas: 0 }; x.linhas++; x.pecas += a.pecas; m.set(g, x); }
    return Array.from(m.entries()).sort((a, b) => b[1].pecas - a[1].pecas);
  }, [linhas]);

  const exportar = async () => {
    const wb = XLSX.utils.book_new();
    const head = { font: { bold: true, color: { rgb: "FFFFFF" }, name: "Arial", sz: 10 }, fill: { fgColor: { rgb: "C00000" } } };
    const resumo: any[][] = [
      [`Acompanhamento da carteira: ${dataBR(fotoA?.data || "")} → ${idB === ATUAL ? `carteira atual (${dataBR(fotoB?.data || "")})` : dataBR(fotoB?.data || "")}`],
      [mesesSel.length ? `Mês de recebimento: ${mesesSel.map(nomeMes).join(", ")}` : "Todos os meses"],
      [[...gestores, ...lojasSel, ...subgrupos].length ? `Filtro: ${[...gestores, ...lojasSel, ...subgrupos].join(" · ")}` : ""],
      [],
      ["Alerta", "Linhas", "Peças", "Valor NF", "O que é"],
      ...TIPOS.map((t) => { const x = porTipo.get(t.id)!; return [t.nome, x.linhas, x.pecas, Math.round(x.valor), t.ajuda]; }),
    ];
    const ws = XLSX.utils.aoa_to_sheet(resumo);
    ["A5", "B5", "C5", "D5", "E5"].forEach((c) => { if (ws[c]) ws[c].s = head; });
    ws["!cols"] = [{ wch: 32 }, { wch: 9 }, { wch: 10 }, { wch: 14 }, { wch: 70 }];
    XLSX.utils.book_append_sheet(wb, ws, "Resumo");
    const cab = ["Gestor", "Loja", "Pedido", "Item", "Material", "Descrição", "SubGrupo", "Motivo", "O que mudou", "Peças", "Valor NF", "Mês receb. antes", "Mês receb. agora", "Status antes", "Status agora", "Qtde antes", "Qtde agora", "Referência do pedido", "Customer"];
    for (const t of TIPOS) {
      const ls = filtrados.filter((a) => a.tipo === t.id).sort((x, y) => y.pecas - x.pecas);
      if (!ls.length) continue;
      const s = XLSX.utils.aoa_to_sheet([cab, ...ls.map((a) => [a.gestor, a.loja, a.pedido, a.item, a.material, a.descricao, a.subgrupo, a.motivo, a.detalhe, a.pecas, a.valor,
        a.mesAntes, a.mesAgora, a.statusAntes, a.statusAgora, a.qtdAntes, a.qtdAgora, a.referencia, a.customer])]);
      cab.forEach((_, i) => { const c = XLSX.utils.encode_cell({ r: 0, c: i }); if (s[c]) s[c].s = head; });
      s["!cols"] = [14, 30, 12, 6, 9, 34, 14, 20, 46, 7, 11, 10, 10, 18, 18, 9, 9, 22, 12].map((w) => ({ wch: w }));
      s["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: ls.length, c: cab.length - 1 } }) };
      XLSX.utils.book_append_sheet(wb, s, t.nome.slice(0, 31));
    }
    const out = XLSX.write(wb, { type: "array", bookType: "xlsx" });
    await salvarArquivo(`Acompanhamento carteira ${fotoA?.data} x ${fotoB?.data}.xlsx`,
      new Blob([out], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  };

  const gravarAtual = async () => {
    if (!atual || !userProfile) return;
    setOcupado("Gravando foto da carteira atual…");
    try {
      const r = await salvarFoto(montarFoto(rawOrders, dataSourceDate || "", "app"), userProfile.email);
      setAviso(`Foto de ${dataBR(r.data)} gravada (${formatNumber(r.linhas)} linhas).`);
      await recarregar();
    } catch (e: any) { setErro(`Não foi possível gravar: ${e?.message || e}`); }
    setOcupado(null);
  };

  const importar = async (files: FileList | null) => {
    if (!files?.length || !userProfile) return;
    setOcupado("Importando fotos…");
    const feitos: string[] = [];
    try {
      for (const f of Array.from(files)) {
        const foto = descompactar(new Uint8Array(await f.arrayBuffer()));
        foto.origem = "importado";
        await salvarFoto(foto, userProfile.email);
        feitos.push(dataBR(foto.data));
      }
      setAviso(`Importado: ${feitos.join(", ")}.`);
      await recarregar();
    } catch (e: any) { setErro(`Não foi possível importar: ${e?.message || e}`); }
    if (arquivoRef.current) arquivoRef.current.value = "";
    setOcupado(null);
  };

  const alternarIgnorada = async (f: FotoResumo) => {
    try {
      await marcarIgnorada(f.id, !f.ignorada);
      if (!f.ignorada && idA === f.id) setIdA("");
      await recarregar();
    } catch (e: any) { setErro(`Não foi possível marcar: ${e?.message || e}`); }
  };

  const apagar = async (f: FotoResumo) => {
    if (!window.confirm(`Apagar a foto de ${dataBR(f.data)}? Não dá para desfazer.`)) return;
    setOcupado("Apagando…");
    try { await apagarFoto(f.id, f.partes); if (idA === f.id) setIdA(""); if (idB === f.id) setIdB(ATUAL); await recarregar(); }
    catch (e: any) { setErro(`Não foi possível apagar: ${e?.message || e}`); }
    setOcupado(null);
  };

  if (loading && !rawOrders.length) {
    return <div className="flex items-center justify-center min-h-[60vh]"><Loader2 className="animate-spin" size={28} /></div>;
  }

  const tipoInfo = TIPOS.find((t) => t.id === tipo)!;
  const sel = "h-9 rounded-xl border border-gray-200 bg-white px-3 text-xs font-bold";

  return (
    <div className="p-4 md:p-8 space-y-5">
      <div>
        <h1 className="text-2xl font-black tracking-tight">Acompanhamento da carteira</h1>
        <p className="text-xs text-gray-500 mt-1 max-w-3xl">
          Compara a carteira linha a linha (pedido + item + material) entre duas semanas e mostra o que mudou.
          A foto da semana é gravada sozinha quando o master abre o app com uma carteira nova.
        </p>
      </div>

      {erro && <div className="rounded-xl bg-red-50 text-red-700 text-xs p-3 flex gap-2"><AlertTriangle size={14} />{erro}</div>}
      {aviso && <div className="rounded-xl bg-green-50 text-green-800 text-xs p-3">{aviso}</div>}

      <div className="bg-white rounded-2xl border border-gray-100 p-4 flex flex-wrap gap-3 items-end">
        <label className="space-y-1"><div className="text-[10px] font-bold text-gray-500 uppercase">Semana anterior</div>
          <select className={sel} value={idA} onChange={(e) => setIdA(e.target.value)}>
            <option value="">—</option>
            {fotos?.map((f) => <option key={f.id} value={f.id}>{dataBR(f.data)}{f.ignorada ? " (com problema)" : ""}</option>)}
          </select>
        </label>
        <label className="space-y-1"><div className="text-[10px] font-bold text-gray-500 uppercase">Comparar com</div>
          <select className={sel} value={idB} onChange={(e) => setIdB(e.target.value)}>
            <option value={ATUAL}>Carteira atual {atual ? `(${dataBR(atual.data)})` : ""}</option>
            {fotos?.map((f) => <option key={f.id} value={f.id}>{dataBR(f.data)}{f.ignorada ? " (com problema)" : ""}</option>)}
          </select>
        </label>
        <MultiFiltro titulo="Mês de recebimento" opcoes={mesesDisp.map((m) => ({ valor: m, rotulo: nomeMes(m), pecas: 0 })).reverse()}
          marcados={mesesSel} onChange={setMeses}
          atalhos={[{ rotulo: "A partir de dez/26", valores: desdeDez }, { rotulo: "Até nov/26", valores: mesesDisp.filter((m) => m < "2026-12") }]} />
        <MultiFiltro titulo="O que mudou" opcoes={opcoesDe("motivo")} marcados={motivos} onChange={setMotivos} />
        <MultiFiltro titulo="Gestor" opcoes={opcoesDe("gestor")} marcados={gestores} onChange={(v) => { setGestores(v); setLojasSel([]); }} />
        <MultiFiltro titulo="Loja" opcoes={opcoesDe("loja")} marcados={lojasSel} onChange={setLojasSel} />
        <MultiFiltro titulo="SubGrupo" opcoes={opcoesDe("subgrupo")} marcados={subgrupos} onChange={setSubgrupos} />
        <label className="space-y-1 flex-1 min-w-[180px]"><div className="text-[10px] font-bold text-gray-500 uppercase">Buscar</div>
          <div className="relative"><Search size={13} className="absolute left-3 top-3 text-gray-400" />
            <input className={cn(sel, "w-full pl-8 font-medium")} placeholder="material, descrição, pedido…" value={busca} onChange={(e) => setBusca(e.target.value)} />
          </div>
        </label>
        <button onClick={exportar} disabled={!alertas.length} className="h-9 px-4 rounded-xl bg-black text-white text-xs font-bold flex items-center gap-2 disabled:opacity-40">
          <Download size={14} /> Excel
        </button>
      </div>

      {ocupado && <div className="text-xs text-gray-500 flex items-center gap-2"><Loader2 className="animate-spin" size={14} />{ocupado}</div>}

      {fotos && fotos.length === 0 && !ocupado && (
        <div className="rounded-2xl bg-amber-50 text-amber-900 text-xs p-4">
          Ainda não há fotos salvas. {master ? "Grave a foto da carteira atual ou importe as semanas anteriores (seção Fotos salvas, abaixo)." : "Ela é gravada quando o master abrir o app."}
        </div>
      )}
      {fotoA && fotoB && fotoA.data === fotoB.data && (
        <div className="rounded-2xl bg-amber-50 text-amber-900 text-xs p-4">As duas carteiras são da mesma data ({dataBR(fotoA.data)}). Escolha uma semana anterior.</div>
      )}

      {fotoA && fotoB && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-6 gap-3">
            {TIPOS.map((t) => {
              const x = porTipo.get(t.id)!;
              const ativo = t.id === tipo;
              return (
                <button key={t.id} onClick={() => setTipo(t.id)} title={t.ajuda}
                  className={cn("text-left rounded-2xl border p-3 transition-all",
                    ativo ? "bg-black text-white border-black" : "bg-white border-gray-100 hover:border-gray-300",
                    !ativo && t.grave && x.linhas > 0 && "border-red-200 bg-red-50/40")}>
                  <div className={cn("text-[10px] font-bold uppercase leading-tight", ativo ? "text-gray-300" : "text-gray-500")}>{t.nome}</div>
                  <div className="text-xl font-black mt-1">{formatNumber(x.pecas)} <span className="text-[10px] font-bold">pç</span></div>
                  <div className={cn("text-[10px]", ativo ? "text-gray-300" : "text-gray-400")}>{formatNumber(x.linhas)} linhas</div>
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-[1fr_260px] gap-4">
            <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
              <div className="p-4 border-b border-gray-100">
                <div className="font-black">{tipoInfo.nome}</div>
                <div className="text-xs text-gray-500">{tipoInfo.ajuda} {dataBR(fotoA.data)} → {dataBR(fotoB.data)}.</div>
              </div>
              <div className="overflow-auto max-h-[70vh]">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-gray-50 text-[10px] uppercase text-gray-500">
                    <tr>
                      <th className="text-left p-2">Gestor</th><th className="text-left p-2">Loja</th><th className="text-left p-2">Pedido / item</th>
                      <th className="text-left p-2">Material</th><th className="text-left p-2">O que mudou</th><th className="text-right p-2">Peças</th>
                      <th className="text-right p-2">Valor NF</th><th className="text-left p-2">Receb.</th><th className="text-left p-2">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {linhas.slice(0, mostrar).map((a, i) => (
                      <tr key={i} className="border-t border-gray-50 align-top">
                        <td className="p-2 font-bold whitespace-nowrap">{a.gestor}</td>
                        <td className="p-2">{a.loja}</td>
                        <td className="p-2 whitespace-nowrap">{a.pedido} / {a.item}<div className="text-[10px] text-gray-400 max-w-[160px] truncate">{a.referencia}</div></td>
                        <td className="p-2"><span className="font-bold">{a.material}</span><div className="text-[10px] text-gray-500 max-w-[220px]">{a.descricao}</div>{a.subgrupo && <div className="text-[9px] font-bold text-gray-400 uppercase">{a.subgrupo}</div>}</td>
                        <td className="p-2 min-w-[200px]">{a.detalhe}</td>
                        <td className="p-2 text-right font-bold">{formatNumber(a.pecas)}</td>
                        <td className="p-2 text-right whitespace-nowrap">{formatCurrency(a.valor)}</td>
                        <td className="p-2 whitespace-nowrap">{a.mesAntes && a.mesAgora && a.mesAntes !== a.mesAgora ? `${nomeMes(a.mesAntes)} → ${nomeMes(a.mesAgora)}` : nomeMesSafe(a.mesAgora || a.mesAntes)}</td>
                        <td className="p-2">{a.statusAgora || a.statusAntes}</td>
                      </tr>
                    ))}
                    {!linhas.length && <tr><td colSpan={9} className="p-6 text-center text-gray-400">Nada nesta semana.</td></tr>}
                  </tbody>
                </table>
              </div>
              {linhas.length > mostrar && (
                <button onClick={() => setMostrar((m) => m + POR_PAGINA)} className="w-full p-3 text-xs font-bold border-t border-gray-100 hover:bg-gray-50">
                  Mostrar mais ({formatNumber(linhas.length - mostrar)} restantes)
                </button>
              )}
            </div>

            <div className="bg-white rounded-2xl border border-gray-100 p-4 h-fit">
              <div className="font-black text-sm mb-2">Por gestor</div>
              <table className="w-full text-xs">
                <tbody>
                  {resumoGestor.map(([g, x]) => (
                    <tr key={g} className="border-t border-gray-50 cursor-pointer hover:bg-gray-50" onClick={() => { if (g !== "(sem gestor)") { setGestores([g]); setLojasSel([]); } }}>
                      <td className="py-1.5 font-bold">{g}</td>
                      <td className="py-1.5 text-right text-gray-500">{formatNumber(x.linhas)} l.</td>
                      <td className="py-1.5 text-right font-bold">{formatNumber(x.pecas)} pç</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {master && (
        <div className="bg-white rounded-2xl border border-gray-100 p-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2 justify-between">
            <div>
              <div className="font-black text-sm">Fotos salvas</div>
              <div className="text-[11px] text-gray-500">Uma por Data de Atualização da carteira. Só o master grava, importa e apaga. Marque "Semana com problema" quando a carteira vier com erro: a comparação padrão passa a usar a semana anterior a ela.</div>
            </div>
            <div className="flex gap-2">
              <button onClick={recarregar} className="h-9 px-3 rounded-xl border border-gray-200 text-xs font-bold flex items-center gap-1"><RefreshCw size={13} /></button>
              <button onClick={gravarAtual} disabled={!atual || !!ocupado} className="h-9 px-3 rounded-xl border border-gray-200 text-xs font-bold flex items-center gap-2 disabled:opacity-40">
                <Camera size={14} /> Gravar carteira atual
              </button>
              <button onClick={() => arquivoRef.current?.click()} disabled={!!ocupado} className="h-9 px-3 rounded-xl border border-gray-200 text-xs font-bold flex items-center gap-2 disabled:opacity-40">
                <Upload size={14} /> Importar fotos
              </button>
              <input ref={arquivoRef} type="file" accept=".gz" multiple hidden onChange={(e) => importar(e.target.files)} />
            </div>
          </div>
          <table className="w-full text-xs">
            <thead className="text-[10px] uppercase text-gray-500"><tr><th className="text-left py-1">Carteira de</th><th className="text-left">Origem</th><th className="text-right">Linhas</th><th className="text-left pl-4">Gravada em</th><th className="text-left">Semana com problema</th><th></th></tr></thead>
            <tbody>
              {fotos?.map((f) => (
                <tr key={f.id} className="border-t border-gray-50">
                  <td className="py-1.5 font-bold">{dataBR(f.data)}</td>
                  <td>{f.origem === "app" ? "app" : "importada"}</td>
                  <td className="text-right">{formatNumber(f.linhas)}</td>
                  <td className="pl-4 text-gray-500">{f.criadoEm ? new Date(f.criadoEm).toLocaleString("pt-BR") : ""} · {f.criadoPor}</td>
                  <td>
                    <label className="flex items-center gap-1.5 cursor-pointer" title="Marcada: a comparação padrão pula esta semana e usa a anterior">
                      <input type="checkbox" checked={!!f.ignorada} onChange={() => alternarIgnorada(f)} />
                      <span className={f.ignorada ? "text-red-600 font-bold" : "text-gray-400"}>{f.ignorada ? "pular" : "ok"}</span>
                    </label>
                  </td>
                  <td className="text-right"><button onClick={() => apagar(f)} className="p-1 text-gray-400 hover:text-red-600" title="Apagar"><Trash2 size={13} /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

const nomeMesSafe = (m: string) => (m ? nomeMes(m) : "");

export default AcompanhamentoPage;
