// Ninguém fica sem resposta (decisões do Dr. Wesley de 16/12: "quando o cliente fica muito tempo sem resposta esperando
// eu, é importante que ela responda mesmo assim" e "essa regra tem que valer para todos"). Em qualquer conversa
// individual em que a mensagem do contato fica 1 hora sem resposta (nem dele nem da Iara), a Iara responde mesmo
// assim, seja qual for o motivo do silêncio: o contato está falando com ele ("Wesley atendendo", "falando direto com o
// Dr. Wesley"), a leitura do caso segurou o texto dela, o rascunho ficou na fila ou o envio falhou. Ela lê a conversa e a
// memória do contato. Se ele conduz a conversa, se apresenta como secretária e diz que ele está em atendimento e já viu;
// nos outros casos, continua a conversa pelo caso. Responde o que for simples; análise e decisão ficam com ele.
// Uma resposta por espera; só entre 8h e 20h (mensagem da noite é respondida a partir das 8h). "Ok", "obrigado" e
// despedida não recebem nada.
// Decisões do Dr. Wesley de 17/12 (auditoria): só mensagens das últimas 12 h sem resposta; lead novo fica de fora
// (é atendido pelo fluxo de Vendas); contato novo sem caso que não é lead pode receber; nada sai enquanto a Iara já
// responde o contato (janela aberta ou redação em curso); a espera só é dada por tratada depois que a mensagem sai ou
// quando não espera resposta (falha da IA ou chave desligada tenta de novo na rodada seguinte, até 3 falhas); envio
// em massa do Dr. Wesley não conta como ele conduzindo; áudio sem transcrição não é respondido às cegas; o aviso de
// recesso/ausência em vigor entra no texto (menos para lead, que não recebe ausência: PR 35). Os interruptores continuam valendo (Pausada, Só treino, Vendas desligada para lead,
// Demais contatos desligado para os outros), assim como pausa no contato, lista de bloqueio e descadastro.
import { criarMensagem } from '../ia';
import { getDb, getHistory, getSession, isBlacklisted, saveMessage, getSetting, setSetting } from '../memory/db';
import { sendMessage, sistemaPausado, modoCalibragem } from '../responder/send';
import { formatarHistorico } from '../responder/historico';
import { extrairJson, registrarEscritoPeloContexto, blocoQuemConduz } from '../responder/contexto';
import { buildSystemPrompt, aplicarGlossario } from '../persona';
import { fichaDoCRM } from '../integrations/crm';
import { memoriaDoContato, BLOCO_MEMORIA } from '../memory/memoriaContato';
import { contatoNovo, motivoSemAusencia } from '../flow/ausenciaLead';

export const MINUTOS_ESPERA = parseInt(process.env.MINUTOS_ESPERA_WESLEY || '') || 60;
export const HORAS_ALCANCE = parseInt(process.env.HORAS_ALCANCE_ESPERA || '') || 12; // 17/12: só as últimas 12 h
const MAX_FALHAS = 3;

/** Desde quando a mensagem ainda entra (17/12: últimas 12 h). De manhã, antes das 9h, entram também as que chegaram
 *  depois das 19h da véspera: a rotina para às 20h e a mensagem das 19h ainda não tinha 1 h; às 8h ela já passa de 12 h
 *  e ficaria sem resposta nenhuma. */
