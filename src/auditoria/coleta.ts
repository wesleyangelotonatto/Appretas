// Auditoria: coleta contínua do que acontece na Iara, para o relatório diário montado pelo CRM.
// - conta tudo que o sistema escreve no log, por assunto ("[drive]", "[trello]"…), separando erros e avisos;
// - guarda os últimos erros do dia;
// - registra cada rotina agendada: quantas vezes rodou, quando, quanto demorou e se deu erro;
// - conta os reinícios do serviço.
// Só observa: não muda o comportamento de nada. Os dados ficam no banco (tabela settings) e sobrevivem a reinícios.
import cron from 'node-cron';

type Rotina = { nome: string; expr: string; vezes: number; ultima: number; erros: number; ultimoErro: string | null; erroEm: number | null; maiorMs: number };
type Dia = {
  dia: string; reinicios: number[]; logs: Record<string, number>; erros: Record<string, number>; avisos: Record<string, number>;
  ultimos: { em: number; nivel: 'erro' | 'aviso'; assunto: string; msg: string }[]; rotinas: Record<string, Rotina>;
};

const TZ = process.env.TZ_APP || 'America/Sao_Paulo';
export const diaSP = (ms = Date.now()) => new Date(ms).toLocaleDateString('en-CA', { timeZone: TZ });
const novoDia = (dia: string): Dia => ({ dia, reinicios: [], logs: {}, erros: {}, avisos: {}, ultimos: [], rotinas: {} });

let atual: Dia = novoDia(diaSP());
let carregado = false, sujo = false, gravando = false;
const agendadas: { nome: string; expr: string }[] = [];

function banco() { try { return require('../memory/db'); } catch { return null; } }

function hoje(): Dia {
  const d = diaSP();
  if (atual.dia !== d) { gravar(true); atual = novoDia(d); carregado = true; }
  return atual;
}

function gravar(forcar = false) {
  if (gravando || (!sujo && !forcar) || !carregado) return;
  gravando = true;
  try { banco()?.setSetting('aud_' + atual.dia, JSON.stringify(atual)); sujo = false; } catch { /* banco ainda não pronto */ }
  gravando = false;
}

export function lerDia(dia: string): Dia | null {
  if (dia === atual.dia) return atual;
  try { const s = banco()?.getSetting('aud_' + dia); return s ? JSON.parse(s) : null; } catch { return null; }
}

// Chamado quando o banco já está pronto: junta com o que já havia sido registrado hoje (antes de um reinício)
export function iniciarAuditoria() {
  if (carregado) return;
  try {
    const s = banco()?.getSetting('aud_' + atual.dia);
    if (s) {
      const antigo: Dia = JSON.parse(s), novo = atual;
      (['logs', 'erros', 'avisos'] as const).forEach((k) => Object.keys(novo[k]).forEach((t) => { antigo[k][t] = (antigo[k][t] || 0) + novo[k][t]; }));
      antigo.ultimos = antigo.ultimos.concat(novo.ultimos).slice(-80);
      Object.keys(novo.rotinas).forEach((n) => { if (!antigo.rotinas[n]) antigo.rotinas[n] = novo.rotinas[n]; });
      atual = antigo;
    }
  } catch { /* segue com o que tem */ }
  atual.reinicios.push(Date.now());
  carregado = true; sujo = true;
  setInterval(() => gravar(), 60000).unref();
  // Limpeza: guarda 30 dias
  try { const velho = diaSP(Date.now() - 31 * 86400000); banco()?.setSetting('aud_' + velho, null); } catch { /* sem importância */ }
}

function texto(args: any[]): string {
  return args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ');
}

function contar(nivel: 'log' | 'erro' | 'aviso', args: any[]) {
  try {
    const t = texto(args), m = t.match(/^\s*\[([^\]]{1,40})\]/);
    const assunto = (m ? m[1] : nivel === 'log' ? '' : '(sem assunto)').toLowerCase();
    if (!assunto) return;
    const d = hoje(), alvo = nivel === 'log' ? d.logs : nivel === 'erro' ? d.erros : d.avisos;
    alvo[assunto] = (alvo[assunto] || 0) + 1;
    if (nivel !== 'log') { d.ultimos.push({ em: Date.now(), nivel, assunto, msg: t.slice(0, 400) }); if (d.ultimos.length > 80) d.ultimos.shift(); }
    sujo = true;
  } catch { /* a auditoria nunca pode derrubar o sistema */ }
}

// ---- Observa o log ----
const original = { log: console.log.bind(console), error: console.error.bind(console), warn: console.warn.bind(console) };
console.log = (...a: any[]) => { contar('log', a); original.log(...a); };
console.error = (...a: any[]) => { contar('erro', a); original.error(...a); };
console.warn = (...a: any[]) => { contar('aviso', a); original.warn(...a); };
process.on('unhandledRejection', (e: any) => contar('erro', ['[processo] promessa rejeitada sem tratamento: ' + (e?.message || e)]));

