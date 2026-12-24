// Proteção contra banimento (5.4) e descadastro (4.11): TODO envio proativo (follow-up,
// cobrança de documentos, pós-venda, relacionamento, campanhas) passa por aqui.
// Respostas a quem escreveu não passam (não contam no limite).
import { getDb, getSetting, setSetting } from '../memory/db';
import { sendMessage, ResultadoEnvio } from '../responder/send';

export type Prioridade = 'lead_ativo' | 'posvenda' | 'campanha';
const SP = 'America/Sao_Paulo';
const hoje = () => new Date().toLocaleDateString('sv-SE', { timeZone: SP });
const norm = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

function tabela() {
  getDb().exec(`CREATE TABLE IF NOT EXISTS disparos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, dia TEXT NOT NULL, prioridade TEXT, tipo TEXT,
    texto TEXT, status TEXT, em INTEGER DEFAULT (unixepoch()));
    CREATE INDEX IF NOT EXISTS idx_disparos_dia ON disparos(dia);`);
}

// ===== Descadastro (4.11) =====
export function descadastrado(phone: string): boolean {
  const l: string[] = JSON.parse(getSetting('descadastro') || '[]');
  const t = phone.replace(/\D/g, '').slice(-10);
  return l.some(x => x.slice(-10) === t);
}
export function descadastrar(phone: string, motivo: 'parar' | 'exclusao') {
  const l: string[] = JSON.parse(getSetting('descadastro') || '[]');
  const t = phone.replace(/\D/g, '');
  if (!l.includes(t)) l.push(t);
  setSetting('descadastro', JSON.stringify(l));
  const m: Record<string, any> = JSON.parse(getSetting('descadastro_meta') || '{}');
  m[t] = { motivo, em: Date.now() };
  setSetting('descadastro_meta', JSON.stringify(m));
}
export function recadastrar(phone: string) {
  const t = phone.replace(/\D/g, '').slice(-10);
  setSetting('descadastro', JSON.stringify((JSON.parse(getSetting('descadastro') || '[]') as string[]).filter(x => x.slice(-10) !== t)));
}
const RX_PARAR = /\b(par[ae]m? de (me )?(mandar|enviar)|n[aã]o (quero|desejo) (mais )?receber|me (tir[ae]|remov[ae]|exclu[ai])\w* d[ae]s?s?[ae]? (lista|grupo|contatos?)|n[aã]o me (mande|envie|chame) mais|descadastr|sair da lista|stop\b)/i;
const RX_EXCLUSAO = /\b(apag(ue|uem|ar)|exclu(a|am|ir)|delet(e|em|ar)|remov(a|am|er))\b.{0,30}\b(meus? dados|minhas? informa|meu cadastro|meus documentos)|\blgpd\b/i;
export function pedidoDeDescadastro(texto: string): 'parar' | 'exclusao' | null {
  if (RX_EXCLUSAO.test(texto)) return 'exclusao';
  try { if (require('../config/ajustes').contemDaLista('parar', texto)) return 'parar'; } catch { /* sem ajustes */ }
  // "pare de mandar o boleto" fala de cobrança, não de descadastro
  if (RX_PARAR.test(texto) && !/boleto|cobran|parcela|fatura|juros/i.test(texto)) return 'parar';
  return null;
}

