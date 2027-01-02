// Qualificação do lead independente da resposta (31/12). Antes, saber se o lead é produtor rural com problema só
// acontecia quando a Iara redigia uma resposta de Vendas. Lead que respondia ao próprio Dr. Wesley ("Wesley atendendo",
// nenhum rascunho) nunca era lido: não ganhava a marca de potencial e não entrava no relatório das 6h.
// Aqui a conversa é só LIDA (nada é enviado ao contato) e o resultado vai para a ficha do CRM.
import { getDb, getHistory, getSetting, setSetting, isBlacklisted } from '../memory/db';
import { fichaDoCRM, registrarNaFicha } from '../integrations/crm';
import { motivoSemAusencia } from '../flow/ausenciaLead';
import { formatarHistorico } from '../responder/historico';
import { criarMensagem } from '../ia';

const HORAS = 72;            // conversas com mensagem do contato neste período
const SILENCIO_S = 5 * 60;   // espera ele parar de escrever
const POR_RODADA = 15;
const MAX_FALHAS = 5;

const so = (p: string) => String(p).replace(/\D/g, '');
const chave = (p: string) => 'qualificado:' + so(p);
const agoraS = () => Math.floor(Date.now() / 1000);

/** Esta conversa já foi lida até este momento (também chamado quando a resposta de Vendas grava o perfil). */
export function marcarQualificado(phone: string, ate = agoraS()): void { setSetting(chave(phone), String(ate)); }

/** Contatos com mensagem nova desde a última leitura, os mais antigos primeiro. */
export function aQualificar(agora = agoraS()): Array<{ phone: string; ultimo: number }> {
  const linhas = getDb().prepare(`SELECT phone, MAX(created_at) AS ultimo FROM messages
    WHERE role = 'client' AND created_at > ? AND phone NOT LIKE '%@g.us' GROUP BY phone HAVING ultimo <= ? ORDER BY ultimo`)
    .all(agora - HORAS * 3600, agora - SILENCIO_S) as Array<{ phone: string; ultimo: number }>;
  return linhas.filter(l => Number(getSetting(chave(l.phone)) || 0) < l.ultimo);
}

export interface Perfil { agricultor: 'sim' | 'nao' | 'nao_sabe'; planta: string | null; problema: string | null; potencial: boolean; lead: boolean; motivo: string }

