// Prospecção ativa por lista (7/12): o Dr. Wesley sobe uma planilha, o sistema limpa a lista e a Iara
// faz o primeiro contato pelo TERCEIRO número (linha "prospeccao"), em gotas, variando o texto de cada
// mensagem a partir do modelo que ele escreveu. Quem responde entra no funil aguardando triagem.
import { getDb, getSetting, setSetting, savePendingApproval, saveMessage } from '../memory/db';
import { criarMensagem } from '../ia';
import { enviarProativo, descadastrado, consumoHoje } from '../vendas/disparo';
import { modoCalibragem, sistemaPausado } from '../responder/send';
import { bloqueioDeLinha, linhaProspeccaoAtiva } from '../config/linhas';
import { publico } from './motor';

let pronto = false;
function db() {
  const d = getDb();
  if (!pronto) {
    d.exec(`CREATE TABLE IF NOT EXISTS prosp_listas (id INTEGER PRIMARY KEY AUTOINCREMENT, nome TEXT NOT NULL, ativo INTEGER DEFAULT 0, modelo TEXT DEFAULT '', modelo2 TEXT DEFAULT '', apos2 INTEGER DEFAULT 7, aprovar INTEGER DEFAULT 1, pausa TEXT, quem TEXT, criado_em INTEGER DEFAULT (unixepoch()));
      CREATE TABLE IF NOT EXISTS prosp_contatos (id INTEGER PRIMARY KEY AUTOINCREMENT, lista INTEGER NOT NULL, phone TEXT NOT NULL, nome TEXT, dados TEXT, status TEXT DEFAULT 'pronto', tentativas INTEGER DEFAULT 0, ultimo_envio INTEGER, respondeu_em INTEGER);
      CREATE INDEX IF NOT EXISTS prosp_contatos_phone ON prosp_contatos(phone); CREATE INDEX IF NOT EXISTS prosp_contatos_lista ON prosp_contatos(lista, status);`);
    pronto = true;
  }
  return d;
}
// Mesmo formato dos telefones do sistema: 55 + DDD + número, sem o 9 extra nos DDDs acima de 30
export function normalizarTelefone(v: unknown): string | null {
  let t = String(v ?? '').replace(/\D/g, '').replace(/^0+/, '');
  if (t.length === 10 || t.length === 11) t = '55' + t;
  if (!/^55\d{10,11}$/.test(t)) return null;
  const ddd = parseInt(t.slice(2, 4), 10);
  if (ddd < 11) return null;
  if (t.length === 13 && t[4] !== '9') return null;
  if (t.length === 13 && ddd > 30) t = t.slice(0, 4) + t.slice(5);
  if (t.length === 12 && ddd <= 30 && /^[6-9]/.test(t.slice(4))) t = t.slice(0, 4) + '9' + t.slice(4);
  return t;
}
// quem pediu para não receber, com ou sem o 9 no número
const saiu = (t: string) => descadastrado(t) || (t.length === 12 && descadastrado(t.slice(0, 4) + '9' + t.slice(4))) || (t.length === 13 && descadastrado(t.slice(0, 4) + t.slice(5)));
const chave10 = (t: string) => t.slice(2, 4) + t.slice(-8); // DDD + 8 últimos: compara com ou sem o 9

