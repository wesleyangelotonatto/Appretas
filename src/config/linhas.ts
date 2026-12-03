// Linhas de WhatsApp (4/12): "principal" = número do Dr. Wesley; "iara" = número próprio da Iara.
// Cada conversa guarda por qual linha o contato escreveu por último, e a resposta sai pela mesma.
// Sem WASPEED_TOKEN_IARA configurado, tudo continua saindo pela linha principal.
import { getDb } from '../memory/db';

export type Linha = 'principal' | 'iara';
let pronto = false;
function db() {
  const d = getDb();
  if (!pronto) { d.exec('CREATE TABLE IF NOT EXISTS linhas (phone TEXT PRIMARY KEY, linha TEXT NOT NULL, em INTEGER)'); pronto = true; }
  return d;
}
const dig = (p: string) => String(p || '').replace(/@.*/, '').replace(/\D/g, '');

export function linhaDe(phone: string): Linha {
  try { const r = db().prepare('SELECT linha FROM linhas WHERE phone = ?').get(dig(phone)) as { linha?: string } | undefined; return r?.linha === 'iara' ? 'iara' : 'principal'; }
  catch { return 'principal'; }
}
export function marcarLinha(phone: string, linha: string) {
  const l: Linha = linha === 'iara' ? 'iara' : 'principal', p = dig(phone);
  if (!p || linhaDe(p) === l) return;
  try { db().prepare('INSERT INTO linhas (phone, linha, em) VALUES (?, ?, ?) ON CONFLICT(phone) DO UPDATE SET linha = excluded.linha, em = excluded.em').run(p, l, Date.now()); }
  catch (e) { console.error('[linhas]', (e as Error).message); }
}
// Chave do Waspeed da linha em que o contato está
export function tokenWaspeed(phone: string): string {
  const t = process.env.WASPEED_TOKEN_IARA;
  return linhaDe(phone) === 'iara' && t ? t : (process.env.WASPEED_TOKEN || '');
}
export function linhaIaraAtiva(): boolean { return !!process.env.WASPEED_TOKEN_IARA; }

// ===== Regras por linha (4/12) =====
// Linha principal (número do Dr. Wesley): a Iara só responde quem escreveu, manda avisos de prazo e
// audiência, mensagens que ele mesmo agendou e o relacionamento dos clientes com processo ativo.
// Follow-up e relacionamento de LEADS não saem por ela.
// Linha da Iara: leads e follow-up. Cliente com processo ativo nunca recebe nada por ela.
// Pode ser desligado em Mensagens automáticas (setting regras_linha = '0').
import { getSetting } from '../memory/db';
import { fichaDoCRM } from '../integrations/crm';

export function regrasDeLinhaLigadas(): boolean { return getSetting('regras_linha') !== '0'; }
const GRUPOS_DE_CLIENTE = ['cliente_ativo', 'posfechamento'];
const SEMPRE_PELA_PRINCIPAL = ['retorno_agendado', 'crm', 'lembrete_agenda']; // o Dr. Wesley agendou ou mandou pelo painel; lembrete de horário marcado é aviso

/** Devolve o motivo do bloqueio, ou null se o envio de iniciativa do escritório pode sair por esta linha. */
export async function bloqueioDeLinha(phone: string, tipo: string, grupo?: string | null): Promise<string | null> {
  if (!regrasDeLinhaLigadas()) return null;
  const linha = linhaDe(phone);
  if (linha === 'principal') {
    if (SEMPRE_PELA_PRINCIPAL.includes(tipo)) return null;
    if (tipo === 'relacionamento' && grupo && GRUPOS_DE_CLIENTE.includes(grupo)) return null;
    return 'pelo número do Dr. Wesley a Iara só responde quem escreveu e manda avisos; follow-up de lead sai pelo número dela';
  }
  // linha da Iara
  if (grupo && GRUPOS_DE_CLIENTE.includes(grupo)) return 'cliente com processo ativo é atendido pelo número do Dr. Wesley';
  const f: any = await fichaDoCRM(phone).catch(() => null);
  if (f?.clienteAtivo) return 'cliente com processo ativo é atendido pelo número do Dr. Wesley';
  return null;
}
/** Cliente com processo ativo escrevendo no número da Iara: a resposta não sai sozinha, vai para aprovação. */
export async function exigeAprovacaoPorLinha(phone: string): Promise<boolean> {
  if (!regrasDeLinhaLigadas() || linhaDe(phone) !== 'iara') return false;
  const f: any = await fichaDoCRM(phone).catch(() => null);
  return !!f?.clienteAtivo;
}
