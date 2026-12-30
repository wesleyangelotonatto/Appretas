import { getDb, getSetting } from '../memory/db';
import { ehDaFuncaoVendas } from '../vendas/vendas';
import type { FichaCRM } from '../integrations/crm';

// Pedido do Dr. Wesley (16/12): com a mensagem de ausência e o atendimento geral ligados, lead novo e lead que
// está numa etiqueta do funil NÃO recebem a mensagem de ausência (nem a de férias, nem a de fora do horário).
// Eles seguem no atendimento normal. Antes a exclusão só valia com a chave Vendas ligada/em treino e com a ficha
// do CRM já contando como Vendas; lead novo sem ficha ainda e lead com Vendas desligada recebiam a ausência.

const DIAS_LEAD_NOVO = 7;

// Etiquetas do funil (01 Novo Lead … 13 Sem resposta, menos 11 Fechado) e as de lead (ADS…, AGRO…, Tráfego…)
const RE_ETIQUETA_LEAD = /^(0[1-9]|10|12|13)\s|^ADS\b|^AGRO\b|^tr[aá]fego\b|novo lead/i;
// Cliente do escritório: recebe a ausência normalmente
const RE_ETIQUETA_CLIENTE = /^11\s|cliente/i;

export function ehClienteDoEscritorio(ficha: FichaCRM | null): boolean {
  if (ficha?.etapa?.codigo === '11') return true;
  return !!ficha?.etiquetas?.some(e => RE_ETIQUETA_CLIENTE.test(String(e).trim()));
}

// Contato novo: a primeira mensagem guardada (de qualquer lado) é dos últimos 7 dias
export function contatoNovo(phone: string, agoraS = Math.floor(Date.now() / 1000)): boolean {
  const row = getDb().prepare('SELECT MIN(created_at) AS primeira FROM messages WHERE phone = ?').get(phone) as { primeira: number | null } | undefined;
  if (!row?.primeira) return true;
  return agoraS - Number(row.primeira) < DIAS_LEAD_NOVO * 86400;
}

// Devolve o motivo para NÃO mandar a ausência a este contato, ou null quando a ausência pode sair
export function motivoSemAusencia(phone: string, ficha: FichaCRM | null): string | null {
  if (ehClienteDoEscritorio(ficha)) return null;
  if (ehDaFuncaoVendas(ficha)) return 'lead do funil';
  if (ficha?.etiquetas?.some(e => RE_ETIQUETA_LEAD.test(String(e).trim()))) return 'lead com etiqueta';
  if (getSetting('abertura_lead:' + String(phone).replace(/\D/g, ''))) return 'lead (já recebeu a abertura)';
  // Contato novo que a triagem já viu que não é lead (30/12) recebe a ausência
  if (contatoNovo(phone) && !getSetting('contato_geral:' + String(phone).replace(/\D/g, ''))) return 'lead novo';
  return null;
}