export function inicioDoAlcance(agoraSeg: number): number {
  const desde = agoraSeg - HORAS_ALCANCE * 3600;
  const sp = new Date(new Date(agoraSeg * 1000).toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  if (sp.getHours() >= 9) return desde;
  const minutosDesde19hOntem = (sp.getHours() + 24 - 19) * 60 + sp.getMinutes();
  return Math.min(desde, agoraSeg - minutosDesde19hOntem * 60 - sp.getSeconds());
}

/** Conversas individuais em que a última mensagem é do contato, sem resposta há mais de `minutos` (e menos de 12 h). */
export function conversasEsperandoWesley(agoraSeg = Math.floor(Date.now() / 1000), minutos = MINUTOS_ESPERA): Array<{ phone: string; ultimo: number; body: string; ultimo_wesley: number | null }> {
  const ate = agoraSeg - minutos * 60, desde = inicioDoAlcance(agoraSeg), semana = agoraSeg - 7 * 86400;
  return getDb().prepare(`
    WITH u AS (
      SELECT phone,
        MAX(CASE WHEN role = 'client' THEN created_at END) AS ultimo_cliente,
        MAX(CASE WHEN role IN ('iara','wesley') THEN created_at END) AS ultima_resposta,
        MAX(CASE WHEN role = 'wesley' AND body NOT LIKE '[Envio em massa%' THEN created_at END) AS ultimo_wesley
      FROM messages WHERE created_at > ? GROUP BY phone
    )
    SELECT u.phone, u.ultimo_cliente AS ultimo, u.ultimo_wesley,
      (SELECT body FROM messages m WHERE m.phone = u.phone AND m.role = 'client' ORDER BY created_at DESC, rowid DESC LIMIT 1) AS body
    FROM u
    WHERE u.ultimo_cliente IS NOT NULL AND u.ultimo_cliente <= ? AND u.ultimo_cliente > ?
      AND (u.ultima_resposta IS NULL OR u.ultima_resposta < u.ultimo_cliente)
      AND u.phone NOT LIKE '%@g.us'
  `).all(semana, ate, desde) as any[];
}

/** A conversa é do Dr. Wesley: foi ele, e não a Iara, quem respondeu por último antes da mensagem que espera. */
export function conversaDoWesley(historico: Array<{ role: string; body?: string }>): boolean {
  // Envio em massa (17/12) não conta como ele conduzindo
  const ultimo = [...historico].reverse().find(m => (m.role === 'wesley' && !String(m.body || '').startsWith('[Envio em massa')) || m.role === 'iara');
  return ultimo?.role === 'wesley';
}

function horaSP(): number {
  return parseInt(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hour12: false }), 10) % 24;
}

/** O Dr. Wesley conduz a conversa: foi ele quem respondeu por último, ou escreveu nas 3 h antes da mensagem que espera. */
export function wesleyConduz(historico: Array<{ role: string; body?: string }>, ultimoWesley: number | null, ultimoCliente: number): boolean {
  return conversaDoWesley(historico) || (!!ultimoWesley && ultimoWesley > ultimoCliente - 3 * 3600);
}

const SITUACAO_WESLEY = `SITUAÇÃO (decisão do Dr. Wesley de 16/12): este contato está conversando com o Dr. Wesley, e a última mensagem dele está há mais de 1 hora sem resposta. O Dr. Wesley pediu que, quando o cliente fica muito tempo esperando, você responda mesmo assim.
Escreva UMA mensagem curta de WhatsApp (no máximo 3 frases), lendo o caso:
- Se ainda não se apresentou nesta conversa, apresente-se: "Aqui é a Iara, secretária do Dr. Wesley".
- Diga, com naturalidade e sem frase pronta, que o Dr. Wesley está em atendimento e já viu a mensagem, e que ele responde assim que puder.`;

// 31/12: a mensagem genérica ("está em atendimento, já viu e responde") ignorava o que o Dr. Wesley tinha perguntado e o
// que o lead contou. Com lead, a Iara continua a conversa dele.
export const SITUACAO_LEAD_DO_WESLEY = `SITUAÇÃO (regra do Dr. Wesley de 31/12): este contato é LEAD. O próprio Dr. Wesley puxou a conversa, o lead respondeu, e está há mais de 1 hora sem retorno. O atendimento de lead nunca para: continue a conversa de onde o Dr. Wesley deixou.
Antes de escrever, leia o que o Dr. Wesley disse ou perguntou (inclusive nos áudios) e o que o lead respondeu a isso.
Escreva UMA mensagem curta de WhatsApp (no máximo 3 frases):
- Comece pelo que o lead contou, citando o assunto concreto dele (o seguro negado, a dívida, a lavoura), e faça UMA pergunta: a próxima que falta para entender o caso (o que plantou, qual safra ou ano, qual banco ou seguradora, se tem a carta de negativa ou o laudo).
- Não diga que o Dr. Wesley está em atendimento, ocupado, ausente ou que "já viu a mensagem". Não mande resposta genérica.
- Se ainda não se apresentou nesta conversa, apresente-se em poucas palavras: "Aqui é a Iara, secretária do Dr. Wesley".`;

