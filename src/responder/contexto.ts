// Leitura do caso antes de qualquer envio (regra absoluta do Dr. Wesley de 15/12, casos Leandro 555198475482 e
// 5519999620759). Antes, a IA lia a conversa e escrevia a resposta, mas depois dela vinham travas e textos fixos que
// saíam sem reler nada: a frase de espera sorteada ("vou dar uma olhada no que você mandou" para quem não mandou
// nada), a pergunta de esclarecimento fixa (para quem acabara de explicar o caso) e os avisos automáticos.
//
// Aqui fica:
// 1. o registro do que foi ESCRITO lendo a conversa (redação de Vendas, Secretária, follow-ups da IA);
// 2. a conferência de saída: todo texto que vai a cliente e NÃO foi escrito lendo a conversa (frase fixa, aviso
//    automático) é conferido com as últimas mensagens antes de sair: manda como está, adapta à conversa, ou segura;
// 3. o quadro de quem conduz a conversa (o Dr. Wesley ou a Iara) e o que o cliente está respondendo;
// 4. a conferência de "ritmo de robô": "Certo", "Anotado", "Entendi" em toda mensagem e devolver ao cliente o dado
//    que ele acabou de dizer (pedido de 15/12). Hoje isso estava só escrito no pedido à IA, e ela não obedecia.
import { criarMensagem } from '../ia';
import { getHistory } from '../memory/db';
import { memoriaEmCache, BLOCO_MEMORIA } from '../memory/memoriaContato';

type Msg = { role: string; body: string };

/** Mínimo de mensagens lidas antes de qualquer resposta (regra do Dr. Wesley: pelo menos as 15 anteriores). */
export const MENSAGENS_LIDAS = Math.max(15, Number(process.env.CONTEXTO_MENSAGENS) || 20);

const so = (t: string) => String(t || '').replace(/\D/g, '');
const normal = (t: string) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const quem = (role: string) => (role === 'client' ? 'Cliente' : role === 'iara' ? 'Iara' : 'Dr. Wesley');

// ─── 1. Registro do que foi escrito lendo a conversa ─────────────────────────────────────────────────────────
const escritos = new Map<string, Array<{ t: string; em: number }>>();
const VALIDADE_MS = 2 * 3600 * 1000;

/** A redação que leu a conversa registra aqui o texto que vai sair. O envio desse texto não passa de novo pela conferência. */
export function registrarEscritoPeloContexto(phone: string, texto: string) {
  const t = normal(texto);
  if (t.length < 8) return;
  const k = so(phone).slice(-8), agora = Date.now();
  const lista = (escritos.get(k) || []).filter(x => agora - x.em < VALIDADE_MS);
  lista.push({ t, em: agora });
  escritos.set(k, lista.slice(-20));
}

/** O texto a enviar contém um texto registrado (o envio pode ter ganhado o cumprimento do dia ou a apresentação). */
export function foiEscritoPeloContexto(phone: string, texto: string): boolean {
  const n = normal(texto), agora = Date.now();
  return (escritos.get(so(phone).slice(-8)) || []).some(x => agora - x.em < VALIDADE_MS && n.includes(x.t));
}

// ─── 2. Quadro da conversa: quem conduz e o que o cliente está respondendo ───────────────────────────────────
export interface QuadroConversa { conduz: 'wesley' | 'iara' | null; ultimaDoEscritorio: string; respondendoA: string | null }

export function quadroDaConversa(historico: Msg[]): QuadroConversa {
  let i = historico.length - 1;
  while (i >= 0 && historico[i].role === 'client') i--;
  if (i < 0) return { conduz: null, ultimaDoEscritorio: '', respondendoA: null };
  const ult = historico[i];
  // Falas seguidas do escritório (o Dr. Wesley manda "Bom diaa" e um áudio): juntas são o que o cliente responde
  const bloco: string[] = [];
  for (let j = i; j >= 0 && historico[j].role === ult.role; j--) bloco.unshift(String(historico[j].body || ''));
  const temCliente = historico.slice(i + 1).some(m => m.role === 'client');
  return { conduz: ult.role === 'wesley' ? 'wesley' : 'iara', ultimaDoEscritorio: bloco.join('\n'), respondendoA: temCliente ? bloco.join('\n') : null };
}

