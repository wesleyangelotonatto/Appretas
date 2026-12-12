// Linhas de WhatsApp (4/12): "principal" = número do Dr. Wesley; "iara" = número próprio da Iara.
// Cada conversa guarda por qual linha o contato escreveu por último, e a resposta sai pela mesma.
// Sem WASPEED_TOKEN_IARA configurado, tudo continua saindo pela linha principal.
import { getDb } from '../memory/db';

export type Linha = 'principal' | 'iara' | 'prospeccao';
const EXTRAS: Linha[] = ['iara', 'prospeccao'];
const valida = (l: unknown): Linha => (EXTRAS as string[]).includes(String(l)) ? (l as Linha) : 'principal';
let pronto = false;
function db() {
  const d = getDb();
  if (!pronto) { d.exec('CREATE TABLE IF NOT EXISTS linhas (phone TEXT PRIMARY KEY, linha TEXT NOT NULL, em INTEGER)'); pronto = true; }
  return d;
}
const soDigitos = (p: string) => String(p || '').replace(/@.*/, '').replace(/\D/g, '');
// Mesmo formato do sistema (normalizePhone): 55 + DDD + número, sem o 9 extra nos DDDs acima de 30
const semNono = (d: string) => d.length === 13 && d.startsWith('55') && parseInt(d.substring(2, 4)) > 30 ? d.substring(0, 4) + d.substring(5) : d;
const dig = (p: string) => semNono(soDigitos(p));

export function linhaDe(phone: string): Linha {
  try { const r = db().prepare('SELECT linha FROM linhas WHERE phone = ?').get(dig(phone)) as { linha?: string } | undefined; return valida(r?.linha); }
  catch { return 'principal'; }
}
export function marcarLinha(phone: string, linha: string) {
  const l = valida(linha), p = dig(phone);
  if (!p || linhaDe(p) === l) return;
  try { db().prepare('INSERT INTO linhas (phone, linha, em) VALUES (?, ?, ?) ON CONFLICT(phone) DO UPDATE SET linha = excluded.linha, em = excluded.em').run(p, l, Date.now()); }
  catch (e) { console.error('[linhas]', (e as Error).message); }
}
const tokenDaLinha = (l: Linha) => l === 'iara' ? process.env.WASPEED_TOKEN_IARA : l === 'prospeccao' ? process.env.WASPEED_TOKEN_PROSPECCAO : process.env.WASPEED_TOKEN;
// Chave do Waspeed da linha em que o contato está
export function tokenWaspeed(phone: string): string { return tokenDaLinha(linhaDe(phone)) || process.env.WASPEED_TOKEN || ''; }
export function linhaIaraAtiva(): boolean { return !!process.env.WASPEED_TOKEN_IARA; }
export function linhaProspeccaoAtiva(): boolean { return !!process.env.WASPEED_TOKEN_PROSPECCAO; }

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

/**
 * Decide por qual número sai um envio de iniciativa do escritório e devolve o motivo do bloqueio (ou null).
 * Desenho dos três números (7/12):
 *  - principal (Dr. Wesley): recebe os anúncios e atende clientes com processo; a Iara só responde quem
 *    escreveu, manda avisos, o que ele agendou e o relacionamento dos clientes com processo ativo;
 *  - iara: follow-up de LEADS. O lead escreveu no número principal; o follow-up sai pelo número dela e,
 *    a partir daí, a conversa desse lead passa a ser por lá;
 *  - prospeccao: só listas de prospecção.
 * Quando o envio é liberado por outra linha, o contato é movido para ela antes de enviar.
 */
