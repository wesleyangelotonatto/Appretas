// Trava no ponto de envio (regra do Dr. Wesley de 07/12 a 09/12): ou a Iara responde direto, sem citar
// o Dr. Wesley, ou diz que é a secretária dele. Sem isso parece que é o próprio Wesley falando de si mesmo.
// Vale para QUALQUER texto que sai sem o cabeçalho "Iara - Secretária" (leads): resposta da IA, texto fixo
// (urgência, prazo, fallback), texto editado no menu Textos, follow-up ou rascunho aprovado.
import { getDb, getSetting, setSetting } from '../memory/db';
import { ehAberturaDeLead } from '../recepcao';
import { RE_AQUI_E_WESLEY } from '../followup/abertura';

export const RE_CITA_WESLEY = /\b(?:dr\.?|doutor)\s*wesley\b/i;
export const RE_SECRETARIA = /\bsecret[aá]ria\b/i;
const chave = (phone: string) => 'identificou_secretaria:' + String(phone).replace(/\D/g, '');

// A Iara já disse nesta conversa que é a secretária? (marca permanente ou fala gravada no banco)
export function jaSeIdentificouNoContato(phone: string): boolean {
  try {
    if (getSetting(chave(phone)) === '1') return true;
    const digitos = String(phone).replace(/\D/g, '');
    const v = Array.from(new Set([phone, digitos, digitos + '@c.us']));
    const linhas = getDb().prepare(`SELECT body FROM messages WHERE phone IN (${v.map(() => '?').join(',')}) AND role = 'iara'`).all(...v) as Array<{ body: string }>;
    return linhas.some(l => RE_SECRETARIA.test(String(l.body || '')));
  } catch { return false; }
}

export function marcarIdentificacao(phone: string) {
  try { setSetting(chave(phone), '1'); } catch { /* segue */ }
}

// Depois da apresentação, troca as menções seguintes por pronome ("verificando com ele")
function trocarPorPronome(t: string): string {
  const W = String.raw`\*?(?:Dr\.?|Doutor)\s*Wesley(?:\s+Veiga)?\*?`;
  return t
    .replace(new RegExp(String.raw`\bcom\s+o\s+${W}`, 'gi'), 'com ele')
    .replace(new RegExp(String.raw`\b(?:para|pra)\s+o\s+${W}`, 'gi'), m => (/^pra/i.test(m) ? 'pra ele' : 'para ele'))
    .replace(new RegExp(String.raw`\bpro\s+${W}`, 'gi'), 'pra ele')
    .replace(new RegExp(String.raw`\bao\s+${W}`, 'gi'), 'a ele')
    .replace(new RegExp(String.raw`\bpelo\s+${W}`, 'gi'), 'por ele')
    .replace(new RegExp(String.raw`\bdo\s+${W}`, 'gi'), 'dele')
    .replace(new RegExp(String.raw`(^|[.!?]\s+|\n)O\s+${W}`, 'g'), '$1Ele')
    .replace(new RegExp(String.raw`\bo\s+${W}`, 'g'), 'ele');
}

// Devolve o texto que pode sair. Se cita o Dr. Wesley sem a Iara ter se identificado (nem antes, nem
// nesta mensagem), abre com "Aqui é a Iara, secretária do Dr. Wesley." e troca as demais menções por "ele".
export function garantirIdentificacao(phone: string, texto: string, nome = 'Iara'): string {
  // A abertura de lead (22/12) já diz que é do escritório dele e sai exatamente como o Dr. Wesley escreveu
  if (ehAberturaDeLead(texto)) return texto;
  // Follow-up que abre com "Aqui é o Wesley" (pedido dele de 23/12): não vira "Aqui é a Iara"
  if (RE_AQUI_E_WESLEY.test(texto)) return texto;
  if (!RE_CITA_WESLEY.test(texto) || RE_SECRETARIA.test(texto) || jaSeIdentificouNoContato(phone)) return texto;
  // Mantém a saudação do começo ("Bom dia, Clenio!") antes da apresentação
  const m = texto.match(/^((?:bom\s+dia|boa\s+tarde|boa\s+noite|ol[aá]|oi)\b[^.!?\n]{0,40}[.!?,]?\s*)/i);
  const saudacao = m ? m[1].replace(/,\s*$/, '! ').replace(/([^\s])$/, '$1 ') : '';
  const resto = trocarPorPronome(texto.slice(saudacao ? m![1].length : 0).trimStart());
  return `${saudacao}Aqui é a ${nome}, secretária do Dr. Wesley. ${resto.charAt(0).toUpperCase()}${resto.slice(1)}`;
}
