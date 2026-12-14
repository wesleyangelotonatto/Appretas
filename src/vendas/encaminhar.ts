// Caso que exige o Dr. Wesley (regra dele de 14/12, caso Leonir): quando o caso depende da análise ou da decisão
// dele (ou o lead é produtor rural com um problema de banco, dívida, seguro ou Proagro), a Iara não deixa a conversa
// morrer esperando a fila: diz, com o texto dele, que o Dr. Wesley vai entrar em contato e, em seguida, aproveita
// para continuar a entrevista com perguntas curtas (a primeira é a cidade). Uma vez por conversa.
import { getSetting, setSetting } from '../memory/db';
import type { Genero } from '../persona';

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