export async function bloqueioDeLinha(phone: string, tipo: string, grupo?: string | null, escolhida?: string | null): Promise<string | null> {
  if (!regrasDeLinhaLigadas()) return null;
  // O Dr. Wesley escolheu o número de saída (cartão de follow-up ou pendência): vale a escolha dele.
  // Única trava: cliente com processo ativo nunca recebe pelo número da Iara.
  if (escolhida === 'iara' || escolhida === 'principal') {
    if (escolhida === 'iara') {
      if (!linhaIaraAtiva()) return 'o número da Iara ainda não está ligado ao sistema';
      const fc: any = await fichaDoCRM(phone).catch(() => null);
      if (fc?.clienteAtivo || (grupo && GRUPOS_DE_CLIENTE.includes(grupo))) return 'cliente com processo ativo é atendido pelo número do Dr. Wesley';
    }
    marcarLinha(phone, escolhida); return null;
  }
  // Cobrança financeira: sempre pelo número da Iara (departamento financeiro), inclusive de cliente com processo
  if (tipo === 'cobranca') {
    if (!linhaIaraAtiva()) return 'a cobrança sai pelo número da Iara, que ainda não está ligado ao sistema';
    marcarLinha(phone, 'iara'); return null;
  }
  if (tipo === 'prospeccao') {
    if (!linhaProspeccaoAtiva()) return 'o número de prospecção ainda não está ligado ao sistema';
    marcarLinha(phone, 'prospeccao'); return null;
  }
  const linha = linhaDe(phone);
  const deCliente = !!grupo && GRUPOS_DE_CLIENTE.includes(grupo);
  if (SEMPRE_PELA_PRINCIPAL.includes(tipo)) return null;            // sai pela linha em que o contato está
  if (deCliente) { if (linha !== 'principal') marcarLinha(phone, 'principal'); return null; } // cliente: sempre pelo número do Dr. Wesley
  // follow-up de lead: pelo número da Iara
  if (!linhaIaraAtiva()) return 'follow-up de lead sai pelo número da Iara, que ainda não está ligado ao sistema';
  const f: any = await fichaDoCRM(phone).catch(() => null);
  if (f?.clienteAtivo) return 'cliente com processo ativo é atendido pelo número do Dr. Wesley';
  if (linha !== 'iara') marcarLinha(phone, 'iara');
  return null;
}
/** Cliente com processo ativo escrevendo no número da Iara: a resposta não sai sozinha, vai para aprovação. */
export async function exigeAprovacaoPorLinha(phone: string): Promise<boolean> {
  if (!regrasDeLinhaLigadas() || linhaDe(phone) === 'principal') return false;
  const f: any = await fichaDoCRM(phone).catch(() => null);
  return !!f?.clienteAtivo;
}

// ===== Identificador real do contato no WhatsApp (12/12) =====
// O sistema guarda o telefone sem o 9 extra nos DDDs acima de 30 (normalizePhone), porque era assim que o
// WhatsApp identificava esses números. Contas mais novas vêm COM o 9 (caso de 12/12: lead 35 91001-2236 chegou
// como 5535910012236@c.us). Enviar para o número sem o 9 dava "enviado" no Waspeed, mas a mensagem não chegava
// à conversa do contato: a abertura e o follow-up apareciam no painel e não no WhatsApp. Aqui fica guardado o
// identificador com que o contato realmente escreve, e todo envio usa esse.
let prontoWa = false;
function dbWa() {
  const d = getDb();
  if (!prontoWa) {
    d.exec('CREATE TABLE IF NOT EXISTS wa_ids (phone TEXT PRIMARY KEY, wa TEXT NOT NULL, em INTEGER)');
    // Lead do caso de 12/12, já conhecido: os próximos envios a ele saem certos sem esperar nova mensagem dele
    d.prepare('INSERT OR IGNORE INTO wa_ids (phone, wa, em) VALUES (?, ?, ?)').run('553510012236', '5535910012236', Date.now());
    prontoWa = true;
  }
  return d;
}
export function lembrarIdWhatsapp(from: string) {
  if (!from || /@(g\.us|lid|newsletter|broadcast)/.test(from) || from.includes('-')) return;
  const bruto = soDigitos(from);
  if (!bruto.startsWith('55') || parseInt(bruto.substring(2, 4)) <= 30) return;
  try {
    if (bruto.length === 13) dbWa().prepare('INSERT INTO wa_ids (phone, wa, em) VALUES (?, ?, ?) ON CONFLICT(phone) DO UPDATE SET wa = excluded.wa, em = excluded.em').run(semNono(bruto), bruto, Date.now());
    else if (bruto.length === 12) dbWa().prepare('DELETE FROM wa_ids WHERE phone = ?').run(bruto);
  } catch (e) { console.error('[wa_ids]', (e as Error).message); }
}
// Número para mandar ao Waspeed: o identificador real do contato, quando ele escreve com o 9
export function idWhatsapp(phone: string): string {
  const p = String(phone || '');
  if (p.includes('@')) return p;
  try { const r = dbWa().prepare('SELECT wa FROM wa_ids WHERE phone = ?').get(dig(p)) as { wa?: string } | undefined; return r?.wa || p; }
  catch { return p; }
}
