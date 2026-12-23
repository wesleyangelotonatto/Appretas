// Possível lead: número novo cuja 1ª mensagem o WhatsApp Web não conseguiu abrir (caso de 22/12, 22h24: lead do
// Proagro recebeu a recepção comprida da Secretária e o áudio dele ficou na espera de 60 min). Ele recebe a abertura
// de lead e fica marcado aqui; quando responde, é atendido no ritmo de lead e só então entra no CRM.
import { getSetting, setSetting } from '../memory/db';
import { avaliarLeadNovo, falaDoAssuntoDoEscritorio, travaDeNaoLead } from './triagemLead';

const chave = (phone: string) => 'possivel_lead:' + String(phone).replace(/\D/g, '');
const VALIDADE_MS = 7 * 24 * 3600 * 1000;

export function marcarPossivelLead(phone: string): void { try { setSetting(chave(phone), String(Date.now())); } catch { /* sem banco */ } }
export function limparPossivelLead(phone: string): void { try { setSetting(chave(phone), null); } catch { /* sem banco */ } }
export function ehPossivelLead(phone: string): boolean {
  try { return Date.now() - Number(getSetting(chave(phone)) || 0) < VALIDADE_MS; } catch { return false; }
}

/**
 * Lê a 1ª resposta dele à abertura. Devolve o motivo se NÃO for lead, ou null para seguir como lead. Resposta curta
 * ou confusa ("sim", áudio mal transcrito) segue como lead: a função Vendas pergunta qual é o caso, em vez de ele
 * ficar sem resposta.
 */
export async function motivoNaoEhLead(phone: string, texto: string): Promise<string | null> {
  const trava = travaDeNaoLead(texto);
  if (trava) return trava;
  if (falaDoAssuntoDoEscritorio(texto) || String(texto || '').trim().split(/\s+/).length < 8) return null;
  const v = await avaliarLeadNovo(phone, texto, { origemConfirmada: true });
  return !v.lead && v.encaminhar ? v.motivo : null;
}