// ===== Limites e freios (5.4) — editáveis na tela Follow-up =====
export interface ConfigDisparo { limite: number; limiteLeads: number; intervaloMin: number; intervaloMax: number; inicio: number; fim: number; falhasFreio: number }
export const PADRAO_DISPARO: ConfigDisparo = { limite: 30, limiteLeads: 50, intervaloMin: 3, intervaloMax: 10, inicio: 8, fim: 21, falhasFreio: 3 };
export function configDisparo(): ConfigDisparo {
  let c: any = {}; try { c = JSON.parse(getSetting('disparo_config') || '{}'); } catch { /* padrão */ }
  const n = (k: keyof ConfigDisparo, min: number, max: number) => { const v = Number(c[k]); return isFinite(v) && v >= min && v <= max ? v : PADRAO_DISPARO[k]; };
  const r = { limite: n('limite', 1, 200), limiteLeads: n('limiteLeads', 1, 300), intervaloMin: n('intervaloMin', 1, 120), intervaloMax: n('intervaloMax', 1, 240), inicio: n('inicio', 0, 23), fim: n('fim', 1, 24), falhasFreio: n('falhasFreio', 1, 20) };
  if (r.intervaloMax < r.intervaloMin) r.intervaloMax = r.intervaloMin;
  return r;
}
export function salvarConfigDisparo(c: Partial<ConfigDisparo>) { setSetting('disparo_config', JSON.stringify({ ...configDisparo(), ...c })); return configDisparo(); }
export function consumoHoje() {
  tabela();
  const db = getDb(), d = hoje();
  const enviados = (db.prepare("SELECT COUNT(*) n FROM disparos WHERE dia = ? AND status IN ('enviado','na_fila')").get(d) as any).n;
  const ini = Math.floor(Date.parse(d + 'T00:00:00-03:00') / 1000);
  const recebidas = (db.prepare("SELECT COUNT(*) n FROM messages WHERE role = 'client' AND created_at >= ?").get(ini) as any).n;
  const freio = JSON.parse(getSetting('disparo_freio') || 'null');
  const cf = configDisparo();
  return { dia: d, enviados, recebidas, limite: cf.limite, limiteLeads: cf.limiteLeads, freio, config: cf };
}

export const textoIgual = (a: string, b: string) => norm(a) === norm(b);
export function parecida(a: string, b: string): boolean {
  const tri = (s: string) => { const w = norm(s).split(' '), r = new Set<string>(); for (let i = 0; i + 2 < w.length; i++) r.add(w.slice(i, i + 3).join(' ')); return r; };
  const x = tri(a), y = tri(b); if (!x.size || !y.size) return norm(a) === norm(b);
  let c = 0; x.forEach(t => { if (y.has(t)) c++; });
  return c / Math.min(x.size, y.size) > 0.8;
}

export function soltarFreio() { setSetting('disparo_freio', 'null'); setSetting('disparo_falhas', '0'); }

/**
 * O freio se solta sozinho quando o WhatsApp volta (23/12: ficou preso de 22/12 11h em diante, com o WhatsApp já de pé).
 * Chamado pelo monitor só quando o Waspeed respondeu bem. Espera 15 min desde a trava e solta no máximo 3 vezes por dia:
 * se continuar falhando, fica travado até alguém olhar.
 */
export function soltarFreioSeVoltou(agora = Date.now()): boolean {
  const freio = JSON.parse(getSetting('disparo_freio') || 'null');
  if (!freio || agora - Number(freio.em || 0) < 15 * 60000) return false;
  const chave = 'disparo_freio_solto:' + hoje(), n = Number(getSetting(chave) || 0);
  if (n >= 3) return false;
  setSetting(chave, String(n + 1));
  soltarFreio();
  return true;
}

export interface ResultadoDisparo { status: string; motivo?: string; texto?: string }

