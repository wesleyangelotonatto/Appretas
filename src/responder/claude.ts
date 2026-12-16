import { criarMensagem } from '../ia';
import { BLOCO_MEMORIA } from '../memory/memoriaContato';
import { formatarHistorico } from './historico';
import { ajustarEspanto } from './expressoes';
import { buildSystemPrompt, aplicarGlossario, type Genero } from '../persona';
import { getRecentCorrections } from '../memory/db';
import type { ClassificationType } from '../classifier/groq';


const TYPE_INSTRUCTIONS: Record<string, string> = {
  PROCESSO_ATIVO: `O cliente é um cliente ativo com um caso em andamento — pode ser um processo judicial ou um contrato/serviço não-judicial (elaboração, revisão, consultoria). Não assuma que é sempre um processo judicial. Informe sobre o andamento de forma simples e clara, usando os dados do DJEN e Trello fornecidos quando existirem (DJEN só se aplica a processo judicial). Se não houver dados, diga que vai verificar com o Dr. Wesley.`,
  NOVO_CASO_CLIENTE_ANTIGO: `O cliente é um cliente já atendido anteriormente, mas está trazendo um assunto novo. Recepcione-o, pergunte sobre o novo assunto e diga que vai repassar ao Dr. Wesley.`,
  LEAD_NOVO: `É um potencial novo cliente. Recepcione formalmente, pergunte o nome, o que precisa e peça para detalhar a situação. Se for caso jurídico, peça que envie documentos se tiver.`,
  NEGOCIO_PARTICULAR: `É um contato de negócio (não-advocatício). Recepcione educadamente, anote a pauta e diga que vai repassar ao Dr. Wesley.`,
  AMIGO_PESSOAL: `É uma mensagem de amigo/pessoal. Responda de forma leve e informal, dizendo que Wesley está em atendimento e vai retornar.`,
  INSTITUCIONAL: `É um contato institucional (OAB, Maçonaria, etc.). Resposta MUITO formal. Recepcione, anote a pauta e diga que Dr. Wesley retornará em breve.`,
  DESCONHECIDO: `A mensagem não traz dado novo classificável (pode ser cobrança de prazo, reclamação sobre demora, agradecimento, pergunta sobre quando o Dr. Wesley vai responder, etc.). Responda de forma direta e acolhedora ao que o cliente disse, sem repetir perguntas já feitas no histórico. Se ele estiver perguntando quanto tempo vai demorar, diga que não pode prometer prazo exato, mas que o Dr. Wesley foi avisado e responderá assim que possível.`,
};

