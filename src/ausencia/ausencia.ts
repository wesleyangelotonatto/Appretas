// Avisos de ausência para contatos gerais (Central da Iara → Ausência). Pedido e escolha do Dr. Wesley em 30/12: três
// tipos, cada um com chave, frase e fim próprios. Valendo mais de um, sai um só, nesta ordem: temporária, férias/recesso,
// fora do horário. Lead novo e lead do funil nunca recebem (regra de 16/12, flow/ausenciaLead.ts) e os follow-ups
// seguem. No máximo um aviso por dia por contato; de madrugada fica guardado para a manhã (cron/ausencia.ts).
// Antes havia só ausencia_msg (férias, sem data de fim) e o aviso de fora do horário, sem chave.
import { getDb, getSetting, setSetting, getAusenciaNotice, reivindicarAusencia, liberarAusencia, marcarAusenciaPendente, saveMessage } from '../memory/db';
import { MSG_FORA_HORARIO, JANELA_AUSENCIA } from '../persona';
import { texto, salvar as salvarTexto } from '../textos/textos';

export type TipoAusencia = 'temporaria' | 'ferias' | 'horario';
export interface ConfigAusencias {
  temporaria: { ativa: boolean; motivo: string; texto: string; ate: string };          // ate: AAAA-MM-DDTHH:MM (Brasília)
  ferias: { ativa: boolean; motivo: string; texto: string; de: string; volta: string }; // datas AAAA-MM-DD; volta = 1º dia de trabalho
  horario: { ativa: boolean; texto: string; inicio: string; fim: string; dias: number[] }; // 0 = domingo
}

export const MOTIVOS = {
  temporaria: ['em audiência', 'em reunião', 'em viagem', 'em atendimento fora do escritório'],
  ferias: ['de férias', 'em recesso'],
};
// {motivo}, {volta} e {horario} são preenchidos na hora do envio
export const FRASES: Record<TipoAusencia, string[]> = {
  temporaria: [
    'Oi! O Dr. Wesley está {motivo} e não consegue responder agora. Ele volta {volta}. Sua mensagem já ficou anotada para ele.',
    'Oi, tudo bem? Agora o Dr. Wesley está {motivo}, com retorno {volta}. Se puder, já me adianta o assunto por aqui, que eu deixo tudo anotado para ele.',
    'O Dr. Wesley está {motivo} no momento e volta {volta}. Se for urgente, escreva "urgente" e conte o que aconteceu, que eu aviso.',
  ],
  ferias: [
    'Oi! O Dr. Wesley está {motivo} e volta {volta}. Sua mensagem ficou anotada e ele vê assim que retornar. Se for urgente, escreva "urgente" e conte o que aconteceu, que eu aviso.',
    'Olá! Estamos {motivo}, com retorno {volta}. Pode deixar aqui o que precisa, que anoto tudo com cuidado para o Dr. Wesley.',
    'Oi, tudo bem? O Dr. Wesley está {motivo} até o retorno, {volta}. Os prazos dos processos continuam sendo acompanhados. Se precisar de algo, deixe escrito aqui.',
  ],
  horario: [
    'Oi! No momento estamos fora do horário de atendimento ({horario}). Sua mensagem foi recebida e será respondida assim que possível.',
    'Oi, tudo bem? Nosso atendimento é de {horario}. Sua mensagem já ficou anotada e respondemos assim que abrirmos.',
  ],
};
const HORARIO_ANTIGO = 'segunda a sexta, das 8h às 21h'; // vinha escrito no texto original

const DATA = /^\d{4}-\d{2}-\d{2}$/, DATA_HORA = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, HORA = /^([01]\d|2[0-3]):[0-5]\d$/;
const se = (re: RegExp, v: unknown, pad = '') => (re.test(String(v ?? '')) ? String(v) : pad);
const frase = (v: unknown, pad: string) => String(v ?? '').trim().slice(0, 1500) || pad;
const emMs = (d: string) => Date.parse((d.length === 10 ? d + 'T00:00' : d) + ':00-03:00');

