"""Gera a "foto" de uma carteira semanal no mesmo formato do app (src/services/carteiraFotos.ts),
para importar semanas antigas na tela Acompanhamento (botão "Importar fotos").

Uso: python3 scripts/foto-carteira.py "carteira adidas - 07.12.2026.xlsx" [mais arquivos...]
Gera, ao lado de cada arquivo, "foto-carteira-AAAA-MM-DD.json.gz".
"""
import sys, os, json, gzip, re
import pandas as pd

COLS = ['Pedido', 'Item', 'Material', 'Material Description', 'Customer', 'Ship to Name', 'Nome do Customer',
        'Loja', 'Gestor', 'Mês Receb do Material', 'Status', 'Qtde Confirmada', 'Valor NF', 'Data de Programação',
        'Data de Cheg do Material', 'Bloqueio por Crédito', 'Bloqueio de Material', 'Bloqueio por Vendas',
        'Referência do Pedido', 'Data de Faturamento', 'Data de Atualização', 'SubGrupo']


def txt(v):
    if v is None or (isinstance(v, float) and pd.isna(v)) or v is pd.NaT:
        return ''
    s = str(v).strip()
    return re.sub(r'\.0+$', '', s)


def data(v):
    if v is None or v == '' or (not isinstance(v, str) and pd.isna(v)):
        return ''
    d = pd.to_datetime(v, errors='coerce', dayfirst=isinstance(v, str) and '/' in v)
    return '' if pd.isna(d) else d.strftime('%Y-%m-%d')


def mes(v):
    s = txt(v)
    m = re.match(r'^(\d{4})-(\d{1,2})', s)
    if m:
        return f'{m[1]}-{int(m[2]):02d}'
    m = re.match(r'^(\d{1,2})/(\d{4})$', s)
    if m:
        return f'{m[2]}-{int(m[1]):02d}'
    d = data(v)
    return d[:7]


def bloqueio(cred, mat, vend):
    c = '' if not cred or cred == 'No Block' else ('C' if cred == 'Blocked' else cred[0].upper())
    return c + ('M' if mat == 'Blocked' else '') + ('V' if vend == 'Blocked' else '')


class Dic:
    def __init__(self):
        self.lista, self.idx = [], {}

    def pega(self, v):
        if not v:
            return -1
        if v not in self.idx:
            self.idx[v] = len(self.lista)
            self.lista.append(v)
        return self.idx[v]


def foto(path):
    xl = pd.ExcelFile(path)
    aba = 'Carteira' if 'Carteira' in xl.sheet_names else xl.sheet_names[0]
    d = pd.read_excel(xl, sheet_name=aba, usecols=lambda c: c in COLS, dtype=str)
    for c in COLS:
        if c not in d:
            d[c] = ''
    d = d.fillna('')
    atual = d['Data de Atualização'].iloc[0]
    mats, custs, lojas, gestores, sts, refs = Dic(), Dic(), Dic(), Dic(), Dic(), Dic()
    descs, cnomes, acc, subg = {}, {}, {}, {}
    for r in d.itertuples(index=False):
        r = dict(zip(d.columns, r))
        material = txt(r['Material'])
        if not material:
            continue
        pedido, item = txt(r['Pedido']), txt(r['Item'])
        k = f'{pedido}|{item}|{material}'
        st = txt(r['Status'])
        q = float(r['Qtde Confirmada'] or 0)
        if k not in acc:
            mi = mats.pega(material)
            descs.setdefault(mi, txt(r['Material Description']))
            if txt(r['SubGrupo']) and not subg.get(mi):
                subg[mi] = txt(r['SubGrupo'])
            ci = custs.pega(txt(r['Customer']))
            if ci >= 0:
                cnomes.setdefault(ci, txt(r['Ship to Name']) or txt(r['Nome do Customer']))
            acc[k] = [[pedido, item, mi, ci, lojas.pega(txt(r['Loja'])), gestores.pega(txt(r['Gestor'])), '', 0, 0, 0, -1, '', '', '', 0.0,
                       refs.pega(txt(r['Referência do Pedido'])), ''], set()]
        l, sa = acc[k]
        m = mes(r['Mês Receb do Material'])
        if m > l[6]:
            l[6] = m
        sl = st.lower()
        if sl == 'faturado':
            l[8] += q
            df = data(r['Data de Faturamento'])
            if df > l[16]:
                l[16] = df
        elif sl == 'cancelado':
            l[9] += q
        else:
            l[7] += q
            sa.add(st)
            for i, c in ((11, 'Data de Programação'), (12, 'Data de Cheg do Material')):
                v = data(r[c])
                if v > l[i]:
                    l[i] = v
            b = bloqueio(txt(r['Bloqueio por Crédito']), txt(r['Bloqueio de Material']), txt(r['Bloqueio por Vendas']))
            if b:
                l[13] = ''.join(sorted(set(l[13] + b)))
        l[14] += float(r['Valor NF'] or 0)
    linhas = []
    for l, sa in acc.values():
        l[10] = sts.pega(' / '.join(sorted(sa)))
        l[14] = round(l[14], 2)
        for i in (7, 8, 9):
            l[i] = int(l[i]) if float(l[i]).is_integer() else l[i]
        linhas.append(l)
    f = {'v': 1, 'data': data(atual), 'atualizacao': txt(atual), 'origem': 'importado',
         'mats': mats.lista, 'descs': [descs.get(i, '') for i in range(len(mats.lista))],
         'custs': custs.lista, 'custNomes': [cnomes.get(i, '') for i in range(len(custs.lista))],
         'lojas': lojas.lista, 'gestores': gestores.lista, 'sts': sts.lista, 'refs': refs.lista, 'subgrupos': [subg.get(i, '') for i in range(len(mats.lista))], 'linhas': linhas}
    out = os.path.join(os.path.dirname(os.path.abspath(path)), f"foto-carteira-{f['data']}.json.gz")
    with open(out, 'wb') as fh:
        fh.write(gzip.compress(json.dumps(f, ensure_ascii=False, separators=(',', ':')).encode(), 9))
    print(out, len(linhas), 'linhas', os.path.getsize(out), 'bytes')


if __name__ == '__main__':
    for p in sys.argv[1:]:
        foto(p)