const SITUACAO_GERAL = `SITUAÇÃO (decisão do Dr. Wesley de 16/12: ninguém fica sem atendimento): a última mensagem deste contato está há mais de 1 hora sem resposta do escritório. Responda agora, pelo caso.
Escreva UMA mensagem curta de WhatsApp (no máximo 3 frases), lendo o caso:
- Continue a conversa de onde ela parou, respondendo ao que o contato disse por último. Se for um lead em entrevista, faça a próxima pergunta que ainda falta (uma só).
- Se ainda não se apresentou nesta conversa e for citar o Dr. Wesley, apresente-se: "Aqui é a Iara, secretária do Dr. Wesley".
- O que depende da análise do Dr. Wesley: diga que ele vai olhar e retorna, sem prometer prazo nem resultado.`;

/** Resumos diários da conversa (os mesmos da pasta do Drive, guardados no banco às 6h), os mais recentes primeiro. */
export function resumosDiarios(phone: string, limite = 7): string {
  const linhas = getDb().prepare('SELECT data_str, resumo FROM resumos_diarios WHERE phone = ? ORDER BY data_str DESC LIMIT ?').all(phone, limite) as Array<{ data_str: string; resumo: string }>;
  return linhas.map(r => `- ${r.data_str.split('-').reverse().join('/')}: ${String(r.resumo).slice(0, 800)}`).join('\n');
}

/** As mensagens do contato que esperam resposta são só áudio que não foi transcrito (17/12: não responder às cegas). */
export function soAudioSemTexto(historico: Array<{ role: string; body: string }>): boolean {
  const esperando: string[] = [];
  for (let i = historico.length - 1; i >= 0 && historico[i].role === 'client'; i--) esperando.push(historico[i].body || '');
  return esperando.length > 0 && esperando.some(b => /não foi possível transcrever/i.test(b))
    && esperando.every(b => /não foi possível transcrever|^\s*$|^\[(imagem|foto|figurinha|sticker)/i.test(b));
}

export const BLOCO_AUDIO_SEM_TEXTO = `ÁUDIO QUE NÃO ABRIU (decisão do Dr. Wesley de 17/12): o que o contato mandou por último é áudio que não conseguimos ouvir aqui. NÃO adivinhe o que ele disse. Diga, com naturalidade, que o áudio não abriu aqui e peça, com jeito, se ele pode escrever em poucas palavras o que precisa (ou mandar o áudio de novo mais tarde).`;

/** Aviso de recesso/ausência ligado no painel (17/12): entra no texto de quem não é lead. */
export function blocoRecesso(ausenciaMsg: string | null | undefined, ehLead: boolean): string {
  const a = String(ausenciaMsg || '').trim();
  if (!a) return '';
  if (ehLead) return 'Este contato é ou pode ser lead: NÃO fale de recesso, férias, ausência nem data de volta, mesmo que apareça na conversa.';
  return `AVISO DO ESCRITÓRIO EM VIGOR (ligado pelo Dr. Wesley no painel, vale para esta resposta): "${a.slice(0, 800)}"\nSe o contato espera retorno, prazo ou atendimento, diga isso com naturalidade, com as datas do aviso, sem copiar o aviso inteiro.`;
}

/** Contato que é lead novo (17/12): fica com o fluxo de Vendas, a rotina de 1 h não responde. */
export function leadNovo(ehLead: boolean, phone: string): boolean {
  if (!ehLead) return false;
  try { return contatoNovo(phone); } catch { return false; }
}

const chaveDoDia = (phone: string) => 'espera_wesley_dia:' + String(phone).replace(/\D/g, '');
export function diaSP(agora = new Date()): string { return agora.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }); }

/** As mensagens do cliente desde a última fala do escritório (a mais antiga primeiro). */
export function mensagensQueEsperam(historico: Array<{ role: string; body: string }>): string[] {
  const out: string[] = [];
  for (let i = historico.length - 1; i >= 0 && historico[i].role === 'client'; i--) out.unshift(String(historico[i].body || ''));
  return out;
}

/** Conversa do Dr. Wesley (regra de 17/12): o cliente pede algo ou está aguardando algo dele? A IA lê a conversa,
 *  porque "o contexto (o banco de mensagens) vale mais que a regra". Na dúvida ou falha, não manda. */