function acharColuna(cab: string[], re: RegExp) { return cab.find(c => re.test(c.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase())) || null; }
export async function analisar(linhas: Array<Record<string, unknown>>) {
  const cab = Object.keys(linhas[0] || {});
  const colTel = acharColuna(cab, /telefone|celular|whats|fone|numero|contato/), colNome = acharColuna(cab, /^nome|cliente|produtor|razao|responsavel/);
  if (!colTel) return { erro: 'Não achei a coluna do telefone. Use um cabeçalho como "Telefone", "Celular" ou "WhatsApp".', colunas: cab };
  const pub = await publico(true);
  const noCRM = new Set(pub.contatos.map(c => chave10(c.tel.length >= 12 ? c.tel : '55' + c.tel)));
  const comConversa = new Set((db().prepare('SELECT DISTINCT phone FROM messages').all() as any[]).map(r => String(r.phone).replace(/\D/g, '')).filter(p => p.length >= 12).map(chave10));
  const emOutras = new Set((db().prepare('SELECT phone FROM prosp_contatos').all() as any[]).map(r => chave10(r.phone)));
  const vistos = new Set<string>(), prontos: Array<{ phone: string; nome: string | null; dados: Record<string, string> }> = [];
  const fora = { invalido: 0, repetido: 0, jaNoSistema: 0, jaConversou: 0, outraLista: 0, pediuParaSair: 0 };
  for (const l of linhas.slice(0, 5000)) {
    const tel = normalizarTelefone(l[colTel]);
    if (!tel) { fora.invalido++; continue; }
    const k = chave10(tel);
    if (vistos.has(k)) { fora.repetido++; continue; } vistos.add(k);
    if (saiu(tel)) { fora.pediuParaSair++; continue; }
    if (noCRM.has(k)) { fora.jaNoSistema++; continue; }
    if (comConversa.has(k)) { fora.jaConversou++; continue; }
    if (emOutras.has(k)) { fora.outraLista++; continue; }
    const dados: Record<string, string> = {};
    for (const c of cab) { if (c === colTel || c === colNome) continue; const v = String(l[c] ?? '').trim(); if (v) dados[c.slice(0, 40)] = v.slice(0, 200); }
    prontos.push({ phone: tel, nome: colNome ? String(l[colNome] ?? '').trim().slice(0, 80) || null : null, dados });
  }
  return { colTel, colNome, total: linhas.length, prontos, fora };
}
export async function importar(nome: string, linhas: Array<Record<string, unknown>>, quem: string) {
  const a: any = await analisar(linhas); if (a.erro) return a;
  if (!a.prontos.length) return { erro: 'Nenhum contato novo nesta planilha depois da limpeza.', fora: a.fora };
  const d = db(), id = Number(d.prepare('INSERT INTO prosp_listas (nome, quem) VALUES (?, ?)').run(String(nome || 'Lista').trim().slice(0, 60) || 'Lista', quem).lastInsertRowid);
  const ins = d.prepare('INSERT INTO prosp_contatos (lista, phone, nome, dados) VALUES (?, ?, ?, ?)');
  d.transaction(() => { for (const c of a.prontos) ins.run(id, c.phone, c.nome, JSON.stringify(c.dados)); })();
  return { ok: true, id, importados: a.prontos.length, fora: a.fora };
}

export function limiteDiario(): number { return Math.max(0, Math.min(50, Number(getSetting('prosp_limite') || 10))); }
export function salvarLimite(n: number) { setSetting('prosp_limite', String(Math.max(0, Math.min(50, Math.round(Number(n) || 0))))); }
export function listas() {
  const d = db();
  return (d.prepare('SELECT * FROM prosp_listas ORDER BY id DESC').all() as any[]).map(l => {
    const c: Record<string, number> = {}; (d.prepare('SELECT status, COUNT(*) n FROM prosp_contatos WHERE lista = ? GROUP BY status').all(l.id) as any[]).forEach(r => { c[r.status] = r.n; });
    const total = Object.values(c).reduce((x, y) => x + y, 0), abordados = total - (c.pronto || 0);
    return { ...l, ativo: !!l.ativo, aprovar: !!l.aprovar, total, prontos: c.pronto || 0, abordados, responderam: c.respondeu || 0, semResposta: c.sem_resposta || 0, pediramSair: c.descadastrado || 0, falhas: c.falha || 0, aguardando: (c.enviado || 0) + (c.aprovacao || 0) };
  });
}
export function salvarLista(id: number, b: any) {
  const d = db(), l = d.prepare('SELECT * FROM prosp_listas WHERE id = ?').get(id) as any; if (!l) return { erro: 'Lista não encontrada.' };
  const v = { nome: typeof b.nome === 'string' ? b.nome.trim().slice(0, 60) || l.nome : l.nome, ativo: typeof b.ativo === 'boolean' ? (b.ativo ? 1 : 0) : l.ativo, modelo: typeof b.modelo === 'string' ? b.modelo.trim().slice(0, 1200) : l.modelo,
    modelo2: typeof b.modelo2 === 'string' ? b.modelo2.trim().slice(0, 1200) : l.modelo2, apos2: [2, 7, 15, 30].includes(Number(b.apos2)) ? Number(b.apos2) : l.apos2, aprovar: typeof b.aprovar === 'boolean' ? (b.aprovar ? 1 : 0) : l.aprovar };
  if (v.ativo && !v.modelo) return { erro: 'Escreva o modelo da primeira mensagem antes de ligar a lista.' };
  d.prepare('UPDATE prosp_listas SET nome = ?, ativo = ?, modelo = ?, modelo2 = ?, apos2 = ?, aprovar = ?, pausa = CASE WHEN ? = 1 THEN NULL ELSE pausa END WHERE id = ?').run(v.nome, v.ativo, v.modelo, v.modelo2, v.apos2, v.aprovar, v.ativo, id);
  return { ok: true };
}
export function removerLista(id: number) { const d = db(); d.prepare('DELETE FROM prosp_contatos WHERE lista = ?').run(id); d.prepare('DELETE FROM prosp_listas WHERE id = ?').run(id); return { ok: true }; }
export function contatosDaLista(id: number) { return db().prepare('SELECT phone, nome, status, tentativas, ultimo_envio, respondeu_em FROM prosp_contatos WHERE lista = ? ORDER BY CASE status WHEN \'respondeu\' THEN 0 WHEN \'enviado\' THEN 1 ELSE 2 END, id LIMIT 500').all(id); }

