// Porteiro da saída (regra do Dr. Wesley de 17/12): "quando a última mensagem é minha, ela não manda mensagem, só com
// nova mensagem do cliente com algum questionamento, exceto follow-up de lead que não me respondeu". Vale para todo texto
// automático a cliente, venha de onde vier (resposta, rotina de 1 h, recesso, espera de aprovação, fila de reenvio).
// O que ele mesmo manda ou aprova sai sempre (regra de 08/12: avisar, não bloquear). Avisos de prazo e de audiência
// também saem (não podem se perder). Follow-up e demais envios proativos só são barrados se ele escreveu nas últimas
// 2 h (conversa ao vivo); fora disso seguem a leitura do caso de sempre.
import { getDb } from '../memory/db';

export const HORAS_AO_VIVO = 2;

// Textos que nunca são barrados pelo porteiro
const LIBERADOS = [
  /^rascunho aprovado$/, /^aviso aprovado$/, /^ordem do dr\. wesley$/i, /^mensagem do escrit[oó]rio$/,
  /^confirma[cç][aã]o de descadastro$/, /^aviso de prazo$/, /aviso de audi[eê]ncia$/,
  /^relat[oó]rio di[aá]rio$/, /^aviso de sistema$/,
];

export function liberadoPeloRotulo(rotulo?: string | null): boolean {
  const r = String(rotulo || '').trim();
  return LIBERADOS.some(re => re.test(r));
}

/** Envio proativo (follow-up, campanha, aviso de golpe): segue a exceção do follow-up. */
export function ehProativo(rotulo?: string | null): boolean {
  const r = String(rotulo || '');
  return r.startsWith('envio proativo:') || r === 'aviso de golpe' || r === 'aviso de mensagem não respondida';
}

/** Quando foi a última fala do Dr. Wesley, se ela é a última mensagem da conversa (envio em massa não conta). */
export function ultimaFalaEhDoWesley(phone: string): number | null {
  const ultima = getDb().prepare('SELECT role, body, created_at FROM messages WHERE phone = ? ORDER BY created_at DESC, id DESC LIMIT 1')
    .get(phone) as { role: string; body: string; created_at: number } | undefined;
  if (!ultima || ultima.role !== 'wesley') return null;
  if (String(ultima.body || '').startsWith('[Envio em massa')) return null;
  return Number(ultima.created_at) || null;
}

/** Motivo para barrar o texto, ou null se pode sair. */
export function barrarAposWesley(phone: string, opts: { rotulo?: string | null; interno?: boolean } = {}, agoraSeg = Math.floor(Date.now() / 1000)): string | null {
  if (opts.interno || liberadoPeloRotulo(opts.rotulo)) return null;
  let em: number | null = null;
  try { em = ultimaFalaEhDoWesley(phone); } catch { return null; }
  if (!em) return null;
  if (ehProativo(opts.rotulo)) {
    return agoraSeg - em < HORAS_AO_VIVO * 3600 ? `o Dr. Wesley falou por último há ${Math.round((agoraSeg - em) / 60)} min (conversa ao vivo)` : null;
  }
  return 'o Dr. Wesley falou por último na conversa';
}

/** Alguém do escritório (ele ou a própria Iara, em outra mensagem) escreveu ao contato depois de `desdeSeg`. */
export function escritorioEscreveuDepois(phone: string, desdeSeg: number, corpo: string): 'wesley' | 'iara' | null {
  const linhas = getDb().prepare("SELECT role, body FROM messages WHERE phone = ? AND role IN ('wesley','iara') AND created_at > ? ORDER BY created_at")
    .all(phone, desdeSeg + 5) as Array<{ role: string; body: string }>;
  for (const m of linhas) {
    if (m.role === 'wesley' && !String(m.body || '').startsWith('[Envio em massa')) return 'wesley';
    // A própria mensagem da fila é gravada no histórico: não conta como outra fala
    if (m.role === 'iara' && !mesmaMensagem(corpo, m.body)) return 'iara';
  }
  return null;
}

function mesmaMensagem(corpo: string, body: string): boolean {
  const n = (s: string) => String(s || '').replace(/[*_]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  const b = n(body), c = n(corpo);
  if (!b) return false;
  // A leitura do caso ou a identificação da secretária podem mexer no começo ou no fim: basta um dos lados bater
  return c.includes(b.slice(0, 80)) || c.includes(b.slice(-80));
}

/** A mensagem da fila foi descartada: tira do histórico a fala que tinha sido gravada como "Iara respondeu",
 *  para a conversa voltar a aparecer como esperando resposta (a rotina de 1 h relê o caso e escreve de novo). */
export function desfazerRegistroDaFila(phone: string, corpo: string, criadoSeg: number): number {
  const linhas = getDb().prepare("SELECT id, body FROM messages WHERE phone = ? AND role = 'iara' AND created_at BETWEEN ? AND ?")
    .all(phone, criadoSeg - 120, criadoSeg + 600) as Array<{ id: number; body: string }>;
  const alvo = linhas.find(m => mesmaMensagem(corpo, m.body));
  if (!alvo) return 0;
  return getDb().prepare('DELETE FROM messages WHERE id = ?').run(alvo.id).changes;
}