/** Bloco para os pedidos à IA: deixa explícito quem está conduzindo e a que o cliente está respondendo agora. */
export function blocoQuemConduz(historico: Msg[]): string {
  const q = quadroDaConversa(historico);
  if (!q.conduz || !q.respondendoA) return '';
  const fala = q.respondendoA.slice(-1500);
  if (q.conduz === 'wesley') return `QUEM ESTÁ CONDUZINDO ESTA CONVERSA: o próprio Dr. Wesley. A última fala do escritório foi DELE:
"""${fala}"""
O cliente está RESPONDENDO a isso. A sua mensagem é a continuação da conversa do Dr. Wesley: responda ao que o cliente disse
sobre o assunto que o Dr. Wesley estava tratando (documento, gerente, banco, o que for). Não mude de assunto, não comece entrevista
nem pergunta de roteiro no meio dessa resposta, não diga que vai "olhar o que ele mandou" se ele não mandou nada, e não fale como
se fosse o Dr. Wesley.`;
  return `A ÚLTIMA FALA DO ESCRITÓRIO (a que o cliente está respondendo agora) foi da Iara:
"""${fala}"""
Responda em cima da resposta dele a isso.`;
}

// ─── 3. Ritmo de robô: confirmação em toda mensagem e eco do que o cliente disse ─────────────────────────────
const RE_CONFIRMA_INICIO = /^\s*(certo|anotado|anotei|entendi|entendo|beleza|fechou|perfeito|ok|okay|show|[oó]timo|combinado|t[aá] bom|tudo certo|recebi|blz)\b/i;
const RE_ANOTADO = /\banot(ad[oa]|ei|o aqui)\b/i;
const PALAVRAS_VAZIAS = new Set('para pra pro com que como mais mas isso esse essa este esta aqui ali sim nao foi era ser tem ter tinha voce senhor senhora entao porque quando onde qual quais dele dela nos eles elas meu minha seu sua tudo bem bom dia tarde noite'.split(' '));

function palavrasDoConteudo(t: string): Set<string> {
  return new Set(normal(t).replace(/[^a-z0-9/ ]/g, ' ').split(' ').filter(w => (w.length >= 4 || /\d/.test(w)) && !PALAVRAS_VAZIAS.has(w)));
}

/**
 * Problemas de ritmo de robô na mensagem que a Iara quer mandar. Vazio = natural.
 * - abrir com confirmação ("Certo", "Entendi", "Anotado"…) quando uma das 3 últimas falas da Iara já abriu assim;
 * - "anotado" quando já foi dito nas 4 últimas falas da Iara;
 * - devolver ao cliente o dado que ele acabou de dizer ("Anotado, safra 2023/2024 em Camaquã.").
 */
export function ritmoDeRobo(mensagem: string, historico: Msg[]): string[] {
  const m = String(mensagem || '').trim();
  if (!m) return [];
  const problemas: string[] = [];
  const falasIara = historico.filter(x => x.role === 'iara').slice(-4).map(x => String(x.body || '').replace(/^\*_[^\n]*_\*\n/, '').replace(/^(bom dia|boa tarde|boa noite)[^!.]*[!.]\s*/i, ''));
  const abre = RE_CONFIRMA_INICIO.test(m.replace(/^(bom dia|boa tarde|boa noite)[^!.]*[!.]\s*/i, ''));
  if (abre && falasIara.slice(-3).some(f => RE_CONFIRMA_INICIO.test(f))) problemas.push('abre com confirmação ("Certo", "Entendi", "Anotado"…) de novo: uma das últimas mensagens já abriu assim');
  if (RE_ANOTADO.test(m) && falasIara.some(f => RE_ANOTADO.test(f))) problemas.push('diz "anotado" de novo');
  // Eco: a primeira frase (antes da pergunta) só devolve o que o cliente acabou de dizer
  const ultCli = [...historico].reverse().find(x => x.role === 'client');
  if (ultCli) {
    const primeira = (m.match(/^[^.!?]*[.!]/) || [''])[0];
    if (primeira && !/\?/.test(primeira)) {
      const doCliente = palavrasDoConteudo(ultCli.body);
      const ditas = Array.from(palavrasDoConteudo(primeira)).filter(w => doCliente.has(w));
      const curtas = primeira.split(/\s+/).length <= 10;
      if (ditas.length >= 2 || (ditas.length >= 1 && RE_CONFIRMA_INICIO.test(primeira) && curtas) || (RE_ANOTADO.test(primeira) && ditas.length >= 1))
        problemas.push(`repete de volta o que o cliente acabou de dizer (${ditas.join(', ')})`);
    }
  }
  return problemas;
}