export function configAusencias(): ConfigAusencias {
  let c: any = null;
  try { c = JSON.parse(getSetting('ausencias') || 'null'); } catch { /* padrão */ }
  // Férias ligadas pelo botão antigo continuam valendo, sem data de fim, até ele mexer na tela
  const antiga = c ? '' : String(getSetting('ausencia_msg') || '').trim();
  const t = c?.temporaria || {}, f = c?.ferias || {}, h = c?.horario || {};
  const dias = (Array.isArray(h.dias) ? h.dias.map(Number) : [1, 2, 3, 4, 5]).filter((d: number) => d >= 0 && d <= 6);
  return {
    temporaria: { ativa: t.ativa === true, motivo: frase(t.motivo, MOTIVOS.temporaria[0]), texto: frase(t.texto, FRASES.temporaria[0]), ate: se(DATA_HORA, t.ate) },
    ferias: { ativa: f.ativa === true || !!antiga, motivo: frase(f.motivo, MOTIVOS.ferias[0]), texto: frase(f.texto, antiga || texto('ausencia.ferias', FRASES.ferias[0]).replace(/\[data\]/gi, '{volta}')), de: se(DATA, f.de), volta: se(DATA, f.volta) },
    // O texto do fora do horário é o mesmo do menu Textos
    horario: { ativa: h.ativa !== false, texto: texto('ausencia.fora_horario', MSG_FORA_HORARIO).replace(HORARIO_ANTIGO, '{horario}'), inicio: se(HORA, h.inicio, '08:00'), fim: se(HORA, h.fim, '21:00'), dias },
  };
}

export function salvarAusencia(tipo: TipoAusencia, p: any): ConfigAusencias {
  const c = configAusencias();
  const { texto: t, ...resto } = p || {};
  if (tipo === 'horario') { if (typeof t === 'string') salvarTexto('ausencia.fora_horario', t.trim() || null, 'tela Ausência'); }
  else if (typeof t === 'string') c[tipo].texto = t;
  Object.assign(c[tipo], resto);
  setSetting('ausencias', JSON.stringify(c));
  setSetting('ausencia_msg', null);
  return configAusencias();
}

function agoraEmSP(ms: number) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  const dia = `${p.year}-${p.month}-${p.day}`;
  return { dia, hora: `${p.hour}:${p.minute}`, semana: new Date(dia + 'T12:00:00Z').getUTCDay() };
}
const DIAS = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
const hora = (h: string) => `${Number(h.slice(0, 2))}h${h.slice(3) === '00' ? '' : h.slice(3)}`;
function dataFalada(d: string, agora: number): string {
  const hoje = agoraEmSP(agora).dia, amanha = agoraEmSP(agora + 86400000).dia, dia = d.slice(0, 10);
  const semana = new Date(dia + 'T12:00:00Z').getUTCDay();
  const base = dia === hoje ? 'hoje' : dia === amanha ? 'amanhã' : `${semana === 0 || semana === 6 ? 'no' : 'na'} ${DIAS[semana]}, dia ${dia.slice(8)}/${dia.slice(5, 7)}`;
  return d.length > 10 ? `${base}${base.includes(',') ? ',' : ''} às ${hora(d.slice(11))}` : base;
}
export function horarioFalado(h: ConfigAusencias['horario']): string {
  const curto = (d: number) => DIAS[d].replace('-feira', '');
  const ord = [...h.dias].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)); // começa na segunda
  const seguidos = ord.length > 2 && ord.every((d, i) => !i || (d + 6) % 7 === (ord[i - 1] + 6) % 7 + 1);
  const dias = seguidos ? `${curto(ord[0])} a ${curto(ord[ord.length - 1])}` : ord.map(curto).join(', ').replace(/, ([^,]*)$/, ' e $1');
  return `${dias}, das ${hora(h.inicio)} às ${hora(h.fim)}`;
}

export type Situacao = 'desligada' | 'valendo' | 'programada' | 'terminou' | 'aguardando';
/** Situação de cada tipo neste momento ("aguardando" = fora do horário ligado, mas o atendimento está aberto). */
export function situacao(tipo: TipoAusencia, c = configAusencias(), agora = Date.now()): Situacao {
  if (!c[tipo].ativa) return 'desligada';
  if (tipo === 'temporaria') return c.temporaria.ate && agora >= emMs(c.temporaria.ate) ? 'terminou' : 'valendo';
  if (tipo === 'ferias') return c.ferias.volta && agora >= emMs(c.ferias.volta) ? 'terminou' : c.ferias.de && agora < emMs(c.ferias.de) ? 'programada' : 'valendo';
  const a = agoraEmSP(agora);
  return c.horario.dias.includes(a.semana) && a.hora >= c.horario.inicio && a.hora < c.horario.fim ? 'aguardando' : 'valendo';
}