/** Confere o que a IA devolveu. Potencial = tem um problema dos nossos serviços e não disse que não é do campo. */
export function interpretar(j: any): Perfil | null {
  if (!j || typeof j !== 'object' || !('agricultor' in j)) return null;
  // A IA às vezes escreve "não", "não sabe" ou null (01/01): vale o sentido, não a grafia
  const a = String(j.agricultor ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const txt = (v: unknown, n: number) => (typeof v === 'string' && v.trim() && !/^(null|nenhum)$/i.test(v.trim()) ? v.trim().slice(0, n) : null);
  const agricultor: Perfil['agricultor'] = a === 'sim' || a === 'true' ? 'sim' : a === 'nao' || a === 'false' ? 'nao' : 'nao_sabe';
  const problema = txt(j.problema, 300);
  const potencial = !!problema && agricultor !== 'nao' && j.engano !== true;
  return { agricultor, planta: txt(j.planta, 120), problema, potencial, lead: potencial, motivo: txt(j.motivo, 300) || '' };
}

function pedido(historico: Array<{ role: string; body: string }>): string {
  return `Conversa de WhatsApp de um contato com um escritório de advocacia que atende produtores rurais (Proagro e seguro agrícola negados ou atrasados, dívida e financiamento rural, juros, leilão de terra, seguro de máquina).
"Dr. Wesley" é o advogado, "Iara" é a secretária, "Cliente" é o contato. "[Áudio ...]" é transcrição automática e pode ter palavras erradas: entenda pelo sentido.

CONVERSA (a mais recente por último):
${formatarHistorico(historico, 40)}

Leia a conversa inteira, inclusive o que o Dr. Wesley perguntou, e diga quem é este contato. Use só o que ELE disse sobre si; a frase automática "Vi o anúncio sobre..." sozinha não prova nada.
- agricultor: "sim" se ele planta, cria, arrenda ou fala da própria lavoura, custeio, Pronaf, safra, leite ou gado; "nao" só se ele disse que não trabalha com isso; senão "nao_sabe".
- problema: o problema concreto que ELE contou e em que o escritório pode ajudar (seguro ou Proagro negado, pago a menos ou demorando, prejuízo na lavoura, dívida, financiamento, juros, leilão), em 1 linha com as palavras dele e os números que ele deu; null se não contou nenhum.
- engano: true só se ele disse que clicou sem querer, foi engano ou não tem interesse.
Responda SOMENTE JSON: {"agricultor": "sim" | "nao" | "nao_sabe", "planta": "o que planta ou cria, ou null", "problema": "texto ou null", "engano": true ou false, "motivo": "frase curta"}`;
}

/** Lê uma conversa e grava na ficha. Nunca envia nada ao contato. */
export async function qualificarConversa(phone: string, ultimo = agoraS()): Promise<'gravado' | 'sem_dados' | 'nao_e_lead' | 'falhou'> {
  const ficha = await fichaDoCRM(phone).catch(() => null);
  if (!ficha) { console.error(`[qualificar] ${phone}: ficha do CRM não veio`); return 'falhou'; }
  if (isBlacklisted(phone) || motivoSemAusencia(phone, ficha) === null) { marcarQualificado(phone, ultimo); return 'nao_e_lead'; }
  const historico = (getHistory(phone, 90) as any[]).slice(-60).map(m => ({ role: m.role, body: m.body }));
  let p: Perfil | null = null, bruto = '';
  try {
    const r = await criarMensagem('rapido', { tarefa: 'qualificar_lead', max_tokens: 400, messages: [{ role: 'user', content: pedido(historico) }] });
    const b = r.content[0];
    bruto = b && b.type === 'text' ? b.text : `(${b?.type || 'vazio'}, ${r.stop_reason})`;
    p = interpretar(JSON.parse((bruto.match(/\{[\s\S]*\}/) || ['null'])[0]));
    if (!p) console.error(`[qualificar] ${phone}: resposta da IA fora do formato (${bruto.length} caracteres, ${r.stop_reason})`);
  } catch (e) { console.error(`[qualificar] ${phone}:`, (e as Error).message); }
  if (!p) return 'falhou';
  if (p.agricultor === 'nao_sabe' && !p.problema) { marcarQualificado(phone, ultimo); return 'sem_dados'; }
  const g = await registrarNaFicha(phone, { tipo: 'perfil_agro', agricultor: p.agricultor, planta: p.planta, problema: p.problema, potencial: p.potencial, em: ultimo * 1000 }) as any;
  if (!g?.ok) { console.error(`[qualificar] ${phone}: o CRM não confirmou a gravação`); return 'falhou'; }
  marcarQualificado(phone, ultimo);
  if (p.potencial) {
    setSetting('lead_potencial:' + so(phone), '1');
    // Só confirma lead; quem parece engano não é excluído por aqui (a conversa pode ser do Dr. Wesley)
    registrarNaFicha(phone, { tipo: 'triagem', veredito: 'lead', motivo: p.motivo || p.problema, mensagem: String([...historico].reverse().find(m => m.role === 'client')?.body || '').slice(0, 300) }).catch(() => {});
    import('./vendas').then(v => v.atualizarPerfilENota(phone, historico, ficha)).catch(() => {});
  }
  console.log(`[qualificar] ${phone}: ${p.potencial ? 'COM POTENCIAL' : 'sem potencial'} (agricultor: ${p.agricultor})`);
  return 'gravado';
}

let rodando = false;
export async function rodarQualificacao(): Promise<{ lidos: number; pendentes: number }> {
  if (rodando || !process.env.CRM_URL || !process.env.CRM_API_KEY) return { lidos: 0, pendentes: 0 };
  rodando = true;
  try {
    const lista = aQualificar();
    let lidos = 0;
    for (const c of lista.slice(0, POR_RODADA)) {
      const r = await qualificarConversa(c.phone, c.ultimo).catch(() => 'falhou' as const);
      if (r !== 'falhou') { lidos++; continue; }
      // Falha: tenta de novo nas próximas rodadas, sem prender a fila para sempre
      const kf = 'qualificar_falhas:' + so(c.phone), [u, n] = String(getSetting(kf) || '').split(':');
      const falhas = (u === String(c.ultimo) ? Number(n) || 0 : 0) + 1;
      setSetting(kf, `${c.ultimo}:${falhas}`);
      if (falhas >= MAX_FALHAS) { marcarQualificado(c.phone, c.ultimo); console.error(`[qualificar] ${c.phone}: ${falhas} falhas, fica para a próxima mensagem dele`); }
    }
    return { lidos, pendentes: Math.max(0, lista.length - lidos) };
  } finally { rodando = false; }
}
