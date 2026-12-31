// Caso que exige o Dr. Wesley (regra dele de 14/12, caso Leonir): quando o caso depende da análise ou da decisão
// dele (ou o lead é produtor rural com um problema de banco, dívida, seguro ou Proagro), a Iara não deixa a conversa
// morrer esperando a fila: diz, com o texto dele, que o Dr. Wesley vai entrar em contato e, em seguida, aproveita
// para continuar a entrevista com perguntas curtas (a primeira é a cidade). Uma vez por conversa.
import { getSetting, setSetting } from '../memory/db';
import type { Genero } from '../persona';
import { ehAberturaDeLead } from '../recepcao';

export const FRASE_EXIGE_WESLEY = 'Entendi. Bem, essa situação exige que seja realmente o Dr. Wesley pra responder, então vou pedir pra ele entrar em contato. Combinado?';
const RE_JA_ENCAMINHOU = /exige que seja realmente o dr\.? wesley/i;

export function perguntaCidade(genero: Genero = 'N'): string {
  return `Mas aproveitando, ${genero === 'F' ? 'a senhora' : 'o senhor'} é de qual cidade?`;
}

export function jaEncaminhou(phone: string, historico: { role: string; body: string }[] = []): boolean {
  if (getSetting('exige_wesley_em:' + phone.replace(/\D/g, ''))) return true;
  return historico.some(m => m.role !== 'client' && RE_JA_ENCAMINHOU.test(String(m.body || '')));
}

export function registrarEncaminhamento(phone: string, agora = Date.now()) {
  setSetting('exige_wesley_em:' + phone.replace(/\D/g, ''), String(agora));
}

// Instrução para o prompt depois que a frase saiu: a análise é do Dr. Wesley; a Iara só segue a entrevista curta
export const BLOCO_JA_ENCAMINHADO = `CASO JÁ ENCAMINHADO AO DR. WESLEY (regras dele de 14/12): nesta conversa já foi dito que "essa situação exige que seja realmente o Dr. Wesley pra responder" e que ele vai entrar em contato. A análise do caso é dele. A entrevista CONTINUA: agora a sua mensagem é a próxima pergunta CURTA, UMA por mensagem, seguindo as ★ do ROTEIRO DO PRODUTO (e os dados essenciais, quando faltarem), mas SÓ o que ninguém perguntou ainda e ele não contou (confira o histórico, os documentos e a ficha). A cidade já foi perguntada. Ligue a resposta ao que ele disse, sem ritmo de robô. Não analise o caso, não prometa resultado, não pergunte dia e horário de ligação. Quando as ★ acabarem, encerre dizendo de novo que vai passar tudo pro Dr. Wesley e que ele entra em contato e, na mesma mensagem, faça a OFERTA DE OUTROS SERVIÇOS (etapa 04), se ainda não foi feita nesta etapa. Nessas mensagens a certeza é "alta" e "exige_wesley" é false.`;

// Decisão do Dr. Wesley de 16/12 (casos Arnoldo 49 9112-2070 e Evandro 94 8422-8514): a frase "essa situação exige que
// seja realmente o Dr. Wesley" só sai quando for imprescindível e o contato NÃO estiver falando com ele.

/** O contato está falando direto com o Dr. Wesley ("Tudo bem, doutor?") ou a conversa é com ele (ele falou por último). */
export function falandoComWesley(texto: string, historico: { role: string; body: string }[] = []): boolean {
  const t = String(texto || '');
  const vocativo = /\b(bom dia|boa tarde|boa noite|tudo bem|tudo bom|tudo certo|ol[aá]|oi|opa|fala|beleza|obrigad[oa]|valeu)\W{0,4}(meu )?(doutor|dr|wesley)\b/i.test(t)
    || /(^|[.!?]\s*)(ô\s+)?(doutor|dr\.?|wesley)\s*[,!?]/i.test(t)
    || /,\s*(meu )?(doutor|dr\.?|wesley)\s*[?!.]*\s*$/i.test(t);
  const dele = historico.filter(m => m.role === 'wesley' && !String(m.body || '').startsWith('[Envio em massa'));
  // Lead que só ouviu a saudação (31/12, 43 9626-6086): o áudio é na voz dele, e o lead responde "Bom dia, doutor". Isso é
  // resposta à saudação, não conversa com ele: a Iara segue o atendimento.
  const soSaudacao = !dele.length && historico.some(m => m.role === 'iara' && ehAberturaDeLead(String(m.body || '')));
  if (vocativo && !soSaudacao) return true;
  const ultimo = [...historico].reverse().find(m => m.role === 'iara' || dele.includes(m));
  return ultimo?.role === 'wesley';
}

/** Imprescindível: só nos casos do agro em que o escritório atua (Proagro, seguro, dívida rural, leilão, revisão de juros). */
export function encaminharImprescindivel(produto: string | null | undefined): boolean {
  return /proagro|seguro|d[ií]vida|leil[aã]o|financiamento|revis|juros|m[aá]quina/i.test(String(produto || ''));
}