export async function enviarProativo(phone: string, texto: string, o: { prioridade: Prioridade; tipo: string; retomada?: boolean; grupo?: string | null; linha?: string | null; permitirRepetido?: boolean; soIdentico?: boolean; enviar?: () => Promise<ResultadoEnvio>; contexto?: 'decidir' | 'literal' }): Promise<ResultadoDisparo> {
  tabela();
  const db = getDb(), d = hoje();
  if (descadastrado(phone)) return { status: 'descadastrado' };
  // Regras por linha: o que pode sair por cada número (ver config/linhas.ts)
  const bloq = await (await import('../config/linhas')).bloqueioDeLinha(phone, o.tipo, o.grupo, o.linha);
  if (bloq) return { status: 'linha', motivo: bloq };
  const c = consumoHoje();
  if (c.freio) return { status: 'freio', motivo: c.freio.motivo };
  // Limite: 30/dia; até 50 só para leads ativos. Desaceleração (item 9): muito mais enviadas que recebidas → 15
  let limite = o.prioridade === 'lead_ativo' ? c.limiteLeads : c.limite;
  if (o.prioridade === 'campanha') limite = c.limite; // campanhas só usam sobras dentro de 30
  if (c.enviados >= 15 && c.enviados > Math.max(5, c.recebidas) * 3) limite = Math.min(limite, 15);
  if (c.enviados >= limite) return { status: 'limite', motivo: `${c.enviados}/${limite} hoje` };
  // Item 2: intervalo aleatório de 3 a 10 min entre envios proativos
  const prox = Number(getSetting('disparo_proximo_em') || 0);
  if (Date.now() < prox) return { status: 'aguardando_intervalo' };
  // Item 4: nada idêntico ou quase idêntico para dois contatos no mesmo dia
  const doDia = db.prepare("SELECT phone, texto FROM disparos WHERE dia = ? AND status IN ('enviado','na_fila')").all(d) as any[];
  // (o Dr. Wesley pode liberar na tela do aviso de golpe, com o alerta do risco: regra de 08/12)
  // soIdentico (aviso de golpe, pedido de 10/12): parecido pode sair; só o texto igual é barrado
  if (!o.permitirRepetido && doDia.some(x => x.phone !== phone && (o.soIdentico ? norm(x.texto || '') === norm(texto) : parecida(x.texto || '', texto)))) return { status: 'duplicado_no_dia' };
  // Item 6: sem link na primeira mensagem de retomada
  if (o.retomada && /https?:\/\/|www\./i.test(texto)) return { status: 'link_na_retomada' };
  // Item 3: proativo só em dias úteis 08h–21h para não-leads; leads 08h–21h todo dia (sem madrugada)
  const agora = new Date(new Date().toLocaleString('en-US', { timeZone: SP }));
  const h = agora.getHours(), ds = agora.getDay();
  if (h < c.config.inicio || h >= c.config.fim) return { status: 'fora_da_janela' };
  if (o.prioridade !== 'lead_ativo' && (ds === 0 || ds === 6)) return { status: 'fora_da_janela' };

  const r: ResultadoEnvio = o.enviar ? await o.enviar() : await sendMessage(phone, texto, { rotulo: 'envio proativo: ' + o.tipo, proativo: true, contexto: o.contexto });
  db.prepare('INSERT INTO disparos (phone, dia, prioridade, tipo, texto, status) VALUES (?, ?, ?, ?, ?, ?)').run(phone, d, o.prioridade, o.tipo, texto.slice(0, 2000), r.status);
  // Segurado pela leitura do caso (17/12): nada saiu, então não conta o intervalo de 3–10 min; o próximo contato pode ir
  if (r.status !== 'retido' && r.status !== 'apos_wesley') setSetting('disparo_proximo_em', String(Date.now() + (c.config.intervaloMin + Math.random() * (c.config.intervaloMax - c.config.intervaloMin)) * 60000));
  // Item 8: freio automático após 3 falhas seguidas
  // "na_fila" = o Waspeed não aceitou e a mensagem ficou retida para reenviar
  if (r.status === 'enviado') setSetting('disparo_falhas', '0');
  else if (r.status === 'na_fila') {
    const f = Number(getSetting('disparo_falhas') || 0) + 1;
    setSetting('disparo_falhas', String(f));
    if (f >= c.config.falhasFreio) {
      setSetting('disparo_freio', JSON.stringify({ em: Date.now(), motivo: '3 falhas seguidas de envio no Waspeed' }));
      const PH = (await import('../config/ajustes')).numero('wesley');
      sendMessage(PH, '⚠️ Envios automáticos (follow-up e outros) PARADOS: 3 falhas seguidas no Waspeed. Confira a sessão do WhatsApp e solte o freio no painel (Follow-up automático).', { assinar: false, interno: true, rotulo: 'aviso de sistema' }).catch(() => {});
    }
  }
  return { status: r.status, texto: r.texto };
}