function extrairJson(texto: string): any {
  const s = String(texto || '');
  const ini = s.indexOf('{');
  if (ini < 0) return null;
  let nivel = 0, dentro = false, esc = false;
  for (let i = ini; i < s.length; i++) {
    const c = s[i];
    if (dentro) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') dentro = false; continue; }
    if (c === '"') dentro = true;
    else if (c === '{') nivel++;
    else if (c === '}' && --nivel === 0) { try { return JSON.parse(s.slice(ini, i + 1)); } catch { return null; } }
  }
  return null;
}
export { extrairJson };

function conversaParaPrompt(historico: Msg[], n = MENSAGENS_LIDAS): string {
  return historico.slice(-n).map(m => `${quem(m.role)}: ${String(m.body || '').slice(0, 1500)}`).join('\n') || '(nenhuma mensagem anterior)';
}

/** Reescreve uma vez, sem confirmação repetida e sem eco, mantendo o sentido e a pergunta. null se não conseguir. */
export async function reescreverNatural(mensagem: string, historico: Msg[], problemas: string[]): Promise<string | null> {
  const pedido = `Você ajusta uma mensagem de WhatsApp da Iara, secretária de um escritório de advocacia do agro, para soar como gente.
Pedido do Dr. Wesley: nenhum advogado fala "Certo", "Anotado", "Entendi" em toda mensagem nem repete de volta o que o cliente acabou de dizer.
Mostrar que anotou pode, mas só de vez em quando e de jeito variado.

ÚLTIMAS MENSAGENS:
${conversaParaPrompt(historico, 12)}

MENSAGEM QUE A IARA QUER MANDAR:
"${mensagem}"

PROBLEMAS: ${problemas.join('; ')}

Reescreva tirando esses problemas. Mantenha a pergunta, o pedido e as informações (datas, valores, nomes) exatamente como estão;
não invente nada; continue curta (no máximo 2 frases e uma pergunta). Pode ir direto à pergunta, ou reagir em poucas palavras
ao que ele contou, sem repetir o dado dele.
Responda SOMENTE um JSON: {"mensagem": "texto reescrito"}`;
  try {
    const r = await criarMensagem('resposta', { tarefa: 'ritmo_natural', max_tokens: 400, messages: [{ role: 'user', content: pedido }] });
    const b = r.content[0];
    const j = extrairJson(b && b.type === 'text' ? b.text : '');
    const t = j && typeof j.mensagem === 'string' ? j.mensagem.trim() : '';
    return t || null;
  } catch (err) { console.error('[contexto] reescrita natural:', (err as Error).message); return null; }
}

// ─── 4. Conferência de saída de textos que não foram escritos lendo a conversa ───────────────────────────────
export type Conferencia = { acao: 'enviar' | 'adaptar' | 'nao_enviar'; texto: string; motivo: string };

/**
 * Lê as últimas mensagens e decide sobre um texto pronto (frase fixa, aviso automático):
 * enviar como está, adaptar à conversa, ou não enviar. modo 'decidir' = só enviar ou não (avisos de prazo/audiência,
 * em que o texto não pode mudar). Sem conversa para ler, ou se a IA falhar, o texto vai como está: é o único caso em que
 * a frase pronta vale (regra de 15/12: "só quando for totalmente impossível entender o contexto").
 */