export async function clienteAguardaWesley(historico: Array<{ role: string; body: string }>, lead = false): Promise<boolean> {
  const esperando = mensagensQueEsperam(historico);
  if (!esperando.length) return false;
  const pedido = `Conversa de WhatsApp de um escritório de advocacia. O próprio advogado, Dr. Wesley, está conduzindo a conversa com este contato.

CONVERSA (as últimas mensagens, a mais recente por último; "Dr. Wesley" é o advogado; "[Áudio ...]" é transcrição):
${formatarHistorico(historico, 20)}

As últimas mensagens do contato, ainda sem resposta:
${esperando.map(m => '- ' + m.slice(0, 500)).join('\n')}

Decida, lendo o contexto, se o contato está PEDINDO algo ou AGUARDANDO algo do Dr. Wesley: uma pergunta, um pedido (ligação, reunião, documento, retorno, andamento), urgência, ou a resposta a uma pergunta que o próprio Dr. Wesley fez e que precisa de sequência dele.
NÃO está aguardando: comentário, desabafo, relato sem pergunta, concordância ("ok", "top", "fechou", "isso mesmo"), agradecimento, despedida, satisfação, "estou trabalhando agora, depois falo", ou quando a próxima ação é do próprio contato.
${lead ? 'ESTE CONTATO É LEAD: se ele contou um problema (seguro ou Proagro negado, prejuízo na lavoura, dívida, financiamento, juros, leilão) ou respondeu ao que o Dr. Wesley perguntou sobre o caso, ele ESTÁ aguardando a sequência do atendimento, mesmo sem fazer pergunta. Se disse que foi engano ou que não tem interesse, NÃO está.\n' : ''}Responda SOMENTE JSON: {"aguardando": true ou false, "motivo": "frase curta"}`;
  try {
    const r = await criarMensagem('rapido', { tarefa: 'espera_wesley_aguarda', max_tokens: 120, messages: [{ role: 'user', content: pedido }] });
    const b = r.content[0];
    const j = extrairJson(b && b.type === 'text' ? b.text : '');
    return j?.aguardando === true;
  } catch (e) { console.error('[espera-wesley] leitura de "aguarda algo":', (e as Error).message); return false; }
}

/** O que a Iara lê antes de escrever (Dr. Wesley, 16/12): a ficha do CRM e a memória do caso; sem ficha, os resumos diários. */
export function blocoDoContato(fichaTexto: string | null, memoria: string | null, resumos: string): string {
  const partes = [BLOCO_MEMORIA(memoria)];
  if (fichaTexto) partes.push(`FICHA DO CRM (etapa, notas e ligações do escritório, documentos):\n${fichaTexto}`);
  if (resumos && (!fichaTexto || !memoria)) partes.push(`RESUMOS DIÁRIOS DAS CONVERSAS COM ESTE CONTATO (os mesmos da pasta do Drive; use para entender o caso):\n${resumos}`);
  return partes.filter(Boolean).join('\n\n');
}

async function redigir(phone: string, historico: Array<{ role: string; body: string }>, contexto: string, nome: string | null, comWesley = true, extra = '', lead = false): Promise<string | null> {
  const pedido = `${contexto}

CONVERSA (a mais recente por último; "Dr. Wesley" é o próprio advogado falando; "[Áudio ...]" é a transcrição do áudio):
${formatarHistorico(historico, 40)}

${blocoQuemConduz(historico)}

${comWesley ? (lead ? SITUACAO_LEAD_DO_WESLEY : SITUACAO_WESLEY) : SITUACAO_GERAL}
${extra ? extra + '\n' : ''}- Se o que ele perguntou é simples (como mandar documento, se chegou o que ele mandou, horário, endereço), responda. Análise do caso, chances, valores, prazos de processo e decisões são do Dr. Wesley: não responda isso, nem prometa resultado.
- Não repita o que já foi dito, não pergunte o que a memória ou a conversa já respondem, nada de "Certo"/"Anotado".
- Chame pelo primeiro nome${nome ? ` (${nome})` : ''} quando souber.
Responda SOMENTE JSON: {"mensagem": "texto"}`;
  const r = await criarMensagem('resposta', { tarefa: 'resposta_espera_wesley', max_tokens: 400, system: buildSystemPrompt('N'), cacheSystem: true, messages: [{ role: 'user', content: pedido }] });
  const b = r.content[0];
  const j = extrairJson(b && b.type === 'text' ? b.text : '');
  const t = j && typeof j.mensagem === 'string' ? j.mensagem.trim() : '';
  return t ? aplicarGlossario(t, { lead: true }) : null;
}