export async function draftResponse(
  type: ClassificationType | string,
  clientMessage: string,
  context: string,
  genero: Genero = 'N',
  historico: Array<{ role: string; body: string }> = [],
  memoria: string | null = null
): Promise<string> {
  const typeInstruction = TYPE_INSTRUCTIONS[type] || TYPE_INSTRUCTIONS['DESCONHECIDO'];

  const historicoFormatado = historico.length > 0
    ? formatarHistorico(historico)
    : '(nenhuma mensagem anterior nesta conversa)';

  // O que a Iara JÁ disse nas últimas falas dela: não pode repetir, só fazer remissão ("como informei há pouco")
  const falasIara = historico.filter(m => m.role === 'iara').slice(-4).map(m => String(m.body || ''));
  const jaDisse: string[] = [];
  if (falasIara.some(f => /dia\s+[úu]til/i.test(f))) jaDisse.push('o prazo de retorno de até 1 dia útil');
  if (falasIara.some(f => /paci[êe]ncia|compreens[ãa]o/i.test(f))) jaDisse.push('o pedido de paciência e compreensão pelo volume de mensagens');
  if (falasIara.some(f => /repass|encaminh|levar ao dr|passar (tudo )?ao dr/i.test(f))) jaDisse.push('que vai repassar o assunto ao Dr. Wesley');
  if (falasIara.some(f => /acompanhar internamente|prioridade|agilidade/i.test(f))) jaDisse.push('que vai acompanhar internamente e pedir prioridade');
  if (falasIara.some(f => /algo mais que (eu )?precis/i.test(f))) jaDisse.push('a pergunta "algo mais que eu precise passar a ele?"');
  const blocoJaDisse = jaDisse.length ? `
ATENÇÃO — VOCÊ JÁ DISSE NESTA CONVERSA: ${jaDisse.join('; ')}.
NÃO repita nada disso com as mesmas palavras nem com frases parecidas: repetir faz a pessoa perceber um atendimento automático.
- Responda só ao que há de NOVO na última mensagem dela.
- Se precisar retomar algo que já disse, faça uma remissão curta e natural, variando a forma: "como comentei há pouco", "conforme informei antes", "como já havia adiantado", "seguindo o que combinamos acima".
- NÃO escreva de novo o prazo de 1 dia útil nem o pedido de paciência; no máximo uma remissão ("sigo acompanhando, como informei").
- Use estrutura e começo de frase DIFERENTES das suas falas anteriores (veja-as no histórico): se a anterior começou com "Recebi", "Anotei" ou "Entendo", comece de outro jeito.
- Se a mensagem dela for só um agradecimento ou um "ok", responda em uma frase curta, sem repetir nada.
` : '';

  const userPrompt = `TIPO DE ATENDIMENTO: ${type}
INSTRUÇÃO: ${typeInstruction}
${memoria ? '\n' + BLOCO_MEMORIA(memoria) + '\n' : ''}
HISTÓRICO DA CONVERSA (leia com atenção antes de responder, para não repetir perguntas já respondidas nem se apresentar de novo):
${historicoFormatado}

CONTEXTO (dados do sistema):
${context}

ÚLTIMA MENSAGEM DO CLIENTE (a que você está respondendo agora):
"${clientMessage}"

Redija a resposta da Iara considerando tudo que já foi dito na conversa.
${blocoJaDisse}
FORMATO OBRIGATÓRIO: UM parágrafo curto, no máximo 4 frases. Receptivo e acolhedor, com seriedade; chame pelo primeiro nome quando souber.
- Acolher é mostrar que recebeu e entendeu, pedir paciência e compreensão quando houver espera e dizer que o caso terá prioridade. Sem exagero sentimental
- Sem encerramento de cortesia que não acrescenta ("fico à disposição", "qualquer dúvida estou aqui", "espero ter ajudado")
- Não escreva saudação nem se apresente: o sistema coloca isso antes do seu texto quando é a primeira resposta do dia
- Se o CONTEXTO tiver "trello" ou "trelloPorNome", diga a última movimentação registrada (ou que não há movimentação nova) em linguagem simples; nunca diga que não localizou o cadastro
- Não repita o que já foi dito antes nesta conversa, nem com outras palavras. Se não há nada novo a dizer, responda apenas o essencial
- Nunca dar parecer jurídico. Nunca mencionar valores. Nunca repetir pergunta cuja resposta já está no histórico`;

  const corrections = getRecentCorrections(20);
  const correctionsSection = corrections.length > 0
    ? `\n\nCORREÇÕES ANTERIORES (aprenda com estas edições de Wesley — prefira o estilo corrigido):\n` +
      // 120 caracteres cortavam a correção justamente onde ela começava: as
      // respostas têm ~200 e a diferença costuma estar depois da saudação, então
      // o modelo recebia duas frases quase idênticas e não via o que mudou
      corrections.map((c, i) => `${i + 1}. Original: "${c.original.slice(0, 700)}"\n   Corrigido: "${c.corrected.slice(0, 700)}"`).join('\n')
    : '';

  const response = await criarMensagem('resposta', {
    tarefa: 'resposta_cliente',
    max_tokens: 500,
    system: buildSystemPrompt(genero) + correctionsSection,
    cacheSystem: true,
    messages: [{ role: 'user', content: userPrompt }],
  });

  const block = response.content[0];
  let draft = block && block.type === 'text' ? block.text : '';
  // Rede de segurança: o prazo de 1 dia útil já foi dito há pouco e a IA repetiu mesmo assim → sai a frase repetida
  if (draft && falasIara.slice(-2).some(f => /dia\s+[úu]til/i.test(f)) && /dia\s+[úu]til/i.test(draft)) {
    const frases = draft.split(/(?<=[.!?])\s+/);
    const sem = frases.filter(f => !/dia\s+[úu]til/i.test(f));
    if (sem.length && sem.join(' ').trim().length >= 40) {
      const remissao = ['Sigo acompanhando o retorno, como informei há pouco.', 'Como comentei antes, continuo acompanhando para que a resposta venha logo.', 'Conforme já adiantei, estou acompanhando isso de perto.'][Math.floor(Math.random() * 3)];
      draft = sem.join(' ').trim() + (/(acompanh|como (informei|comentei|adiantei))/i.test(sem.join(' ')) ? '' : ' ' + remissao);
    }
  }
  // Expressão de espanto repetida ("barbaridade" de novo, ou logo depois de outra): sai (regra de 11/12)
  if (draft) draft = ajustarEspanto(draft, historico, clientMessage).mensagem;
  // Resposta cortada pelo limite de tamanho ou recusada pelo modelo não pode ir
  // direto ao cliente: marca para o orquestrador mandar para aprovação
  if (draft && response.stop_reason !== 'end_turn' && response.stop_reason !== 'stop_sequence') {
    console.warn(`[draftResponse] resposta incompleta (${response.stop_reason}) — vai para aprovação`);
    return MARCA_INCOMPLETO + aplicarGlossario(draft);
  }
  return aplicarGlossario(draft);
}