const montados = new Set<string>();
export function montarAviso(tipo: TipoAusencia, c = configAusencias(), agora = Date.now()): string {
  const volta = tipo === 'temporaria' ? c.temporaria.ate : tipo === 'ferias' ? c.ferias.volta : '';
  const motivo = tipo === 'horario' ? '' : c[tipo].motivo;
  const t = c[tipo].texto.replace(/\{motivo\}/gi, motivo).replace(/\{volta\}/gi, volta ? dataFalada(volta, agora) : 'assim que possível')
    .replace(/\{horario\}/gi, horarioFalado(c.horario)).trim();
  montados.add(t); if (montados.size > 200) montados.delete(montados.values().next().value as string);
  return t;
}
/** Texto de aviso de ausência: a data de volta não é compromisso com o cliente (não vai para a Agenda). */
export function ehAvisoDeAusencia(t: string): boolean { const s = String(t || ''); return [...montados].some(m => s.trim().endsWith(m)); }

/** O aviso que vale agora, ou null. */
export function avisoEmVigor(agora = Date.now()): { tipo: TipoAusencia; texto: string } | null {
  const c = configAusencias();
  const tipo = (['temporaria', 'ferias', 'horario'] as TipoAusencia[]).find(t => situacao(t, c, agora) === 'valendo');
  return tipo ? { tipo, texto: montarAviso(tipo, c, agora) } : null;
}
/** Só temporária ou férias: é o que entra na resposta de 1 h e no primeiro contato. */
export function ausenciaDoWesley(agora = Date.now()): string | null {
  const a = avisoEmVigor(agora);
  return a && a.tipo !== 'horario' ? a.texto : null;
}

export async function enviarAviso(phone: string, corpo: string, io: any): Promise<boolean> {
  const { sendMessage } = await import('../responder/send');
  // 'decidir': a frase é a que ele escolheu; a leitura do caso só diz se cabe
  const r = await sendMessage(phone, corpo, { rotulo: 'aviso de ausência', contexto: 'decidir' });
  if (r.status === 'enviado' || r.status === 'na_fila') {
    saveMessage(phone, 'iara', corpo);
    io?.emit('message', { phone, role: 'iara', body: corpo, timestamp: Date.now() });
    return true;
  }
  return r.status === 'retido'; // foi para a aprovação dele: não gera outro hoje
}

/** Avisa o contato, no máximo uma vez por dia; de madrugada fica pendente para a manhã. */
export async function avisarContato(phone: string, aviso: { texto: string }, io: any, agora = Date.now()): Promise<void> {
  const { dia, hora: h } = agoraEmSP(agora);
  if (getAusenciaNotice(phone)?.sent_date === dia) return;
  if (Number(h.slice(0, 2)) < JANELA_AUSENCIA.inicio || Number(h.slice(0, 2)) >= JANELA_AUSENCIA.fim) { marcarAusenciaPendente(phone); return; }
  // Reivindica ANTES de enviar: duas mensagens do mesmo contato ao mesmo tempo geram um aviso só
  if (!reivindicarAusencia(phone, dia)) return;
  try { if (!(await enviarAviso(phone, aviso.texto, io))) liberarAusencia(phone); }
  catch (err) { liberarAusencia(phone); throw err; }
}
/** Mensagem urgente durante a ausência: tarefa no CRM e resposta ao contato. O aviso a ele já saiu (aviso/urgencia.ts). */
export async function urgenciaNaAusencia(phone: string, mensagem: string, tipo: TipoAusencia, io: any, agora = Date.now()): Promise<void> {
  const { registrarNaFicha } = await import('../integrations/crm');
  registrarNaFicha(phone, { tipo: 'tarefa', tarefa: { tipo: 'urgente_na_ausencia', titulo: 'URGENTE: contato escreveu durante a ausência', prazo: agoraEmSP(agora).dia, detalhe: mensagem.slice(0, 500) } }).catch(() => {});
  const { dia, hora: h } = agoraEmSP(agora), chave = 'urgencia_ausencia:' + phone.replace(/\D/g, '');
  if (getSetting(chave) === dia) return;
  if (Number(h.slice(0, 2)) < JANELA_AUSENCIA.inicio || Number(h.slice(0, 2)) >= JANELA_AUSENCIA.fim) { marcarAusenciaPendente(phone); return; }
  const c = configAusencias(), volta = tipo === 'temporaria' ? c.temporaria.ate : tipo === 'ferias' ? c.ferias.volta : '';
  const corpo = 'Vi que é urgente e já mandei o aviso para o Dr. Wesley.' + (tipo === 'horario' ? '' : ` Ele está ${c[tipo].motivo}${volta ? ' e volta ' + dataFalada(volta, agora) : ''}.`);
  montados.add(corpo);
  if (await enviarAviso(phone, corpo, io)) { setSetting(chave, dia); reivindicarAusencia(phone, dia); }
}
export function limparPendencia(phone: string) { getDb().prepare('UPDATE ausencia_notices SET pending = 0 WHERE phone = ?').run(phone); }