export async function rodarEsperandoWesley(): Promise<{ respondidos: number; vistos: number }> {
  if (sistemaPausado() || modoCalibragem()) return { respondidos: 0, vistos: 0 };
  const h = horaSP();
  if (h < 8 || h >= 20) return { respondidos: 0, vistos: 0 };
  const lista = conversasEsperandoWesley();
  let respondidos = 0;
  const vendas = await import('../vendas/vendas');
  const { descadastrado } = await import('../vendas/disparo');
  const { precisaDeAviso, soEncerramento } = await import('./naorespondidos');
  const { iaraRespondendo } = await import('../flow/orchestrator');
  for (const c of lista) {
    const marca = 'espera_wesley:' + String(c.phone).replace(/\D/g, '');
    const tratada = () => setSetting(marca, String(c.ultimo));
    // Falha (IA, envio): tenta de novo na próxima rodada, até MAX_FALHAS vezes para a mesma espera
    const falhou = (porque: string) => {
      const chaveF = 'espera_wesley_falhas:' + String(c.phone).replace(/\D/g, '');
      const [u, n] = String(getSetting(chaveF) || '').split(':');
      const falhas = (u === String(c.ultimo) ? Number(n) || 0 : 0) + 1;
      setSetting(chaveF, `${c.ultimo}:${falhas}`);
      if (falhas >= MAX_FALHAS) { tratada(); console.log(`[espera-wesley] ${c.phone}: ${porque} — ${falhas} tentativas, desisto desta espera`); }
      else console.log(`[espera-wesley] ${c.phone}: ${porque} — tento de novo na próxima rodada (${falhas}/${MAX_FALHAS})`);
    };
    try {
      if (getSetting(marca) === String(c.ultimo)) continue; // já tratada esta espera
      if (isBlacklisted(c.phone) || descadastrado(c.phone) || (getSession(c.phone) as any)?.status === 'pausado') continue;
      // Item 3 (17/12): a Iara já está respondendo este contato (janela aberta ou redação em curso): não entra por cima
      if (iaraRespondendo(c.phone)) continue;
      const historico = (getHistory(c.phone, 40) as any[]).map(m => ({ role: m.role, body: m.body }));
      const comWesley = wesleyConduz(historico, c.ultimo_wesley, c.ultimo);
      const ficha = await fichaDoCRM(c.phone).catch(() => null);
      // Interruptores: lead com Vendas ligada, ou Secretária (Demais contatos) ligada; Treino = sugestão na fila
      const ehLead = vendas.ehDaFuncaoVendas(ficha);
      const pos = ehLead ? vendas.posicaoParaLead(c.phone, (ficha?.produto as any) || null) : null;
      if (ehLead ? pos === 'desligada' : !vendas.secretariaLigada()) continue; // chave desligada: confere de novo depois
      // Item 2 (17/12): lead novo é do fluxo de Vendas
      // (31/12: menos quando o Dr. Wesley conduz. Aí Vendas não responde, e o lead ficava sem ninguém: caso 55 8109-9691)
      if (!comWesley && leadNovo(ehLead, c.phone)) { tratada(); console.log(`[espera-wesley] ${c.phone}: lead novo — fica com o atendimento de Vendas`); continue; }
      // A Secretária já leu esta mensagem e decidiu que não pede resposta (17/12): a rotina não julga de novo
      if (Number(getSetting('nao_pede_resposta:' + String(c.phone).replace(/\D/g, '')) || 0) >= c.ultimo) { tratada(); console.log(`[espera-wesley] ${c.phone}: a Iara já leu e viu que não pede resposta — nada sai`); continue; }
      const semTexto = soAudioSemTexto(historico);
      const eLead = ehLead || (!!ficha && motivoSemAusencia(c.phone, ficha) !== null);
      // Conversa que o Dr. Wesley conduz (regra de 17/12): no máximo 1 mensagem por dia, e só quando o cliente pede algo
      // ou está esperando algo dele; comentário, desabafo, "ok" e despedida não recebem nada
      if (comWesley && getSetting(chaveDoDia(c.phone)) === diaSP()) { tratada(); console.log(`[espera-wesley] ${c.phone}: conversa do Dr. Wesley já recebeu a mensagem de espera hoje — nada sai`); continue; }
      if (comWesley && !semTexto && (soEncerramento(c.body) || !(await clienteAguardaWesley(historico, eLead)))) { tratada(); console.log(`[espera-wesley] ${c.phone}: conversa do Dr. Wesley e o cliente não pede nem espera nada dele — nada sai`); continue; }
      if (!comWesley && !semTexto && (soEncerramento(c.body) || !(await precisaDeAviso(c.phone, c.body)))) { tratada(); console.log(`[espera-wesley] ${c.phone}: a última mensagem não espera resposta — nada sai`); continue; }
      const memoria = await memoriaDoContato(c.phone, ficha).catch(() => null);
      const contexto = blocoDoContato(ficha ? vendas.resumoFicha(ficha) : null, memoria, resumosDiarios(c.phone));
      const nome = (getSession(c.phone) as any)?.name || ficha?.nome || null;
      // 31/12 (45 99998-4068): "é lead" aqui era só a ficha em Vendas, e lead novo, com etiqueta do funil ou que recebeu
      // a abertura ouvia falar do recesso. Vale a mesma regra do aviso; sem ficha para conferir, também não fala.
      const ausente = (await import('../ausencia/ausencia')).ausenciaDoWesley();
      const semRecesso = eLead || !ficha;
      const extra = [semTexto ? BLOCO_AUDIO_SEM_TEXTO : '', blocoRecesso(ausente, semRecesso)].filter(Boolean).join('\n');
      let texto = await redigir(c.phone, historico, contexto, nome ? String(nome).split(/\s+/)[0] : null, comWesley, extra, eLead).catch(() => null);
      if (!texto) { falhou('a IA não devolveu texto'); continue; }
      texto = (await import('../recepcao')).comAberturaDoDia(c.phone, texto, nome, { lead: ehLead });
      if (pos === 'treino') {
        const { savePendingApproval } = await import('../memory/db');
        savePendingApproval(c.phone, texto, JSON.stringify({ funcao: ehLead ? 'vendas' : 'secretaria', regra: comWesley ? 'cliente esperando o Dr. Wesley há mais de 1 h (16/12)' : 'contato sem resposta há mais de 1 h (16/12)' }));
        tratada();
        console.log(`[espera-wesley] ${c.phone}: Vendas em Treino — sugestão para aprovação`);
        continue;
      }
      // Ele (ou a Iara) pode ter respondido enquanto a Iara redigia, ou a Iara começou a responder
      const r0 = getDb().prepare("SELECT 1 FROM messages WHERE phone = ? AND role IN ('iara','wesley') AND created_at >= ? LIMIT 1").get(c.phone, c.ultimo);
      if (r0) { tratada(); continue; }
      if (iaraRespondendo(c.phone)) continue;
      registrarEscritoPeloContexto(c.phone, texto);
      const r = await sendMessage(c.phone, texto, { rotulo: comWesley ? 'resposta após espera pelo Dr. Wesley' : 'resposta após 1 h sem resposta' });
      if (r.status === 'enviado' || r.status === 'na_fila') { tratada(); if (comWesley) setSetting(chaveDoDia(c.phone), diaSP()); saveMessage(c.phone, 'iara', r.texto || texto); respondidos++; console.log(`[espera-wesley] ${c.phone}: respondido depois de ${Math.round((Date.now() / 1000 - c.ultimo) / 60)} min sem resposta (${comWesley ? 'conversa do Dr. Wesley' : 'conversa da Iara'})${semTexto ? ' — áudio sem transcrição' : ''}`); }
      else falhou(`não saiu (${r.status})`);
    } catch (e) { falhou('erro: ' + (e as Error).message); }
  }
  return { respondidos, vistos: lista.length };
}