// A Iara reescreve o modelo para ESTA pessoa: mesmo sentido, palavras diferentes a cada envio
export async function variar(modelo: string, nome: string | null, dados: Record<string, string>, segunda = false): Promise<string | null> {
  const pedido = `Reescreva a mensagem-modelo abaixo para enviar por WhatsApp a UMA pessoa que ainda não conhece o escritório do Dr. Wesley Veiga (advogado do agro em Campo Mourão/PR). Quem escreve é a Iara, secretária virtual do escritório.
MODELO DO DR. WESLEY (mantenha o sentido, a intenção e qualquer informação concreta dele):
"""${modelo}"""
Regras:
- Diga o mesmo com OUTRAS palavras e outra ordem de frases: duas pessoas nunca podem receber o mesmo texto. Varie a saudação, o jeito de se apresentar e o fecho.
- Use o que se sabe desta pessoa (abaixo) de forma natural, sem parecer ficha: nome, cidade, cultura. Se não houver dado, não invente.
- Identifique-se no começo (Iara, do escritório do Dr. Wesley Veiga) e diga de onde vem o contato só se o modelo disser.
- Não prometa resultado, não ofereça desconto, não use tom de propaganda, não escreva link nem número de telefone.
- ${segunda ? 'É a SEGUNDA e última tentativa: curta, sem cobrança, deixando a porta aberta.' : 'Termine com uma pergunta simples, que a pessoa responda com uma palavra.'}
- Inclua, no fim, uma frase curta dizendo que, se preferir não receber mensagens, é só avisar.
- Curta (3 a 5 linhas). Português simples do interior do Paraná.
Pessoa: nome ${nome || 'desconhecido (cumprimente sem nome)'}${Object.keys(dados).length ? '; ' + Object.entries(dados).slice(0, 8).map(([k, v]) => k + ': ' + v).join('; ') : ''}
Responda SOMENTE com o texto da mensagem.`;
  const r = await criarMensagem('rapido', { max_tokens: 400, essencial: false, messages: [{ role: 'user', content: pedido }] });
  const b = r.content[0]; const t = b && b.type === 'text' ? b.text.trim().replace(/^"+|"+$/g, '') : '';
  return t || null;
}

