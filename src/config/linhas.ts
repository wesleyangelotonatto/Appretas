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
