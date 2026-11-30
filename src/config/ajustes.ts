// Ajustes da Iara editáveis pela tela (auditoria 29/11): telefones, horários das rotinas e
// listas extras de palavras que a Iara reconhece. Ordem: tela → variável de ambiente → padrão.
import { getSetting, setSetting } from '../memory/db';

export const NUMEROS = {
  wesley: { rotulo: 'WhatsApp pessoal do Dr. Wesley (relatórios, alertas e avisos do sistema)', env: 'PHONE_WESLEY', padrao: '5544999110862' },
  agenda: { rotulo: 'Número que recebe os pedidos de agendamento detectados', env: 'WESLEY_NUMERO', padrao: '5544988596158' },
  agendador: { rotulo: 'Número do escritório que marca compromissos (mensagens dele viram agenda)', env: 'AGENDADOR_PHONE', padrao: '554488596158' },
} as const;
export const ROTINAS = {
  audiencias: { rotulo: 'Avisos de audiência', padrao: '08:00', uteis: true },
  prazos: { rotulo: 'Avisos de prazo', padrao: '08:05', uteis: true },
  manha: { rotulo: 'Resumos das conversas de ontem', padrao: '06:00', uteis: false },
  ausencia: { rotulo: 'Avisos de ausência pendentes', padrao: '07:00', uteis: false },
  backup: { rotulo: 'Backup do banco', padrao: '03:00', uteis: false },
  aprendizado: { rotulo: 'Análise de lições (aprendizado)', padrao: '02:00', uteis: false },
} as const;
export const LISTAS = {
  encerramento: 'Encerramentos (não pedem resposta). Ex.: valeu, tmj',
  reclamacao: 'Reclamação (vira alerta ao Dr. Wesley)',
  pix: 'Pedido de PIX / dados bancários',
  email: 'Pedido de e-mail',
  parar: '"Pare de mandar" (descadastro)',
} as const;

type Aj = { numeros?: Record<string, string>; horarios?: Record<string, string>; listas?: Record<string, string[]> };
function ler(): Aj { try { return JSON.parse(getSetting('ajustes_iara') || '{}'); } catch { return {}; } }

export function numero(k: keyof typeof NUMEROS): string {
  const v = (ler().numeros || {})[k];
  return (v && /^\d{10,13}$/.test(v)) ? v : (process.env[NUMEROS[k].env] || NUMEROS[k].padrao);
}
export function horario(k: keyof typeof ROTINAS): string {
  const v = (ler().horarios || {})[k];
  return v && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : ROTINAS[k].padrao;
}
export function lista(k: keyof typeof LISTAS): string[] { return ((ler().listas || {})[k] || []).filter(Boolean); }
// true se o texto contém alguma das palavras/expressões extras da lista (sem acento, sem maiúsculas)
export function contemDaLista(k: keyof typeof LISTAS, texto: string): boolean {
  const n = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  const t = n(texto || '');
  return lista(k).some(p => { const q = n(p); return q.length >= 2 && (` ${t} `).includes(` ${q} `) || (q.includes(' ') && t.includes(q)); });
}

export function tudo() {
  const a = ler();
  return {
    numeros: Object.fromEntries(Object.entries(NUMEROS).map(([k, d]) => [k, { rotulo: d.rotulo, valor: numero(k as any), padrao: process.env[d.env] || d.padrao }])),
    horarios: Object.fromEntries(Object.entries(ROTINAS).map(([k, d]) => [k, { rotulo: d.rotulo, valor: horario(k as any), padrao: d.padrao, uteis: d.uteis }])),
    listas: Object.fromEntries(Object.entries(LISTAS).map(([k, r]) => [k, { rotulo: r, valor: (a.listas || {})[k] || [] }])),
  };
}
export function salvar(p: Aj) {
  const a = ler(), erros: string[] = [];
  const n: Aj = { numeros: { ...(a.numeros || {}) }, horarios: { ...(a.horarios || {}) }, listas: { ...(a.listas || {}) } };
  for (const [k, v] of Object.entries(p.numeros || {})) { const d = String(v || '').replace(/\D/g, ''); if (!(k in NUMEROS)) continue; if (d && !/^\d{10,13}$/.test(d)) erros.push('número inválido: ' + k); else n.numeros![k] = d; }
  for (const [k, v] of Object.entries(p.horarios || {})) { if (!(k in ROTINAS)) continue; if (v && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v))) erros.push('horário inválido: ' + k); else n.horarios![k] = String(v || ''); }
  for (const [k, v] of Object.entries(p.listas || {})) { if (k in LISTAS && Array.isArray(v)) n.listas![k] = v.map(x => String(x).trim().slice(0, 80)).filter(Boolean).slice(0, 100); }
  if (erros.length) return { erro: erros.join('; ') };
  setSetting('ajustes_iara', JSON.stringify(n));
  return { ok: true, ajustes: tudo() };
}

// Rotinas diárias pelo horário da tela: chamado a cada minuto
export function rotinaDevida(k: keyof typeof ROTINAS): boolean {
  const agora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  const dia = agora.toLocaleDateString('sv-SE');
  if (ROTINAS[k].uteis && (agora.getDay() === 0 || agora.getDay() === 6)) return false;
  const hhmm = String(agora.getHours()).padStart(2, '0') + ':' + String(agora.getMinutes()).padStart(2, '0');
  if (hhmm < horario(k)) return false;
  const chave = 'rotina_feita_' + k;
  if (getSetting(chave) === dia) return false;
  setSetting(chave, dia);
  return true;
}

// Na primeira subida com este esquema, o que já passou da hora hoje conta como feito
// (as rotinas antigas por horário fixo já rodaram), para nada sair em dobro.
export function iniciarRotinas() {
  if (getSetting('rotinas_iniciadas')) return;
  const agora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  const dia = agora.toLocaleDateString('sv-SE'), hhmm = String(agora.getHours()).padStart(2, '0') + ':' + String(agora.getMinutes()).padStart(2, '0');
  (Object.keys(ROTINAS) as Array<keyof typeof ROTINAS>).forEach(k => { if (hhmm >= horario(k)) setSetting('rotina_feita_' + k, dia); });
  setSetting('rotinas_iniciadas', dia);
}
