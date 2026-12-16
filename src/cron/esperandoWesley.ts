// Ninguém fica sem resposta (decisões do Dr. Wesley de 16/12: "quando o cliente fica muito tempo sem resposta esperando
// eu, é importante que ela responda mesmo assim" e "essa regra tem que valer para todos"). Em qualquer conversa
// individual em que a mensagem do contato fica 1 hora sem resposta (nem dele nem da Iara), a Iara responde mesmo
// assim, seja qual for o motivo do silêncio: o contato está falando com ele ("Wesley atendendo", "falando direto com o
// Dr. Wesley"), a leitura do caso segurou o texto dela, o rascunho ficou na fila ou o envio falhou. Ela lê a conversa e a
// memória do contato. Se ele conduz a conversa, se apresenta como secretária e diz que ele está em atendimento e já viu;
// nos outros casos, continua a conversa pelo caso. Responde o que for simples; análise e decisão ficam com ele.
// Uma resposta por espera; só entre 8h e 20h (mensagem da noite é respondida a partir das 8h). "Ok", "obrigado" e
// despedida não recebem nada. Os interruptores continuam valendo (Pausada, Só treino, Vendas desligada para lead,
// Demais contatos desligado para os outros), assim como pausa no contato, lista de bloqueio e descadastro.
import { criarMensagem } from '../ia';
import { getDb, getHistory, getSession, isBlacklisted, saveMessage, getSetting, setSetting } from '../memory/db';
import { sendMessage, sistemaPausado, modoCalibragem } from '../responder/send';
import { formatarHistorico } from '../responder/historico';
import { extrairJson, registrarEscritoPeloContexto, blocoQuemConduz } from '../responder/contexto';
import { buildSystemPrompt, aplicarGlossario } from '../persona';
import { fichaDoCRM } from '../integrations/crm';
import { memoriaDoContato, BLOCO_MEMORIA } from '../memory/memoriaContato';

export const MINUTOS_ESPERA = parseInt(process.env.MINUTOS_ESPERA_WESLEY || '') || 60;