// Uma mensagem por rodada, dentro do teto próprio da prospecção
export async function rodarProspeccao(): Promise<{ status: string; lista?: number; phone?: string }> {
  if (sistemaPausado()) return { status: 'pausado' };
  if (!linhaProspeccaoAtiva()) return { status: 'sem_numero' };
  const d = db(), ativas = d.prepare('SELECT * FROM prosp_listas WHERE ativo = 1 AND pausa IS NULL').all() as any[];
  if (!ativas.length) return { status: 'desligado' };
  const h = Number(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false })), ds = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' })).getDay();
  if (h < 9 || h >= 18 || ds === 0 || ds === 6) return { status: 'fora_da_janela' };
  if (consumoHoje().freio) return { status: 'freio' };
  const hoje = (d.prepare("SELECT COUNT(*) n FROM prosp_contatos WHERE ultimo_envio > unixepoch('now','start of day','-3 hours')").get() as any).n;
  if (hoje >= limiteDiario()) return { status: 'teto_diario' };
  const agora = Math.floor(Date.now() / 1000);
  for (const l of ativas) {
    // Sem nenhuma resposta depois de 30 abordagens: para sozinha (lista ruim queima o número)
    const st = d.prepare("SELECT SUM(CASE WHEN status != 'pronto' THEN 1 ELSE 0 END) ab, SUM(CASE WHEN status = 'respondeu' THEN 1 ELSE 0 END) re FROM prosp_contatos WHERE lista = ?").get(l.id) as any;
    if ((st.ab || 0) >= 30 && !(st.re || 0)) { d.prepare('UPDATE prosp_listas SET pausa = ? WHERE id = ?').run('Parada automática: 30 abordagens e nenhuma resposta.', l.id); continue; }
    // quem já recebeu a 1ª e passou do prazo sem responder: 2ª tentativa (se houver) ou encerra
    const venc = d.prepare("SELECT * FROM prosp_contatos WHERE lista = ? AND status = 'enviado' AND ultimo_envio < ? ORDER BY ultimo_envio LIMIT 20").all(l.id, agora - l.apos2 * 86400) as any[];
    let alvo: any = null, segunda = false;
    for (const c of venc) { if (c.tentativas >= 2 || !l.modelo2) d.prepare("UPDATE prosp_contatos SET status = 'sem_resposta' WHERE id = ?").run(c.id); else if (!alvo) { alvo = c; segunda = true; } }
    if (!alvo) alvo = d.prepare("SELECT * FROM prosp_contatos WHERE lista = ? AND status = 'pronto' ORDER BY id LIMIT 1").get(l.id);
    if (!alvo) continue;
    if (saiu(alvo.phone)) { d.prepare("UPDATE prosp_contatos SET status = 'descadastrado' WHERE id = ?").run(alvo.id); continue; }
    if (await bloqueioDeLinha(alvo.phone, 'prospeccao')) return { status: 'sem_numero' };
    const texto = await variar(segunda ? l.modelo2 : l.modelo, alvo.nome, JSON.parse(alvo.dados || '{}'), segunda).catch(() => null);
    if (!texto) return { status: 'sem_texto' };
    const marcar = (status: string) => d.prepare('UPDATE prosp_contatos SET status = ?, tentativas = tentativas + 1, ultimo_envio = ? WHERE id = ?').run(status, agora, alvo.id);
    if (l.aprovar || modoCalibragem()) {
      savePendingApproval(alvo.phone, texto, JSON.stringify({ funcao: 'prospeccao', lista: l.id, regra: 'Prospecção: ' + l.nome + (segunda ? ' — 2ª tentativa' : ' — 1º contato'), mensagemCliente: '' }));
      marcar('enviado'); return { status: 'rascunho', lista: l.id, phone: alvo.phone };
    }
    const r = await enviarProativo(alvo.phone, texto, { prioridade: 'campanha', tipo: 'prospeccao', retomada: true });
    if (r.status === 'enviado' || r.status === 'na_fila') { saveMessage(alvo.phone, 'iara', (r as any).texto || texto); marcar('enviado'); return { status: r.status, lista: l.id, phone: alvo.phone }; }
    if (r.status === 'link_na_retomada' || r.status === 'duplicado_no_dia') continue;
    return { status: r.status };
  }
  return { status: 'nada' };
}

// Chegou mensagem de alguém de uma lista: marca a resposta e põe no funil (aguardando triagem)
export function aoReceber(phone: string): void {
  try {
    const p = String(phone).replace(/\D/g, ''); if (p.length < 12) return;
    const d = db(), v = [p]; if (p.length === 13) v.push(p.slice(0, 4) + p.slice(5)); if (p.length === 12) v.push(p.slice(0, 4) + '9' + p.slice(4));
    const c = d.prepare(`SELECT c.*, l.nome AS lista_nome FROM prosp_contatos c JOIN prosp_listas l ON l.id = c.lista WHERE c.phone IN (${v.map(() => '?').join(',')}) AND c.status IN ('enviado','sem_resposta') ORDER BY c.id DESC LIMIT 1`).get(...v) as any;
    if (!c) return;
    d.prepare("UPDATE prosp_contatos SET status = 'respondeu', respondeu_em = unixepoch() WHERE id = ?").run(c.id);
    const url = process.env.CRM_URL, chave = process.env.CRM_API_KEY; if (!url || !chave) return;
    fetch(url.replace(/\/$/, '') + '/api/integracao/prospeccao/respondeu', { method: 'POST', headers: { 'x-api-key': chave, 'Content-Type': 'application/json' },
      body: JSON.stringify({ telefone: p, lista: c.lista_nome, nome: c.nome, dados: JSON.parse(c.dados || '{}') }), signal: AbortSignal.timeout(15000) }).catch(e => console.error('[prospeccao] aviso ao CRM:', (e as Error).message));
  } catch (e) { console.error('[prospeccao] aoReceber:', (e as Error).message); }
}