export function alertasAusencia(c: ConfigAusencias, extra: { secretaria: boolean; pausado: boolean }): string[] {
  const a: string[] = [];
  if (!extra.secretaria) a.push('A chave "Demais contatos" está desligada (aba Funções): enquanto estiver assim, nenhum aviso de ausência sai.');
  if (extra.pausado) a.push('O Atendimento está em "Pausada": nenhuma mensagem sai, nem os avisos de ausência.');
  if (c.temporaria.ativa && !c.temporaria.ate) a.push('A ausência temporária está ligada sem hora de volta: ela só termina quando o senhor desligar.');
  if (c.ferias.ativa && !c.ferias.volta) a.push('As férias estão ligadas sem data de volta: só terminam quando o senhor desligar.');
  if (c.ferias.ativa && c.ferias.de && c.ferias.volta && c.ferias.volta <= c.ferias.de) a.push('Nas férias, a data de volta precisa ser depois da data de início.');
  if (c.horario.ativa && c.horario.fim <= c.horario.inicio) a.push('No horário de atendimento, a hora de fechar está antes da hora de abrir.');
  return a;
}

// ─── Lead nunca ouve falar de ausência (31/12) ───────────────────────────────────────────────────────────────
// Caso 45 99998-4068: a resposta de 1 h (cron/esperandoWesley.ts) escreveu para o lead que ele "está de recesso e férias
// coletivas e retorna em 18 de janeiro". A trava de lead valia no aviso pronto, mas esse texto a IA redige na hora.
// Aqui a regra vale na porta de saída, para qualquer texto automático, inclusive quando a IA repete o que leu na conversa.
const FALA_DE_AUSENCIA = String.raw`(?:recesso|f[ée]rias|ausente|aus[êe]ncia|impossibilitad\p{L}*|(?:retorn|volt)\p{L}*[^.!?\n]{0,40}?(?:\d{1,2}\s*\/\s*\d{1,2}|\d{1,2}\s+de\s+(?:janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)))`;
const RE_FALA = new RegExp(`(?<!\\p{L})${FALA_DE_AUSENCIA}(?!\\p{L})`, 'iu');
// ", que está de recesso e retorna em 18 de janeiro": sai só o trecho e o resto da frase fica
const RE_TRECHO = new RegExp(`,\\s*(?:que|pois|porque|mas|e)(?!\\p{L})[^.!?\\n]*?(?<!\\p{L})${FALA_DE_AUSENCIA}(?!\\p{L})[^.!?\\n]*`, 'giu');

export function falaDeAusencia(t: string): boolean { return RE_FALA.test(String(t || '')); }
/** Tira do texto o que fala de recesso, férias ou volta. Devolve '' se não sobrar mensagem que se sustente. */
export function semFalaDeAusencia(t: string): string {
  const limpo = String(t || '').replace(RE_TRECHO, '').split('\n')
    .map(l => l.split(/(?<=[.!?])\s+/).filter(f => !falaDeAusencia(f)).join(' ')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return limpo.replace(/[^\p{L}]/gu, '').length < 15 ? '' : limpo;
}

/** Texto automático com a ausência ligada: para lead (ou contato que pode ser lead) sai sem falar nela. */
export async function textoParaContato(phone: string, t: string): Promise<string> {
  if (!ausenciaDoWesley() || !falaDeAusencia(t)) return t;
  const { motivoSemAusencia } = await import('../flow/ausenciaLead');
  const { fichaDoCRM } = await import('../integrations/crm');
  const motivo = motivoSemAusencia(phone, await fichaDoCRM(phone).catch(() => null));
  if (!motivo) return t;
  console.log(`[ausencia] ${phone}: fala de ausência tirada do texto (${motivo})`);
  return semFalaDeAusencia(t);
}