// ---- Observa as rotinas agendadas ----
function nomeDaRotina(fn: Function, expr: string): string {
  const src = String(fn);
  // Primeiro nome de função "de verdade" chamado dentro da rotina (o código compilado embrulha as chamadas)
  const comuns = /^(require|import|Promise|resolve|reject|console|catch|then|finally|error|log|warn|includes|function|return|await|async|setTimeout|toString|String|Number|Date|getSetting|default|__importStar|__awaiter|__generator)$/;
  const achados = Array.from(src.matchAll(/\b([A-Za-z_]\w{4,})\b\)?\s*\(/g)).map((x) => x[1]).filter((x) => !comuns.test(x));
  const arquivo = src.match(/require\(['"]\.\/([\w/]+)['"]\)/) || src.match(/import\(['"]\.\/([\w/]+)['"]\)/);
  const m = achados.length ? [null, achados[0]] : arquivo ? [null, arquivo[1]] : null;
  let nome = (m ? m[1] : 'rotina') + ' (' + expr + ')';
  while (agendadas.some((a) => a.nome === nome)) nome += ' #2';
  return nome;
}
const agendar = cron.schedule.bind(cron);
(cron as any).schedule = (expr: string, fn: any, opts?: any) => {
  const nome = nomeDaRotina(fn, expr);
  agendadas.push({ nome, expr });
  const vigiada = async (...args: any[]) => {
    const t0 = Date.now(), d = hoje();
    const r: Rotina = d.rotinas[nome] || (d.rotinas[nome] = { nome, expr, vezes: 0, ultima: 0, erros: 0, ultimoErro: null, erroEm: null, maiorMs: 0 });
    r.vezes++; r.ultima = t0; sujo = true;
    try { return await fn(...args); }
    catch (e: any) { r.erros++; r.ultimoErro = String(e?.message || e).slice(0, 300); r.erroEm = Date.now(); contar('erro', ['[rotina] ' + nome + ': ' + r.ultimoErro]); }
    finally { r.maiorMs = Math.max(r.maiorMs, Date.now() - t0); }
  };
  return agendar(expr, vigiada, opts);
};

// ---- Números do dia tirados do banco ----
export function numerosDoDia(dia: string) {
  const db = banco()?.getDb?.(); if (!db) return null;
  const ini = Math.floor(Date.parse(dia + 'T00:00:00-03:00') / 1000), fim = ini + 86400, agora = Math.floor(Date.now() / 1000);
  const um = (sql: string, ...p: any[]) => { try { return (db.prepare(sql).get(...p) as any) || {}; } catch { return {}; } };
  const msgs = (() => { try { return db.prepare('SELECT role, COUNT(*) n, COUNT(DISTINCT phone) c, SUM(CASE WHEN media_url IS NOT NULL AND media_url != \'\' THEN 1 ELSE 0 END) m FROM messages WHERE created_at >= ? AND created_at < ? GROUP BY role').all(ini, fim) as any[]; } catch { return []; } })();
  const por: any = {}; msgs.forEach((r) => { por[r.role] = { mensagens: r.n, contatos: r.c, comArquivo: r.m || 0 }; });
  const pend = um('SELECT COUNT(*) n, MIN(created_at) antigo FROM pending_approvals');
  return {
    recebidas: por.client || { mensagens: 0, contatos: 0, comArquivo: 0 },
    respondidasPelaIara: por.iara || { mensagens: 0, contatos: 0 },
    escritasPeloEscritorio: por.wesley || { mensagens: 0, contatos: 0 },
    ultimaRecebidaEm: (um("SELECT MAX(created_at) t FROM messages WHERE role = 'client'").t || 0) * 1000 || null,
    rascunhosAguardando: pend.n || 0, rascunhoMaisAntigoHoras: pend.antigo ? Math.round((agora - pend.antigo) / 3600) : 0,
    rascunhosCriadosNoDia: um('SELECT COUNT(*) n FROM pending_approvals WHERE created_at >= ? AND created_at < ?', ini, fim).n || 0,
    enviosQueFalharam: um("SELECT COUNT(*) n FROM envios_fila WHERE status = 'falhou'").n || 0,
    enviosNaFila: um("SELECT COUNT(*) n FROM envios_fila WHERE status = 'pendente'").n || 0,
    enviosFalhosNoDia: um("SELECT COUNT(*) n FROM envios_fila WHERE status = 'falhou' AND created_at >= ? AND created_at < ?", ini, fim).n || 0,
    notasDoTrelloSemConfirmacao: um("SELECT COUNT(*) n FROM confirmacoes_envio WHERE status IN ('sem_confirmacao','erro_trello') AND criado_em >= ? AND criado_em < ?", ini, fim).n || 0,
    resumosDeConversa: um('SELECT COUNT(*) n FROM resumos_diarios WHERE data_str = ?', dia).n || 0,
    chamadasDeIA: um('SELECT COUNT(*) n FROM uso_ia WHERE em >= ? AND em < ?', ini, fim).n || 0,
    followupsEnviados: um('SELECT COUNT(*) n FROM fu_envios WHERE enviado_em >= ? AND enviado_em < ?', ini, fim).n ?? null,
  };
}

export function relatorioDoDia(dia: string) {
  const d = lerDia(dia) || novoDia(dia);
  return { ok: true, sistema: 'iara', dia, agora: Date.now(), reinicios: d.reinicios, logs: d.logs, erros: d.erros, avisos: d.avisos, ultimos: d.ultimos,
    rotinas: Object.values(d.rotinas), rotinasAgendadas: agendadas, numeros: numerosDoDia(dia) };
}
