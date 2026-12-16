// Memória do contato (regra absoluta do Dr. Wesley de 16/12, caso Leandro 51 9847-5482): antes de responder, a Iara
// olha as conversas anteriores e a ficha do CRM e fica com isso gravado sobre aquele contato.
//
// A memória é a "ficha do caso" do CRM (resumo, documentos, combinados, o que falta), que o CRM monta lendo a conversa
// INTEIRA, inclusive o que o contato conversou com o Dr. Wesley, os áudios e o texto dos documentos. Antes, a Iara
// lia só as últimas 30 mensagens e só anotava na ficha o que ela mesma conversava: o "safra 2024" que o Leandro
// disse ao Dr. Wesley em 10/12 ficou fora e ela perguntou de novo em 16/12.
//
// Regra de atualização: a memória cobre a conversa até um ponto (ultimaMsg); a Iara lê também as últimas 30
// mensagens. Se o que veio depois da memória cabe nessas 30, nada se perde e a memória é atualizada em segundo
// plano. Se não cabe (ou não existe memória e a conversa é maior que a janela), a Iara espera o CRM atualizar
// antes de responder.
import { getDb } from './db';
import { pedirResumoDoCaso, type FichaCRM, type ResumoCasoCRM } from '../integrations/crm';

export const JANELA_MENSAGENS = 30;
const FOLGA = 5; // mensagens de margem antes de a janela deixar de cobrir o que veio depois da memória
const NOVAS_PARA_ATUALIZAR = 6; // a partir daqui a memória é atualizada em segundo plano
const TTL_CACHE = 30 * 60000;

const cache = new Map<string, { texto: string; em: number }>();
const chave = (phone: string) => String(phone || '').replace(/\D/g, '').slice(-8);

function variantes(phone: string): string[] {
  const d = String(phone || '').replace(/\D/g, '');
  return Array.from(new Set([phone, d, d + '@c.us']));
}

/** Mensagens do contato guardadas pela Iara depois de `desdeSeg` (epoch em segundos). */
export function contarMensagens(phone: string, desdeSeg = 0): number {
  try {
    const v = variantes(phone);
    const r = getDb().prepare(`SELECT COUNT(*) n FROM messages WHERE phone IN (${v.map(() => '?').join(',')}) AND role IN ('client','iara','wesley') AND created_at > ?`).get(...v, desdeSeg) as any;
    return Number(r?.n || 0);
  } catch { return 0; }
}

/** Última memória lida para o contato (para a conferência de saída, sem nova chamada ao CRM). */
export function memoriaEmCache(phone: string): string | null {
  const c = cache.get(chave(phone));
  return c && Date.now() - c.em < TTL_CACHE ? c.texto : null;
}

/** Só o campo "resumo" da memória (as datas das linhas de documentos e combinados confundem a busca por ano). */
export function resumoDaMemoria(memoria: string | null | undefined): string {
  const t = String(memoria || '');
  const m = t.match(/RESUMO DO CASO\s*\n([\s\S]*?)(\n\n[A-ZÇÃÕÁÉÍÓÚ ?]{6,}\n|$)/);
  return m ? m[1] : t.split(/\n\n/)[0] || '';
}

export interface DecisaoMemoria { acao: 'usar' | 'atualizar_depois' | 'esperar' | 'sem_memoria'; novas: number }

/** Decide o que fazer com a memória (pura, para os testes). */
export function decidir(rc: ResumoCasoCRM | null | undefined, total: number, novasDesdeMemoria: number, janela = JANELA_MENSAGENS): DecisaoMemoria {
  if (!rc || !rc.texto) return total > janela - FOLGA ? { acao: 'esperar', novas: total } : { acao: 'sem_memoria', novas: total };
  if (novasDesdeMemoria > janela - FOLGA) return { acao: 'esperar', novas: novasDesdeMemoria };
  if (novasDesdeMemoria >= NOVAS_PARA_ATUALIZAR) return { acao: 'atualizar_depois', novas: novasDesdeMemoria };
  return { acao: 'usar', novas: novasDesdeMemoria };
}

/**
 * Memória do contato para a resposta de agora. Nunca derruba a resposta: com o CRM fora, segue com o que tem.
 * `ficha` é a ficha já lida (para não buscar duas vezes).
 */
export async function memoriaDoContato(phone: string, ficha: FichaCRM | null | undefined, janela = JANELA_MENSAGENS): Promise<string | null> {
  if (!phone || phone === 'simulador' || /@g\.us$/.test(phone)) return null;
  const rc = ficha?.resumoCaso || null;
  const total = contarMensagens(phone);
  const novas = rc ? contarMensagens(phone, Math.floor(Number(rc.ultimaMsg || rc.em || 0) / 1000)) : total;
  const d = decidir(rc, total, novas, janela);
  let texto = rc?.texto || null;
  if (d.acao === 'esperar') {
    const t0 = Date.now();
    const novo = await pedirResumoDoCaso(phone, true);
    if (novo?.texto) texto = novo.texto;
    console.log(`[memoria] ${phone}: memória ${novo?.texto ? 'atualizada' : 'NÃO atualizada (segue com a que havia)'} antes de responder (${d.novas} mensagens fora da leitura, ${Math.round((Date.now() - t0) / 1000)} s)`);
  } else if (d.acao === 'atualizar_depois' || d.acao === 'sem_memoria') {
    pedirResumoDoCaso(phone, false).catch(() => {});
  }
  if (texto) cache.set(chave(phone), { texto, em: Date.now() });
  return texto;
}

/** Atualiza a memória em segundo plano quando a conversa anda sem a Iara (o Dr. Wesley conduzindo). */
export function lembrarDepois(phone: string, ficha: FichaCRM | null | undefined): void {
  if (!phone || /@g\.us$/.test(phone)) return;
  const rc = ficha?.resumoCaso || null;
  const novas = rc ? contarMensagens(phone, Math.floor(Number(rc.ultimaMsg || rc.em || 0) / 1000)) : contarMensagens(phone);
  if (novas >= NOVAS_PARA_ATUALIZAR) pedirResumoDoCaso(phone, false).catch(() => {});
}

export const BLOCO_MEMORIA = (texto: string | null | undefined) => texto ? `MEMÓRIA DO CONTATO (regra absoluta do Dr. Wesley de 16/12: leia ANTES de responder). É a ficha do caso no CRM, montada a partir da conversa INTEIRA com este contato, inclusive o que ele conversou com o Dr. Wesley, os áudios e os documentos. O que está aqui JÁ É SABIDO:
- Não pergunte de novo nada que está aqui (lavoura, safra, ano, banco, seguradora, cidade, motivo da negativa, documentos já recebidos, o que já foi combinado). Nem com outras palavras.
- Use para responder com conhecimento do caso e ligar a resposta ao que já foi conversado.
- Se a conversa recente disser algo diferente, vale a conversa recente.
- Nunca cite a ficha ou o CRM ao cliente.
${String(texto).slice(0, 6000)}` : '';