/** Conversas individuais em que a última mensagem é do contato, sem resposta há mais de `minutos` (e menos de 24 h). */
export function conversasEsperandoWesley(agoraSeg = Math.floor(Date.now() / 1000), minutos = MINUTOS_ESPERA): Array<{ phone: string; ultimo: number; body: string; ultimo_wesley: number | null }> {
  const ate = agoraSeg - minutos * 60, desde = agoraSeg - 24 * 3600, semana = agoraSeg - 7 * 86400;
  return getDb().prepare(`
    WITH u AS (
      SELECT phone,
        MAX(CASE WHEN role = 'client' THEN created_at END) AS ultimo_cliente,
        MAX(CASE WHEN role IN ('iara','wesley') THEN created_at END) AS ultima_resposta,
        MAX(CASE WHEN role = 'wesley' THEN created_at END) AS ultimo_wesley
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
export function conversaDoWesley(historico: Array<{ role: string }>): boolean {
  const ultimo = [...historico].reverse().find(m => m.role === 'wesley' || m.role === 'iara');
  return ultimo?.role === 'wesley';
}

function horaSP(): number {
  return parseInt(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hour12: false }), 10) % 24;
}

/** O Dr. Wesley conduz a conversa: foi ele quem respondeu por último, ou escreveu nas 3 h antes da mensagem que espera. */
export function wesleyConduz(historico: Array<{ role: string }>, ultimoWesley: number | null, ultimoCliente: number): boolean {
  return conversaDoWesley(historico) || (!!ultimoWesley && ultimoWesley > ultimoCliente - 3 * 3600);
}

const SITUACAO_WESLEY = `SITUAÇÃO (decisão do Dr. Wesley de 16/12): este contato está conversando com o Dr. Wesley, e a última mensagem dele está há mais de 1 hora sem resposta. O Dr. Wesley pediu que, quando o cliente fica muito tempo esperando, você responda mesmo assim.
Escreva UMA mensagem curta de WhatsApp (no máximo 3 frases), lendo o caso:
- Se ainda não se apresentou nesta conversa, apresente-se: "Aqui é a Iara, secretária do Dr. Wesley".
- Diga, com naturalidade e sem frase pronta, que o Dr. Wesley está em atendimento e já viu a mensagem, e que ele responde assim que puder.`;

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

/** O que a Iara lê antes de escrever (Dr. Wesley, 16/12): a ficha do CRM e a memória do caso; sem ficha, os resumos diários. */
export function blocoDoContato(fichaTexto: string | null, memoria: string | null, resumos: string): string {
  const partes = [BLOCO_MEMORIA(memoria)];
  if (fichaTexto) partes.push(`FICHA DO CRM (etapa, notas e ligações do escritório, documentos):\n${fichaTexto}`);
  if (resumos && (!fichaTexto || !memoria)) partes.push(`RESUMOS DIÁRIOS DAS CONVERSAS COM ESTE CONTATO (os mesmos da pasta do Drive; use para entender o caso):\n${resumos}`);
  return partes.filter(Boolean).join('\n\n');
}

async function redigir(phone: string, historico: Array<{ role: string; body: string }>, contexto: string, nome: string | null, comWesley = true): Promise<string | null> {
  const pedido = `${contexto}

CONVERSA (a mais recente por último; "Dr. Wesley" é o próprio advogado falando; "[Áudio ...]" é a transcrição do áudio):
${formatarHistorico(historico, 40)}

${blocoQuemConduz(historico)}

${comWesley ? SITUACAO_WESLEY : SITUACAO_GERAL}
- Se o que ele perguntou é simples (como mandar documento, se chegou o que ele mandou, horário, endereço), responda. Análise do caso, chances, valores, prazos de processo e decisões são do Dr. Wesley: não responda isso, nem prometa resultado.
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
  for (const c of lista) {
    try {
      const marca = 'espera_wesley:' + String(c.phone).replace(/\D/g, '');
      if (getSetting(marca) === String(c.ultimo)) continue; // já tratada esta espera
      setSetting(marca, String(c.ultimo));
      if (isBlacklisted(c.phone) || descadastrado(c.phone) || (getSession(c.phone) as any)?.status === 'pausado') continue;
      const historico = (getHistory(c.phone, 40) as any[]).map(m => ({ role: m.role, body: m.body }));
      const comWesley = wesleyConduz(historico, c.ultimo_wesley, c.ultimo);
      const ficha = await fichaDoCRM(c.phone).catch(() => null);
      // Interruptores: lead com Vendas ligada, ou Secretária (Demais contatos) ligada; Treino = sugestão na fila
      const ehLead = vendas.ehDaFuncaoVendas(ficha);
      const pos = ehLead ? vendas.posicaoParaLead(c.phone, (ficha?.produto as any) || null) : null;
      if (ehLead ? pos === 'desligada' : !vendas.secretariaLigada()) continue;
      if (soEncerramento(c.body) || !(await precisaDeAviso(c.phone, c.body))) { console.log(`[espera-wesley] ${c.phone}: a última mensagem não espera resposta — nada sai`); continue; }
      const memoria = await memoriaDoContato(c.phone, ficha).catch(() => null);
      const contexto = blocoDoContato(ficha ? vendas.resumoFicha(ficha) : null, memoria, resumosDiarios(c.phone));
      const nome = (getSession(c.phone) as any)?.name || ficha?.nome || null;
      let texto = await redigir(c.phone, historico, contexto, nome ? String(nome).split(/\s+/)[0] : null, comWesley);
      if (!texto) continue;
      texto = (await import('../recepcao')).comAberturaDoDia(c.phone, texto, nome, { lead: ehLead });
      if (pos === 'treino') {
        const { savePendingApproval } = await import('../memory/db');
        savePendingApproval(c.phone, texto, JSON.stringify({ funcao: ehLead ? 'vendas' : 'secretaria', regra: comWesley ? 'cliente esperando o Dr. Wesley há mais de 1 h (16/12)' : 'contato sem resposta há mais de 1 h (16/12)' }));
        console.log(`[espera-wesley] ${c.phone}: Vendas em Treino — sugestão para aprovação`);
        continue;
      }
      // Ele pode ter respondido enquanto a Iara redigia
      const r0 = getDb().prepare("SELECT 1 FROM messages WHERE phone = ? AND role IN ('iara','wesley') AND created_at >= ? LIMIT 1").get(c.phone, c.ultimo);
      if (r0) continue;
      registrarEscritoPeloContexto(c.phone, texto);
      const r = await sendMessage(c.phone, texto, { rotulo: comWesley ? 'resposta após espera pelo Dr. Wesley' : 'resposta após 1 h sem resposta' });
      if (r.status === 'enviado' || r.status === 'na_fila') { saveMessage(c.phone, 'iara', r.texto || texto); respondidos++; console.log(`[espera-wesley] ${c.phone}: respondido depois de ${Math.round((Date.now() / 1000 - c.ultimo) / 60)} min sem resposta (${comWesley ? 'conversa do Dr. Wesley' : 'conversa da Iara'})`); }
      else console.log(`[espera-wesley] ${c.phone}: não saiu (${r.status})`);
    } catch (e) { console.error('[espera-wesley]', c.phone, (e as Error).message); }
  }
  return { respondidos, vistos: lista.length };
}