export async function conferirSaida(phone: string, texto: string, o: { rotulo?: string; modo?: 'adaptar' | 'decidir'; proativo?: boolean } = {}): Promise<Conferencia> {
  let historico: Msg[] = [];
  try { historico = (getHistory(phone, 60) as any[]).map(m => ({ role: m.role, body: m.body })); } catch { /* sem histórico */ }
  if (!historico.some(m => m.role === 'client' && String(m.body || '').trim() && !/^\[(mensagem n[aã]o p[oô]de ser lida|ilegível)/i.test(String(m.body)))) {
    return { acao: 'enviar', texto, motivo: 'sem conversa para ler' };
  }
  const modo = o.modo || 'adaptar';
  const pedido = `Você confere uma mensagem PRONTA (texto automático, escrito antes, sem ler esta conversa) que o sistema da Iara,
secretária do escritório do Dr. Wesley (advocacia do agro), quer mandar agora a um contato de WhatsApp.
Regra absoluta do Dr. Wesley: nenhuma mensagem sai sem observar o contexto. Mensagem pronta só vale quando combina com a conversa.
${memoriaEmCache(phone) ? '\n' + BLOCO_MEMORIA(memoriaEmCache(phone)) + '\n' : ''}
CONVERSA (as últimas ${MENSAGENS_LIDAS} mensagens, a mais recente por último; "Dr. Wesley" é o próprio advogado falando):
${conversaParaPrompt(historico)}

${blocoQuemConduz(historico)}

MENSAGEM PRONTA (${o.rotulo || 'automática'}${o.proativo ? ', envio por iniciativa do escritório' : ''}):
"${texto}"

Decida:
- "enviar": a mensagem combina com o momento da conversa e responde ao que o contato disse (ou é um aviso que ainda não foi dado).
- ${modo === 'adaptar' ? '"adaptar": a intenção da mensagem cabe, mas o texto pronto não responde ao que o contato disse, ou fala de algo que não aconteceu (ex.: "vou olhar o que você mandou" sem ele ter mandado nada; "recebi seu áudio" sem áudio). Escreva a versão certa: mesma intenção, respondendo ao que ele disse, curta, de WhatsApp, sem "Certo"/"Anotado", sem repetir o que ele falou, sem inventar fato, valor, data, prazo ou promessa. Links, números, chaves, datas e dados do texto pronto ficam iguais.' : '(neste tipo de aviso o texto não pode ser mudado: só "enviar" ou "nao_enviar")'}
- "nao_enviar": a mensagem não faz sentido agora (repete o que o escritório já disse há pouco, responde algo que ninguém perguntou, atropela a conversa que o Dr. Wesley está conduzindo, ou o assunto já foi resolvido).
Responda SOMENTE um JSON: {"acao": "enviar" | ${modo === 'adaptar' ? '"adaptar" | ' : ''}"nao_enviar", "texto": "a versão adaptada, só quando acao = adaptar", "motivo": "uma frase curta"}`;
  try {
    const r = await criarMensagem('resposta', { tarefa: 'conferencia_saida', max_tokens: 500, messages: [{ role: 'user', content: pedido }] });
    const b = r.content[0];
    const j = extrairJson(b && b.type === 'text' ? b.text : '');
    const acao = String(j?.acao || '');
    const motivo = String(j?.motivo || '').slice(0, 200);
    if (acao === 'nao_enviar') return { acao: 'nao_enviar', texto, motivo: motivo || 'não combina com a conversa' };
    if (acao === 'adaptar' && modo === 'adaptar' && typeof j?.texto === 'string' && j.texto.trim()) return { acao: 'adaptar', texto: j.texto.trim(), motivo };
    return { acao: 'enviar', texto, motivo: motivo || 'combina com a conversa' };
  } catch (err) {
    console.error('[contexto] conferência de saída indisponível:', (err as Error).message);
    return { acao: 'enviar', texto, motivo: 'conferência indisponível: texto pronto mantido' };
  }
}

/** Há conteúdo do contato que dá para entender (não só a frase do anúncio, cumprimento ou mensagem ilegível)? */
/**
 * O contato fez uma pergunta ou pediu algo na última fala? (caso Leandro, 16/12: "queria ver como mando os papéis" e a
 * Iara respondeu só com a pergunta pronta do roteiro). Então a resposta começa pelo que ele perguntou.
 */
export function clientePerguntou(texto: string): boolean {
  const t = String(texto || '');
  return /\?/.test(t) || /\b(como (eu )?(fa[cç]o|mando|envio|fica|que|vai|funciona)|queria (ver|saber|entender|perguntar)|quero (saber|entender)|gostaria de saber|pode(ria)? me (dizer|explicar|falar)|me (explica|diz|fala)|o que (eu )?(fa[cç]o|preciso|tenho que)|tem como|d[aá] pra|quanto (custa|fica|cobra)|quando (vai|sai|fica)|onde (eu )?(mando|levo|entrego))\b/i.test(t);
}

export function contatoContouAlgo(textos: string[]): boolean {
  const t = textos.map(x => String(x || '')).join(' ')
    .replace(/ol[aá]!?\s*vi o an[uú]ncio[^.]*\.?/gi, ' ')
    .replace(/\b(bom dia|boa tarde|boa noite|ol[aá]|oi|tudo bem|tudo bom|doutor|dr\.?)\b[,!?.]*/gi, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  return t.split(' ').filter(w => w.length >= 3).length >= 6;
}