export const MARCA_INCOMPLETO = '\u27E6incompleto\u27E7';

export async function parseCommand(commandText: string, context: string): Promise<{
  action: string;
  params: Record<string, any>;
  response: string;
}> {
  const prompt = `Você é o interpretador de comandos da secretária Iara.

Contexto do sistema:
${context}

Comando recebido de Wesley:
"${commandText}"

Accões disponíveis:
- send_message: {phone, message} — enviar mensagem para um contato. Se o comando começar com "Responda:", "Manda:", "Envia:" ou similar, a ação é SEMPRE send_message e o "message" é todo o texto que vem depois dos dois-pontos, palavra por palavra (não resuma, não reescreva). Se o contexto não citar um telefone específico, use o "activePhone" do contexto como phone.
- update_trello: {cardName, status, note} — atualizar card no Trello
- create_lead: {name, phone, summary} — criar lead no Trello
- search_process: {query} — buscar processo no DJEN/Trello
- pause_contact: {phone} — pausar IA para um contato
- resume_contact: {phone} — retomar IA para um contato
- day_summary: {} — gerar resumo do dia
- save_drive_note: {phone, note} — salvar nota no Drive
- set_instruction: {phone, instruction} — definir instrução especial para contato
- schedule_followup: {phone, message, days} — agendar follow-up
- unknown: {} — só use esta ação se realmente não for possível identificar nenhuma das ações acima

Exemplo: comando 'Responda: ok, vou verificar' com activePhone "5544999998888" no contexto vira:
{"action": "send_message", "params": {"phone": "5544999998888", "message": "ok, vou verificar"}, "response": "Mensagem enviada"}

Responda APENAS com o JSON puro, sem markdown, sem \`\`\`, sem texto antes ou depois:
{"action": "nome_da_ação", "params": {...}, "response": "confirmação em português"}`;

  const response = await criarMensagem('resposta', {
    tarefa: 'comando_wesley',
    max_tokens: 300,
    messages: [{ role: 'user', content: prompt }],
  });

  const block = response.content[0];
  const text = block && block.type === 'text' ? block.text : '{}';
  try {
    // Remove markdown fences (```json ... ```) caso o modelo os inclua mesmo sendo instruído a não fazê-lo
    const cleaned = text.replace(/```json\s*|```\s*/g, '').trim();
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    return JSON.parse(jsonMatch ? jsonMatch[0] : cleaned);
  } catch (err) {
    console.error('[parseCommand] falha ao parsear resposta:', text);
    return { action: 'unknown', params: {}, response: 'Não entendi o comando. Tente novamente.' };
  }
}
