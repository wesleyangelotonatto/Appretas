import { criarMensagem } from '../ia';
import { io as getIo } from '../server';
import { acumularNaJanela, devolverParaJanela, janelasVencidas, removerJanela, getSession, upsertSession, saveMessage, isBlacklisted, getContactInstruction, cancelFollowUpsOnReply, getSetting, setSetting, getHistory, jaEnviouTipo, registrarTipoEnviado, getAusenciaNotice, marcarAusenciaPendente, reivindicarAusencia, liberarAusencia, houveRespostaDeWesley, wesleyFoiOUltimoAResponder, wesleyFalouPorUltimo, temHistoricoAnterior, getDb } from '../memory/db';
import { classifyContact, ClassificationType } from '../classifier/groq';
import { lookupSheets } from '../lookup/sheets';
import { lookupTrello } from '../lookup/trello';
import { draftResponse, MARCA_INCOMPLETO } from '../responder/claude';
import { sendMessage, createNote, sistemaPausado, modoCalibragem, type OpcoesEnvio } from '../responder/send';
import { savePendingApproval, substituirRascunhosDeVendas } from '../memory/db';
import { consultarDjen } from '../integrations/djen';
import { buscarCardTrello, buscarCardPorNomes, criarCardLead } from '../integrations/trello';
import { saveDocument } from '../integrations/drive';
import {
  aplicarGlossario, SAUDACAO, MSG_INICIAL_COM_ASSUNTO, MSG_FORA_HORARIO, MSG_URGENCIA_AGUARDAR,
  MSG_PEDIR_ADVOGADO, MSG_RECUSA_SECRETARIA, MSG_AMIGO, JANELA_AUSENCIA, HORARIO_ATENDIMENTO,
  MSG_EMAIL, MSG_PIX,
  MSG_PEDIR_DADOS_PROCESSO, detectarGenero, detectarGeneroComIA, type Genero,
} from '../persona';
import { transcribeAudio } from '../classifier/groq';
import { ehPossivelLead } from '../vendas/possivelLead';
import { detectAppointment } from './appointmentDetector';
import { texto, MSG_ASSISTENTE_VIRTUAL_PADRAO } from '../textos/textos';
import { contemDaLista } from '../config/ajustes';
import { pedidoDeDescadastro, descadastrar, descadastrado } from '../vendas/disparo';
import { lerArquivo, textoDoAnexo } from './leitorDeArquivo';
import { posicaoVendas, posicaoParaLead, secretariaLigada, ehDaFuncaoVendas, redigirVendas, revisar, reescreverPorAvisos, perguntaQueFalta, atualizarPerfilENota, pulouEssenciais, pulouEstrelas, juntouPerguntaComEncerramento } from '../vendas/vendas';
import { fichaDoCRM, registrarNaFicha , enviarTranscricaoAoCRM } from '../integrations/crm';
import { memoriaDoContato, lembrarDepois } from '../memory/memoriaContato';
import { ehSoCumprimento, saudacaoInicialOuFinal } from './saudacao';

interface IncomingMessage {
  phone: string;
  body: string;
  mediaUrl?: string;
  messageType?: string;
  waName?: string;
  base64?: string;
  filename?: string;
  mimetype?: string;
  io: any;
}

// Padrões de encerramento — não gera resposta se o cliente claramente encerrou
const ENCERRAMENTOS_RE = [
  /^ok[\s!.]*$/i,
  /^certo[\s!.]*$/i,
  /^entendido[\s!.]*$/i,
  /^combinado[\s!.]*$/i,
  /^perfeito[\s!.]*$/i,
  /^tudo\s*bem[\s!.]*$/i,
  /^tudo\s*(certo|ok|ótimo)[\s!.]*$/i,
  /^tá\s*(bem|bom|ótimo|certo|ok)[\s!.]*$/i,
  /^pode\s*ser[\s!.]*$/i,
  /^(muito\s+)?obrigad[oa][\s!.,]*$/i,
  /^(muito\s+)?obrigad[oa],?\s*(dr\.?\s*wesley|iara|doutor)?[\s!.]*$/i,
  /^valeu[\s!.]*$/i,
  /^até\s*(mais|logo|breve|amanhã|depois)[\s!.]*$/i,
  /^(um\s+)?abraço[\s!.]*$/i,
  /^boa\s*(noite|tarde|semana)[\s!.]*$/i,
  /^bom\s*(dia|fim\s*de\s*semana)[\s!.]*$/i,
  /^flw[\s!.]*$/i,
  /^blz[\s!.]*$/i,
  /^beleza[\s!.]*$/i,
  /^show[\s!.]*$/i,
  /^ótimo[\s!.]*$/i,
  /^maravilha[\s!.]*$/i,
  /^excelente[\s!.]*$/i,
  /^(tá\s+)?bom[\s!.]*$/i,
  /^👍[\s!.]*$/,
  /^✅[\s!.]*$/,
];

const CASE_TITLE_KEYWORDS = /processo|requerimento|apresentação|espólio|execução|embargos|ação\b|mandado|recurso|apelação|inventário|cumprimento de sentença|habilitação/i;

// O pedido é só informação (pode ser respondido fora do horário)? Na dúvida, não.
async function pedidoInformativo(texto: string): Promise<boolean> {
  if (!texto || texto.length < 3) return false;
  try {
    const { criarMensagem } = await import('../ia');
    const r = await criarMensagem('rapido', { max_tokens: 10, messages: [{ role: 'user', content:
      `Mensagem de um cliente a um escritório de advocacia, fora do horário:\n"${texto.slice(0, 600)}"\n\n` +
      `Responda SIM se o pedido for SÓ informativo: andamento do processo, confirmar se um documento chegou, endereço/horário/PIX/e-mail do escritório, ou dúvida simples e frequente. ` +
      `Responda NAO se pedir o advogado, pergunta jurídica, proposta, honorários, reclamação, urgência, ou se não tiver certeza. Só SIM ou NAO.` }] });
    const b = r.content[0];
    return /^\s*SIM/i.test(b && b.type === 'text' ? b.text : '');
  } catch { return false; }
}

// Pausa geral + Vendas em treino + contato é lead → libera só o rascunho de Vendas
async function vendasTreinoComPausa(phone: string): Promise<boolean> {
  if (posicaoVendas() !== 'treino') return false;
  try { return ehDaFuncaoVendas(await fichaDoCRM(phone)); } catch { return false; }
}

// Termos do agro que a transcrição de áudio costuma ouvir errado
export function corrigirTranscricao(t: string): string {
  return String(t || '')
    .replace(/\bpro[\s-]?[áa]gua\b/gi, 'Proagro').replace(/\bpro[\s-]?agra\b/gi, 'Proagro').replace(/\bpro[\s-]?agr[oô]\b/gi, 'Proagro')
    .replace(/\bsicred\b/gi, 'Sicredi').replace(/\bsi[\s-]?coob\b/gi, 'Sicoob').replace(/\bcre[\s-]?sol\b/gi, 'Cresol')
    .replace(/\bc[ée]dula\s+rural\b/gi, 'cédula rural').replace(/\bba[\s-]?cen\b/gi, 'Bacen');
}

// Extrai o nome que a pessoa diz na mensagem. Devolve só nomes com cara de nome
// (1 a 3 palavras com inicial maiúscula), para não pegar "sou eu" ou "aqui é do banco"
export function nomeNaMensagem(texto: string): string | null {
  const m = String(texto || '').match(/(?:meu nome (?:é|e)|me chamo|aqui (?:é|e) (?:o|a)|(?:eu )?sou (?:o|a))\s+([A-ZÁÉÍÓÚÂÊÔÃÕÇ][a-záéíóúâêôãõç]+(?:\s+(?:d[aeo]s?\s+)?[A-ZÁÉÍÓÚÂÊÔÃÕÇ][a-záéíóúâêôãõç]+){0,2})/);
  if (!m) return null;
  const n = m[1].trim();
  return /^(Dr|Doutor|Iara|Wesley|Banco|Cooperativa|Sicredi|Sicoob|Cresol)\b/i.test(n) ? null : n;
}

function isLikelyPersonName(name: string): boolean {
  if (!name) return false;
  const trimmed = name.trim();
  if (trimmed.length > 60) return false;
  if (CASE_TITLE_KEYWORDS.test(trimmed)) return false;
  if (trimmed.includes(' - ') || trimmed.includes(' x ')) return false;
  if (/\d{4,}/.test(trimmed)) return false; // números longos (processo, CPF etc.)
  return true;
}

const NOME_PATTERNS = [
  /(?:meu\s+nome\s+é|me\s+chamo|sou\s+(?:o|a)\s|nome\s*[:\s]|parte\s*[:\s]|requerente\s*[:\s]|autor\s*[:\s])\s*([A-ZÀ-Ú][a-zà-ú]+(?:\s+[A-ZÀ-Ú][a-zà-ú]+)+)/i,
];
// Cobre tanto processo ("contra fulano", "réu é fulano") quanto contrato ("contrato com fulano")
const CONTRA_PARTE_PATTERNS = [
  /contra\s+(?:o\s+|a\s+)?([A-ZÀ-Ú][a-zà-ú]+(?:\s+[A-ZÀ-Ú][a-zà-ú]+)+)/i,
  /(?:réu|requerido|ré|requerida|parte\s+contrária|outra\s+parte)\s*(?:é|:)?\s*([A-ZÀ-Ú][a-zà-ú]+(?:\s+[A-ZÀ-Ú][a-zà-ú]+)+)/i,
  /contrato\s+com\s+(?:o\s+|a\s+)?([A-ZÀ-Ú][a-zà-ú]+(?:\s+[A-ZÀ-Ú][a-zà-ú]+)+)/i,
];
const PROCESSO_PATTERN = /\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}/;

function extrairDadosProcesso(phone: string, mensagemAtual: string): { nome: string; contraParte: string; numero: string } {
  const historico = getHistory(phone, 30)
    .filter((m: any) => m.role === 'client')
    .map((m: any) => m.body)
    .join('\n');
  const textoCompleto = `${historico}\n${mensagemAtual}`;

  let nome = '';
  for (const re of NOME_PATTERNS) {
    const m = textoCompleto.match(re);
    if (m) { nome = m[1].trim(); break; }
  }

  let contraParte = '';
  for (const re of CONTRA_PARTE_PATTERNS) {
    const m = textoCompleto.match(re);
    if (m) { contraParte = m[1].trim(); break; }
  }

  const numero = textoCompleto.match(PROCESSO_PATTERN)?.[0] || '';

  return { nome, contraParte, numero };
}

// Avalia a última linha do bloco: "...várias mensagens\nBeleza" encerra a conversa
function isEncerramento(text: string): boolean {
  const linhas = text.split('\n').map(l => l.trim()).filter(Boolean);
  const ultima = linhas[linhas.length - 1];
  if (!ultima) return false;
  return ENCERRAMENTOS_RE.some(re => re.test(ultima)) || contemDaLista('encerramento', ultima);
}

// Palavras-chave de reclamação para gerar alerta prioritário
const RECLAMACAO_KEYWORDS = [
  'insatisfeito', 'insatisfeita', 'insatisfação', 'reclamação', 'reclamar',
  'indignado', 'indignada', 'absurdo', 'inadmissível', 'vergonha',
  'não anda', 'não andou', 'parado', 'sem notícias', 'sem informação',
  'meses sem', 'abandonado', 'abandonaram', 'descaso', 'negligência',
  'vou processar', 'vou reclamar', 'oab', 'denúncia',
];

// Pergunta típica de quem JÁ É CLIENTE com processo ("como está o processo?", "teve algum andamento?",
// "tem novidade para me passar?"): etiqueta o contato como "Clientes Processos ativos" (regra de 05/12).
// Cuidados: lead em negociação não é marcado (ele pergunta da análise, não de processo); advogado ou
// escritório da parte contrária não é marcado; e a pergunta genérica ("alguma novidade?") só vale para
// quem já foi atendido pelo escritório antes.
const PERGUNTA_FORTE = /\b(meu|nosso|do meu|do nosso|da minha|o|no|do) (processo|acao|causa|caso)\b[^.?!]{0,60}\b(como (esta|ta|anda|ficou)|andamento|novidade|noticia|previsao|movimenta|sentenca|audiencia|recurso|saiu|andou)\b|\b(como (esta|ta|anda|ficou)|andamento|novidades?|noticias?|previsao|movimentac\w+|sentenca|resultado)\b[^.?!]{0,50}\b(d[oe]|n[oa]|sobre [oa]|para [oa])? ?(meu |nosso |minha |nossa )?(processo|acao|causa|audiencia|recurso)\b|\b(saiu|ja saiu|teve|tem|houve) (a |alguma |algum )?(sentenca|decisao|despacho|audiencia marcada)\b|\bo juiz (ja )?(decidiu|despachou|julgou|deu)\b|\bquando (sai|vai sair|sera|vai ser) (a |o )?(sentenca|audiencia|julgamento|pagamento do processo|alvara|precatorio|rpv)\b/;
const PERGUNTA_GENERICA = /\b(teve|tem|houve|alguma?|algum|tivemos|temos) (alguma? |algum )?(novidade|andamento|noticia|atualizacao|posicao|retorno|movimentacao)\b|\bcomo (esta|ta|anda|ficou) (aquel[ea]|a nossa|o nosso|a minha|o meu|a|o) (situacao|caso|questao|assunto)\b|\balguma novidade\b|\bnovidades?\s*\?|\bnada ainda\b/;
async function marcarClientePelaPergunta(phone: string, texto: string): Promise<void> {
  const t = String(texto || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (!t || t.length > 600 || String(phone).includes('@') || /^\[mensagem encaminhada/.test(t)) return;
  const forte = PERGUNTA_FORTE.test(t), generica = !forte && PERGUNTA_GENERICA.test(t);
  if (!forte && !generica) return;
  if (jaEnviouTipo(phone, 'etiqueta_cliente_ativo', 24 * 30)) return;
  if ((await import('../recepcao')).ehColegaDaParteContraria(texto)) return;
  const { getDb } = await import('../memory/db');
  const jaAtendido = !!getDb().prepare("SELECT 1 FROM messages WHERE phone = ? AND role = 'wesley' LIMIT 1").get(phone);
  if (generica && !jaAtendido) return;
  // Lead no funil de vendas (etapas 01 a 10 ou origem de anúncio) pergunta da análise, não de processo judicial
  const ficha = await fichaDoCRM(phone).catch(() => null);
  const etapa = ficha?.etapa?.codigo || '';
  if (etapa && etapa !== '11') { console.log(`[cliente-ativo] ${phone} perguntou de andamento, mas está no funil (etapa ${etapa}): não marcado`); return; }
  if ((ficha as any)?.clienteAtivo) return;
  // Confere quem é o contato: só não marca se a conversa mostrar parte contrária ou advogado de terceiro
  const hist = getHistory(phone, 30).map((m: any) => ({ role: m.role, body: m.body })).concat([{ role: 'client', body: texto }]);
  const p = await papelDoContato(phone, hist);
  if (p.papel === 'parte_contraria' || p.papel === 'advogado_ou_escritorio') { console.log(`[cliente-ativo] ${phone} perguntou de andamento, mas parece ${p.papel}: não marcado (${p.motivo})`); return; }
  if (generica && p.papel !== 'cliente') { console.log(`[cliente-ativo] ${phone}: pergunta genérica e papel incerto (${p.papel}): não marcado`); return; }
  registrarTipoEnviado(phone, 'etiqueta_cliente_ativo');
  await registrarNaFicha(phone, { tipo: 'etiqueta', nome: 'Clientes Processos ativos', motivo: 'Perguntou do andamento do processo: "' + String(texto).slice(0, 120) + '"' });
  console.log(`[cliente-ativo] ${phone} marcado como cliente com processo ativo (perguntou do andamento)`);
  convidarParaGrupoAntiGolpe(phone).catch(err => console.error('[grupo-anti-golpe]', (err as Error).message));
}

// Cliente recém-identificado: aviso de golpe e convite ao grupo (regra de 05/12). Desde 10/12 o texto, o
// público, a periodicidade, o limite por dia e o áudio/vídeo ficam na tela "Aviso de golpe" (src/aviso/golpe.ts).
async function convidarParaGrupoAntiGolpe(phone: string): Promise<void> {
  const r = (await import('../aviso/golpe')).agendarPorAndamento(phone);
  console.log(`[grupo-anti-golpe] ${phone}: ${r === 'agendado' ? 'aviso agendado' : r === 'ja_recebeu' ? 'já recebeu o aviso antes: não repete' : 'gatilho desligado na tela Aviso de golpe'}`);
}

async function marcarClientePelaPlanilha(phone: string): Promise<void> {
  if (jaEnviouTipo(phone, 'etiqueta_cliente_ativo', 24 * 30)) return;
  const c = await lookupSheets(phone);
  if (!c?.processes?.length) return;
  registrarTipoEnviado(phone, 'etiqueta_cliente_ativo');
  await registrarNaFicha(phone, { tipo: 'etiqueta', nome: 'Clientes Processos ativos', motivo: 'Telefone na planilha de processos' + (c.name ? ' (' + c.name + ')' : '') + ': ' + c.processes.slice(0, 2).join(', ') });
}

// Quem é o interlocutor: nosso cliente, a parte contrária, advogado/escritório de terceiro ou outro
async function papelDoContato(phone: string, historico: Array<{ role: string; body: string }>): Promise<{ papel: string; certeza: string; motivo: string }> {
  const conversa = historico.slice(-30).map(m => (m.role === 'client' ? 'CONTATO' : 'ESCRITÓRIO') + ': ' + String(m.body || '').slice(0, 400)).join('\n');
  try {
    const r = await criarMensagem('rapido', { max_tokens: 200, essencial: false, messages: [{ role: 'user', content:
      `Conversa de WhatsApp do escritório Wesley Veiga Advogados com um contato. Diga quem é o CONTATO.
"cliente" = pessoa que o escritório representa (fala do próprio processo, pergunta andamento, manda documentos seus, trata o escritório como seu advogado).
"parte_contraria" = a outra parte do processo, ou alguém falando por ela.
"advogado_ou_escritorio" = advogado, escritório, preposto, banco, seguradora, cooperativa, cartório ou órgão tratando de acordo, prazo, proposta ou cobrança.
"outro" = nenhum dos anteriores ou não dá para saber.
Na dúvida entre cliente e qualquer outro, NÃO responda cliente.
Responda SOMENTE JSON: {"papel": "cliente"|"parte_contraria"|"advogado_ou_escritorio"|"outro", "certeza": "alta"|"media"|"baixa", "motivo": "frase curta"}
${conversa}` }] });
    const b = r.content[0]; const t = b && b.type === 'text' ? b.text : '';
    const j = JSON.parse((t.match(/\{[\s\S]*\}/) || ['{}'])[0]);
    return { papel: String(j.papel || 'outro'), certeza: String(j.certeza || 'baixa'), motivo: String(j.motivo || '').slice(0, 200) };
  } catch (err) { return { papel: 'outro', certeza: 'baixa', motivo: 'sem análise: ' + (err as Error).message.slice(0, 80) }; }
}

// Foto e vídeo só vão para o Drive quando o contato é lead já verificado ou cliente (4/12):
// curioso, promoção e spam não precisam de cópia. Documento (PDF etc.) é guardado sempre.
async function guardaNoDrive(phone: string, tipo: unknown): Promise<boolean> {
  if (tipo !== 'image' && tipo !== 'video') return true;
  if ((await lookupSheets(phone).catch(() => null))?.processes?.length) return true; // cliente com processo na planilha
  const f: any = await fichaDoCRM(phone).catch(() => null);
  if (!f) return true; // CRM não respondeu: na dúvida, guarda
  return !!f.clienteAtivo || (!!f.etapa && !f.triagemPendente);
}

// Nome do arquivo guardado no Drive: sempre com extensão; legenda de foto não vira nome de arquivo
function nomeDeAnexo(tipo: unknown, filename?: string, mimetype?: string): string {
  const ext = (String(mimetype || '').split('/')[1] || '').split(';')[0].replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '').slice(0, 5);
  const quando = new Date().toLocaleString('sv-SE', { timeZone: 'America/Sao_Paulo' }).replace(' ', '_').replace(/:/g, 'h').slice(0, 16);
  const temExt = !!filename && /\.[a-z0-9]{2,5}$/i.test(filename.trim());
  if (filename && temExt) return filename.trim();
  const base = tipo === 'image' ? 'imagem' : tipo === 'video' ? 'video' : (filename ? filename.trim().slice(0, 60) : 'documento');
  return `${base}_${quando}${ext ? '.' + ext : tipo === 'image' ? '.jpg' : ''}`;
}

export async function handleIncomingMessage(msg: IncomingMessage): Promise<void> {
  const { phone, io, waName, base64, filename, mimetype } = msg;
  let { body, mediaUrl, messageType } = msg;

  try {
    // 1. Blacklist
    if (isBlacklisted(phone)) return;

    // 2. Cancela follow-ups com condição 'reply' ao receber resposta do cliente
    cancelFollowUpsOnReply(phone);

    // 2y. Financeiro: resposta a uma cobrança pausa a cobrança; acerto de valor vira proposta para o Dr. Wesley
    import('../financeiro/cobranca').then(m => { m.aoReceber(phone, !!base64 && ['document', 'image'].includes(String(messageType))).catch(() => {}); if (body) m.detectarCombinado(phone, body, 'client').catch(() => {}); }).catch(() => {});
    // 2z. Pendência em aberto com este contato: pausa e marca para a Iara confirmar com ele
    import('../followup/pendencias').then(m => m.aoReceber(phone, !!base64 && ['document', 'image', 'video'].includes(String(messageType)))).catch(() => {});
    // 2a. Contato de lista de prospecção que respondeu: marca e põe no funil aguardando triagem
    import('../followup/prospeccao').then(p => p.aoReceber(phone)).catch(() => {});

    // 2b. Cliente com processo: o telefone está na planilha de processos (coluna do cliente) → marca
    // "Clientes Processos ativos". É o sinal mais seguro: parte contrária e advogado de terceiro não estão lá.
    marcarClientePelaPlanilha(phone).catch(() => {});

    // 3. Sessão existente
    const session = getSession(phone);

    // Mesmo com o Dr. Wesley atendendo ou a Iara pausada no contato, o arquivo vai para a pasta dele
    if ((session?.status === 'takeover' || session?.status === 'pausado') && base64 && ['document', 'image', 'video'].includes(String(messageType)) && await guardaNoDrive(phone, messageType)) {
      const nomeArq = nomeDeAnexo(messageType, filename, mimetype);
      const link = await saveDocument(phone, session?.name || waName || phone, nomeArq, Buffer.from(base64, 'base64'), mimetype || 'application/octet-stream').catch(() => '');
      if (link) { mediaUrl = link; console.log(`[orchestrator] documento salvo no Drive para ${phone}: ${nomeArq} -> ${link}`); }
      else console.warn(`[orchestrator] documento NÃO subiu ao Drive para ${phone}: ${nomeArq} — guardado para reenvio`);
      if (!body) body = `[Documento recebido: ${nomeArq}]`;
    }
    if (session?.status === 'takeover') {
      saveMessage(phone, 'client', body, mediaUrl);
      io?.emit('message', { phone, role: 'client', body, mediaUrl, timestamp: Date.now(), takeover: true });
      return;
    }

    if (session?.status === 'pausado') return;

    // 4. Transcreve áudio se necessário (antes de salvar). O Waspeed envia o áudio em
    // base64 (não como URL), então isso é priorizado sobre mediaUrl.
    let textBody = body;
    if (messageType === 'audio' || messageType === 'ptt') {
      if (base64) {
        const primeirosBytes = Buffer.from(base64.slice(0, 40), 'base64').toString('hex');
        console.log(`[orchestrator] áudio base64 recebido, tamanho: ${base64.length}, primeiros bytes (hex): ${primeirosBytes}`);
      }
      if (base64 || mediaUrl) {
        textBody = corrigirTranscricao(await transcribeAudio(mediaUrl, base64));
        if (textBody) enviarTranscricaoAoCRM(phone, textBody).catch(() => {});
        io?.emit('transcription', { phone, original: mediaUrl || '[base64]', transcribed: textBody });
        console.log(`[orchestrator] áudio transcrito para ${phone}: "${textBody.slice(0, 100)}"`);
      } else {
        textBody = '[Áudio recebido — sem conteúdo disponível]';
      }
    }

    // 4b. Documento/imagem: o Waspeed envia o arquivo em base64 (não como URL).
    // Salva no Drive na pasta do cliente e usa o link do Drive como mídia exibida no painel.
    if (messageType === 'document' || messageType === 'image' || messageType === 'video') {
      const nomeArquivo = nomeDeAnexo(messageType, filename, mimetype);
      if (base64 && !(await guardaNoDrive(phone, messageType))) {
        textBody = body || `[${messageType === 'video' ? 'Vídeo' : 'Imagem'} recebida — não guardada no Drive: contato fora do funil]`;
      } else if (base64) {
        // A Iara LÊ a foto ou o PDF enquanto ele sobe ao Drive (caso de 10/12: o laudo veio em foto e ela pediu o
        // laudo de novo, porque só via o nome "imagem_….jpg"). A marca "[Documento recebido: …]" vai sempre,
        // mesmo com legenda ou com a tag de encaminhada, para a conversa saber que chegou um arquivo.
        const leitura = lerArquivo(messageType, base64, mimetype, nomeArquivo);
        try {
          const buffer = Buffer.from(base64, 'base64');
          const nomeCliente = getSession(phone)?.name || waName || phone;
          const driveLink = await saveDocument(phone, nomeCliente, nomeArquivo, buffer, mimetype || 'application/octet-stream');
          mediaUrl = driveLink || mediaUrl;
          textBody = textoDoAnexo(nomeArquivo, await leitura, body);
          if (driveLink) console.log(`[orchestrator] documento salvo no Drive para ${phone}: ${nomeArquivo} -> ${driveLink}`);
          else console.warn(`[orchestrator] documento NÃO subiu ao Drive para ${phone}: ${nomeArquivo} — guardado para reenvio`);
        } catch (err) {
          console.error('[orchestrator] erro ao salvar documento no Drive:', err);
          textBody = textoDoAnexo(nomeArquivo, await leitura, body, 'falha ao salvar no Drive');
        }
      } else {
        textBody = body || `[Documento recebido: ${nomeArquivo} — sem conteúdo]`;
      }
    }

    // Calcula o tempo de espera ANTES de salvar a mensagem, pois houveTrocaHoje
    // consultaria a própria mensagem que acabou de chegar e sempre retornaria true.
    // Usa a sessão como proxy: sem sessão = primeiro contato absoluto (30 min);
    // com sessão = cliente conhecido, pode ter conversa ativa (60 min).
    // Pergunta de quem já é cliente com processo → etiqueta "Clientes Processos ativos"
    marcarClientePelaPergunta(phone, textBody).catch(err => console.error('[cliente-ativo] pela pergunta:', (err as Error).message));
    // Frase pronta de anúncio ("Vi o anúncio…"): lead novo não espera meia hora pela sugestão de resposta
    const fraseDeAnuncio = /\bvi (o|seu|um|esse|este|a) (anuncio|propaganda|publicacao|video)\b|\bpelo anuncio\b|\bno anuncio\b/.test(String(textBody || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase());
    // Rede de segurança: avisa o CRM do lead de anúncio (se o CRM já o reconheceu, não muda nada)
    if (fraseDeAnuncio && process.env.CRM_URL && process.env.CRM_API_KEY) {
      fetch(process.env.CRM_URL.replace(/\/$/, '') + '/api/anuncio/registrar', { method: 'POST', headers: { 'x-api-key': process.env.CRM_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ telefone: phone.replace(/\D/g, ''), texto: String(textBody).slice(0, 300) }), signal: AbortSignal.timeout(15000) }).catch(err => console.error('[anuncio] aviso ao CRM falhou:', (err as Error).message));
    }
    // Lead em atendimento de Vendas não espera 30 ou 60 minutos como um cliente comum: a Iara responde poucos
    // minutos depois de ele parar de escrever (tempo só para juntar mensagens seguidas). Caso de 04/12: lead
    // mandou áudio e ficou quase uma hora sem resposta.
    // Contato novo que o WhatsApp avisou ter vindo de anúncio, com mensagem fora da frase padrão (um link, um "oi"):
    // é lead do mesmo jeito. Entra no CRM como lead de anúncio e é respondido em 2 minutos.
    // O registro no CRM como lead de anúncio só acontece depois que a Iara LÊ a mensagem (triagem de 08/12, mais abaixo).
    const anuncioPeloAviso = !fraseDeAnuncio && !session && veioDeAnuncioHaPouco(phone) && posicaoVendas() !== 'desligada';
    let ehLeadEmVendas = false;
    try { ehLeadEmVendas = !fraseDeAnuncio && posicaoVendas() !== 'desligada' && (ehPossivelLead(phone) || ehDaFuncaoVendas(await fichaDoCRM(phone).catch(() => null))); } catch { /* segue como cliente comum */ }
    const minutosEsperaJanela = (fraseDeAnuncio || anuncioPeloAviso) ? JANELA_MIN_ANUNCIO : ehLeadEmVendas ? JANELA_MIN_LEAD : session ? JANELA_MIN_EM_ANDAMENTO : JANELA_MIN_PRIMEIRO_HOJE;

    // 5. SEMPRE salva a mensagem do cliente e emite para o painel
    saveMessage(phone, 'client', textBody, mediaUrl);
    io?.emit('message', { phone, role: 'client', body: textBody, mediaUrl, timestamp: Date.now() });

    // Descadastro (4.11): pedido expresso de parar sai de todas as rotinas na hora, com confirmação.
    // Exclusão de dados (LGPD): também marca "exclusão solicitada" e cria tarefa para o Wesley.
    const pedidoSair = textBody ? pedidoDeDescadastro(textBody) : null;
    if (pedidoSair && !descadastrado(phone)) {
      descadastrar(phone, pedidoSair);
      registrarNaFicha(phone, { tipo: 'descadastro', motivo: pedidoSair, frase: textBody.slice(0, 300) }).catch(() => {});
      const conf = pedidoSair === 'exclusao'
        ? 'Tudo certo, registrei o seu pedido. Não vou mais mandar mensagens automáticas, e o Dr. Wesley vai cuidar da exclusão dos seus dados. Se precisar de algo, é só chamar aqui.'
        : 'Tudo certo, não vou mais mandar mensagens automáticas. Se precisar de algo, é só chamar aqui que eu atendo.';
      await sendMessage(phone, conf, { rotulo: 'confirmação de descadastro', contexto: 'literal' });
      saveMessage(phone, 'iara', conf);
      return;
    }

    // Em calibragem, as duas travas abaixo não valem: nelas o motivo para não
    // redigir é "seria uma resposta desperdiçada". Em calibragem a resposta É o
    // produto — é ela que se quer ver e corrigir — e não há risco, porque nenhum
    // envio sai (a trava do envio é outra, em responder/send.ts).
    const calibrando = modoCalibragem();

    // 5c. Secretária pausada pelo painel: não gera rascunho nem sugestão. Antes a
    // pausa só bloqueava o envio, e a fila de aprovação continuava enchendo com
    // respostas que nunca seriam usadas. A mensagem do cliente segue sendo salva
    // e exibida normalmente, acima.
    // Exceção: com a função Vendas em TREINO, leads continuam gerando rascunhos para
    // aprovação (nada é enviado), para o Wesley avaliar a Iara mesmo com a pausa geral.
    if (sistemaPausado() && !calibrando && !(await vendasTreinoComPausa(phone))) {
      console.log(`[orchestrator] secretária pausada — nenhum rascunho gerado para ${phone}`);
      return;
    }

    // 5b. Wesley está/esteve nessa conversa: se a última resposta do escritório foi
    // dele (não da Iara), a conversa é dele — a Iara não entra independente do tempo.
    // Só verifica por conversa (não global): Wesley respondendo outro contato não
    // impede a Iara de atender clientes diferentes em paralelo.
    if (!calibrando && (wesleyFoiOUltimoAResponder(phone) || houveRespostaDeWesley(MINUTOS_ATIVIDADE_WESLEY, phone))) {
      console.log(`[orchestrator] Wesley atendendo ${phone} — nenhum rascunho gerado`);
      // Memória do contato (16/12): a conversa que o Dr. Wesley conduz também fica gravada para as próximas respostas
      fichaDoCRM(phone).then(f => lembrarDepois(phone, f)).catch(() => {});
      io?.emit('session_update', { phone, status: 'atendimento_wesley' });
      return;
    }

    // Janela de agrupamento: o cliente costuma mandar varias mensagens e audios
    // seguidos. Responder cada uma vira uma enxurrada de mensagens iguais e um
    // atendimento robotico. Aqui a mensagem so e registrada; a resposta sai uma
    // vez so, depois de alguns minutos de silencio dele, lendo o bloco inteiro.
    // Arquivo (foto, vídeo, documento): espera pelo menos SEGUNDOS_ARQUIVO de silêncio, para responder uma vez
    // pelo lote inteiro (caso de 10/12: com 6 s saíram "Recebi tudo", "Recebi esse vídeo", "Recebi essas também").
    const ehArquivo = ['document', 'image', 'video'].includes(String(messageType));
    const ehAudio = ['audio', 'ptt'].includes(String(messageType));
    if (ehAudio) setSetting('ultimo_audio_em:' + phone.replace(/\D/g, ''), String(Date.now()));
    agendarResposta(phone, textBody, io, waName, minutosEsperaJanela, ehArquivo ? JANELA_MIN_ARQUIVO : ehAudio ? JANELA_MIN_AUDIO : 0);

  } catch (err) {
    console.error('[orchestrator] erro ao processar mensagem:', err);
    msg.io?.emit('error', { phone, error: String(err) });
  }
}

// Minutos de silêncio conforme contexto da conversa:
// - Primeiro contato do dia (sem troca prévia hoje): 30 min — mais calmo, cliente pode ainda estar digitando
// - Conversa em andamento hoje: 60 min — Wesley pode já ter respondido, Iara espera mais antes de intervir
const JANELA_MIN_PRIMEIRO_HOJE = parseInt(process.env.MINUTOS_AGRUPAMENTO_NOVO || '') || 30;
// Leads (decisão de 05/12): resposta quase imediata. A Iara espera só alguns SEGUNDOS de silêncio, para juntar
// mensagens enviadas em sequência, e responde. A meta é no máximo ~30 s entre a mensagem do lead e a resposta.
const SEGUNDOS_LEAD = parseInt(process.env.SEGUNDOS_AGRUPAMENTO_LEAD || '') || 6;
const JANELA_MIN_ANUNCIO = SEGUNDOS_LEAD / 60;
const JANELA_MIN_LEAD = SEGUNDOS_LEAD / 60;
const JANELA_MIN_EM_ANDAMENTO  = parseInt(process.env.MINUTOS_AGRUPAMENTO_ATIVO || '') || 60;
// Arquivos (decisão de 10/12): o cliente costuma mandar fotos, vídeos e PDFs em sequência, com intervalos de 10 a
// 60 s. A Iara espera 90 s sem nenhum arquivo novo e responde uma vez só pelo lote.
const SEGUNDOS_ARQUIVO = parseInt(process.env.SEGUNDOS_AGRUPAMENTO_ARQUIVO || '') || 90;
const JANELA_MIN_ARQUIVO = SEGUNDOS_ARQUIVO / 60;
// Áudios (caso 5519999620759, 15/12): quem manda áudio costuma mandar vários, e gravar o seguinte leva mais que os
// 6 s do lead. Com 6 s a Iara respondeu no meio da história (5 áudios em 2 minutos, 2 respostas no meio). Depois de
// um áudio ela espera SEGUNDOS_AUDIO de silêncio; cada áudio novo recomeça a contagem, e a resposta é uma só.
const SEGUNDOS_AUDIO = parseInt(process.env.SEGUNDOS_AGRUPAMENTO_AUDIO || '') || 40;
const JANELA_MIN_AUDIO = SEGUNDOS_AUDIO / 60;

function agendarResposta(phone: string, texto: string, _io: any, waName?: string, minutosEspera?: number, minimoArquivo = 0) {
  const mins = Math.max(minutosEspera ?? JANELA_MIN_PRIMEIRO_HOJE, minimoArquivo);
  acumularNaJanela(phone, texto, waName, minutosEspera ?? JANELA_MIN_PRIMEIRO_HOJE, minimoArquivo);
  console.log(`[orchestrator] mensagem de ${phone} guardada; resposta apos ${mins < 2 ? Math.round(mins * 60) + ' s' : mins + ' min'} de silencio`);
}

// Verificacao periodica: responde as conversas em que o cliente ja parou de
// falar. Fica em banco justamente para o reinicio do processo nao perder nada —
// ao subir, a primeira passagem recolhe as janelas que venceram durante a queda.

// Guarda para evitar que dois ciclos do setInterval se sobreponham: se o
// processamento de um ciclo demorar mais de 60s (IA lenta, fila grande),
// o próximo disparo do setInterval encontraria as mesmas janelas ainda abertas
// e chamaria responderConversa duas vezes para o mesmo contato.
let _processandoJanelas = false;

// Controla telefones em processamento ativo para evitar duplicação
// mesmo dentro de um único ciclo (ex: duas janelas do mesmo phone por bug).
const _processandoPhones = new Set<string>();

/** A Iara está respondendo este contato agora, ou tem resposta agendada na janela (auditoria de 17/12, item 3):
 *  a rotina de 1 h não entra por cima. */
export function iaraRespondendo(phone: string): boolean {
  if (_processandoPhones.has(phone)) return true;
  try { return !!getDb().prepare('SELECT 1 FROM janelas_resposta WHERE phone = ? LIMIT 1').get(phone); } catch { return false; }
}

// Mensagem que chegou mas o WhatsApp Web não conseguiu abrir (tipo "ciphertext"; no aparelho aparece normal).
// É comum na PRIMEIRA mensagem de quem clica num anúncio: sem tratamento, o lead ficava sem resposta nenhuma
// (caso de 04/12, 19h49). Espera 2 minutos pela mensagem legível; se ela não vier:
// - contato novo: a Iara faz a recepção e pergunta o assunto (a resposta dele segue o fluxo normal, inclusive Vendas);
// - contato conhecido: não envia nada às cegas; registra na conversa e avisa o painel.
// Aviso do WhatsApp de que a conversa começou num anúncio da Meta (evento "notification_template")
// Fica guardado no banco (sobrevive a reinício do serviço).
export function marcarOrigemAnuncio(phone: string) {
  try { setSetting('origem_anuncio:' + String(phone).replace(/\D/g, ''), String(Date.now())); } catch { /* sem banco: segue */ }
}
// Contato que a Iara leu e viu que NÃO é lead (regra de 08/12): nenhuma resposta automática. Alerta no painel e,
// no CRM, a marca de lead de anúncio sai e o Dr. Wesley recebe uma tarefa em "Aguardando você".
export async function naoEhLead(phone: string, motivo: string, texto: string, io: any, nome?: string | null) {
  console.log(`[triagem-lead] ${phone} NÃO é lead (${motivo}): sem abertura, encaminhado ao Dr. Wesley`);
  io?.emit('alert', { phone, type: 'nao_lead', message: `Contato novo ${nome || phone} não parece lead: ${motivo}. A Iara não respondeu.`, priority: 'high' });
  try { setSetting('lead_sem_cabecalho:' + String(phone).replace(/\D/g, ''), ''); } catch { /* */ }
  await registrarNaFicha(phone, { tipo: 'nao_lead', motivo, mensagem: String(texto || '').slice(0, 300) });
}
export const veioDeAnuncioHaPouco = (phone: string) => {
  try { return Date.now() - Number(getSetting('origem_anuncio:' + String(phone).replace(/\D/g, '')) || 0) < 60 * 60 * 1000; } catch { return false; }
};
const _ilegiveis = new Map<string, NodeJS.Timeout>();
export function mensagemIlegivel(phone: string, waName: string | undefined, io: any) {
  if (_ilegiveis.has(phone) || String(phone).includes('@')) return;
  const desde = Math.floor(Date.now() / 1000) - 5;
  console.log(`[orchestrator] mensagem ilegível (ciphertext) de ${phone}: aguardando 20 s pela versão legível`);
  const t = setTimeout(() => { _ilegiveis.delete(phone); void atenderIlegivel(phone, desde, waName, io); }, 20 * 1000);
  _ilegiveis.set(phone, t);
}

// Passados os 20 s: se a versão legível não veio, decide o que fazer com o contato
export async function atenderIlegivel(phone: string, desde: number, waName: string | undefined, io: any): Promise<void> {
    try {
      const { getDb } = await import('../memory/db');
      const chegou = getDb().prepare("SELECT 1 FROM messages WHERE phone = ? AND role IN ('client','wesley') AND created_at >= ? LIMIT 1").get(phone, desde)
        || getDb().prepare('SELECT 1 FROM janelas_resposta WHERE phone = ? LIMIT 1').get(phone);
      if (chegou) return; // a mensagem legível chegou, ou o Dr. Wesley já respondeu
      if (isBlacklisted(phone)) return;
      const marca = '[Mensagem recebida que o WhatsApp Web não conseguiu abrir. Veja no celular.]';
      const session = getSession(phone);
      saveMessage(phone, 'client', marca);
      io?.emit('message', { phone, role: 'client', body: marca, timestamp: Date.now() });
      io?.emit('alert', { phone, type: 'ilegivel', message: `Mensagem de ${waName || phone} chegou, mas o WhatsApp Web não conseguiu abrir`, priority: 'high' });
      if (session) { console.log(`[orchestrator] mensagem ilegível de contato conhecido (${phone}): registrada e avisada, sem resposta automática`); return; }
      upsertSession(phone, { name: waName || phone, status: 'ativo' });
      if (sistemaPausado() && !modoCalibragem()) return;
      const rec = await import('../recepcao');
      // Veio de anúncio (o WhatsApp avisou) e a função Vendas está ligada: é LEAD. Entra no CRM como lead de
      // anúncio e recebe a abordagem de lead, não a recepção de cliente (caso de 04/12, 22h59).
      if (veioDeAnuncioHaPouco(phone) && posicaoVendas() !== 'desligada' && !rec.motivoSemAberturaDeLead(phone)) {
        if (process.env.CRM_URL && process.env.CRM_API_KEY) {
          fetch(process.env.CRM_URL.replace(/\/$/, '') + '/api/anuncio/registrar', { method: 'POST', headers: { 'x-api-key': process.env.CRM_API_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ telefone: phone.replace(/\D/g, ''), texto: 'Vi o anúncio. [A mensagem inicial não pôde ser aberta pelo WhatsApp Web.]' }), signal: AbortSignal.timeout(15000) }).catch(err => console.error('[anuncio] aviso ao CRM falhou:', (err as Error).message));
        }
        setSetting('lead_sem_cabecalho:' + phone.replace(/\D/g, ''), '1');
        // Vendas em Treino: a abordagem vai para aprovação, não sai direto (revisão de 09/12)
        const soAprovar = posicaoParaLead(phone, null) !== 'ligada';
        if (!soAprovar) rec.marcarAberturaDeLead(phone);
        await deliverOrQueue(phone, rec.recepcaoLeadDeAnuncio(waName), JSON.stringify({ funcao: 'vendas', modo: soAprovar ? 'treino' : 'ligada', regra: 'abordagem de lead (mensagem inicial ilegível)' }), io, waName, soAprovar, { contexto: 'literal' });
        registrarTipoEnviado(phone, 'saudacao');
        console.log(`[orchestrator] mensagem ilegível de LEAD DE ANÚNCIO (${phone}): abordagem de lead enviada`);
        return;
      }
      // Número novo, sem nenhum histórico, com Vendas ligada: pode ser lead de anúncio (o WhatsApp Web costuma não abrir
      // justamente a 1ª mensagem de quem vem do anúncio, e aí a origem também não chega). Recebe a abertura de lead, com
      // "Demais contatos" ligado ou desligado, e não a recepção da Secretária (caso de 22/12, 22h24). Em Treino, rascunho.
      if (posicaoVendas() !== 'desligada' && !temHistoricoAnterior(phone)) {
        const ficha = await fichaDoCRM(phone).catch(() => null);
        const cadastro = (await lookupSheets(phone).catch(() => null)) || (await lookupTrello(phone).catch(() => null));
        const semAbertura = rec.motivoSemAberturaDeLead(phone, { ficha: ficha as any, clienteConhecido: !!cadastro?.processes?.length });
        if (!semAbertura) {
          const soAprovar = posicaoParaLead(phone, null) !== 'ligada';
          setSetting('lead_sem_cabecalho:' + phone.replace(/\D/g, ''), '1');
          (await import('../vendas/possivelLead')).marcarPossivelLead(phone);
          if (!soAprovar) rec.marcarAberturaDeLead(phone);
          await deliverOrQueue(phone, rec.recepcaoLeadDeAnuncio(waName), JSON.stringify({ funcao: 'vendas', modo: soAprovar ? 'treino' : 'ligada', regra: 'possível lead: número novo, 1ª mensagem não abriu no WhatsApp Web' }), io, waName, soAprovar, { contexto: 'literal', rotulo: 'abertura de lead (1ª mensagem não abriu)' });
          registrarTipoEnviado(phone, 'saudacao');
          console.log(`[orchestrator] mensagem ilegível de número novo (${phone}): possível lead, abertura de lead ${soAprovar ? 'na fila de aprovação' : 'enviada'}`);
          return;
        }
        console.log(`[orchestrator] mensagem ilegível de ${phone}: sem abertura de lead (${semAbertura})`);
      }
      // "Demais contatos (secretária)" desligado: quem não é lead fica só registrado (caso de 07/12, C6 Empresas).
      if (!secretariaLigada()) {
        console.log(`[orchestrator] mensagem ilegível de ${phone}: secretária desligada, só registrada`); return;
      }
      await deliverOrQueue(phone, rec.recepcaoGeral('N', false, waName), 'recepção (mensagem inicial ilegível)', io, waName);
      registrarTipoEnviado(phone, 'saudacao');
      console.log(`[orchestrator] mensagem ilegível de contato novo (${phone}): recepção enviada perguntando o assunto`);
    } catch (err) { console.error('[orchestrator] mensagem ilegível:', (err as Error).message); }
}

// Ao subir: leads de Vendas que estão esperando numa janela longa (30/60 min) passam para a janela curta
export async function encurtarJanelasDeLeads(): Promise<number> {
  if (posicaoVendas() === 'desligada') return 0;
  let n = 0;
  try {
    const { getDb } = await import('../memory/db');
    const abertas = getDb().prepare('SELECT phone FROM janelas_resposta WHERE minutos_espera > ?').all(5) as any[];
    for (const j of abertas) {
      if (String(j.phone).includes('@')) continue;
      if (ehDaFuncaoVendas(await fichaDoCRM(j.phone).catch(() => null))) { getDb().prepare('UPDATE janelas_resposta SET minutos_espera = ? WHERE phone = ?').run(JANELA_MIN_LEAD, j.phone); n++; }
    }
    if (n) console.log(`[orchestrator] ${n} lead(s) que esperavam em janela longa passam a ser respondidos em ${SEGUNDOS_LEAD} s`);
  } catch (err) { console.error('[orchestrator] encurtar janelas de leads:', (err as Error).message); }
  return n;
}

export async function processarJanelasVencidas(): Promise<void> {
  // A leitura roda a cada 2 s. Cada conversa é respondida por conta própria (até 4 ao mesmo tempo), para um
  // atendimento demorado não segurar a resposta de um lead que acabou de escrever.
  if (_processandoJanelas) return;
  _processandoJanelas = true;
  try {
    let vencidas;
    try { vencidas = janelasVencidas(); }
    catch (err) { console.error('[orchestrator] erro ao ler janelas vencidas:', err); return; }
    for (const j of vencidas) {
      if (_processandoPhones.has(j.phone)) continue;
      if (_processandoPhones.size >= 4) break; // as demais ficam para a próxima passada (2 s)
      _processandoPhones.add(j.phone);
      // Remove ANTES de responder: se a redacao falhar, a janela nao fica presa repetindo
      removerJanela(j.phone);
      console.log(`[orchestrator] janela fechada para ${j.phone}`);
      responderConversa(j.phone, j.textos || '', getIo, j.wa_name || undefined)
        .catch(err => console.error('[orchestrator] erro ao responder conversa agrupada:', err))
        .finally(() => _processandoPhones.delete(j.phone));
    }
  } finally {
    _processandoJanelas = false;
  }
}

// Responde UMA vez o bloco de mensagens acumulado na janela
async function responderConversa(phone: string, textBody: string, io: any, waName?: string) {
  try {
    const session = getSession(phone);
    const calibrando = modoCalibragem();
    // Nome do cliente para o card do lead: nunca só o número quando o WhatsApp informa o nome
    const nomeDoContato = () => {
      const n = (getSession(phone)?.name || waName || '').trim();
      return n && !/^[\d\s()+-]+$/.test(n) ? n : phone;
    };

    // A janela de agrupamento pode durar 30-60 min: nesse meio-tempo o Wesley pode
    // ter assumido ou pausado o contato, ou pausado a secretária inteira. Reconfere
    // agora, no momento de responder, e não só quando a mensagem chegou.
    if (session?.status === 'takeover' || session?.status === 'pausado') {
      console.log(`[orchestrator] ${phone} assumido/pausado durante a janela — nenhuma resposta`);
      return;
    }
    const soVendasTreino = sistemaPausado() && !calibrando;
    if (soVendasTreino && !(await vendasTreinoComPausa(phone))) {
      console.log(`[orchestrator] secretária pausada durante a janela — nenhuma resposta para ${phone}`);
      return;
    }

    // Verifica se Wesley é o dono desta conversa antes de qualquer ação:
    // - Se sua última mensagem nessa conversa é mais recente que a da Iara → conversa é dele
    // - Se ele respondeu este contato há menos de MINUTOS_ATIVIDADE_WESLEY → está atendendo ele
    // Check por conversa (não global): Wesley em outra conversa não bloqueia outros atendimentos.
    // "Responder agora" (ordem expressa do Dr. Wesley pelo painel): vale por 10 min e passa por cima da regra
    // "a conversa é dele", que existe para a Iara não entrar sozinha onde ele está atendendo.
    const ordemDeResponder = Date.now() - Number(getSetting('responder_agora:' + phone.replace(/\D/g, '')) || 0) < 10 * 60000;
    if (ordemDeResponder) setSetting('responder_agora:' + phone.replace(/\D/g, ''), null);
    // Caso 5519999620759 (15/12): aqui valia "a última mensagem é da Iara" como "a conversa é do Wesley". O áudio que
    // chegou 3 s antes do envio da Iara ficou sem nenhuma ação. Agora só o Dr. Wesley ter falado por último (ou nos
    // últimos 90 min) segura a Iara; se a Iara falou por último, ela lê a conversa e responde só o que ainda não respondeu.
    if (!calibrando && !ordemDeResponder && (wesleyFalouPorUltimo(phone) || houveRespostaDeWesley(MINUTOS_ATIVIDADE_WESLEY, phone))) {
      console.log(`[orchestrator] janela expirou mas Wesley é o dono de ${phone} — nenhuma ação`);
      return;
    }

    // Possível lead (1ª mensagem não abriu) respondeu à abertura: agora dá para ler. Se não for lead, vai para o
    // Dr. Wesley; se for, entra no CRM como lead de anúncio e segue na função Vendas.
    if (ehPossivelLead(phone) && posicaoVendas() !== 'desligada') {
      const pl = await import('../vendas/possivelLead');
      pl.limparPossivelLead(phone);
      const motivo = await pl.motivoNaoEhLead(phone, textBody);
      if (motivo) { await naoEhLead(phone, motivo, textBody, io, waName); return; }
      console.log(`[triagem-lead] ${phone}: possível lead respondeu à abertura, segue para Vendas`);
      if (process.env.CRM_URL && process.env.CRM_API_KEY) {
        await fetch(process.env.CRM_URL.replace(/\/$/, '') + '/api/anuncio/registrar', { method: 'POST', headers: { 'x-api-key': process.env.CRM_API_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ telefone: phone.replace(/\D/g, ''), texto: 'Vi o anúncio. (Mensagem do contato: ' + String(textBody).slice(0, 200) + ')' }), signal: AbortSignal.timeout(15000) }).catch(err => console.error('[anuncio] aviso ao CRM falhou:', (err as Error).message));
      }
    }

    // Silêncio é resposta válida: quando o cliente está apenas relatando,
    // mandando documentos ou confirmando algo, responder só gera ruído.
    // Em calibragem o filtro é desativado: o objetivo é ver o rascunho de
    // TODAS as conversas — inclusive as que Wesley já respondeu — para poder
    // comparar, corrigir e treinar a IA sem que nada chegue ao cliente.
    // Lead em atendimento de Vendas não fica no silêncio: "E aí", "?", "alô" são cobrança de resposta (caso de 04/12).
    // Só não responde ao que é claramente um encerramento ("ok", "obrigado", "valeu").
    // Só um cumprimento ("Boa tarde", "Bom dia", "Oi"): a Iara lê as 15 mensagens anteriores para saber se é chegada
    // (responde) ou despedida (fica em silêncio). Sem conversa antes, ou conversa parada há horas, é chegada; em dúvida
    // também. Caso de 13/12, 14h55: lead do anúncio mandou só "Boa tarde" e ficou sem resposta (tomado por despedida).
    let saudacaoDeChegada = false;
    if (!calibrando && ehSoCumprimento(textBody)) {
      const tipo = await saudacaoInicialOuFinal(phone, textBody);
      saudacaoDeChegada = tipo === 'inicial';
      console.log(`[saudacao] ${phone}: "${String(textBody).slice(0, 40)}" = ${tipo === 'inicial' ? 'chegada (responde)' : 'despedida (silêncio)'}`);
    }
    const leadAguardando = posicaoVendas() !== 'desligada' && ehDaFuncaoVendas(await fichaDoCRM(phone).catch(() => null))
      && !/^\s*(ok(ay)?|obrigad[oa]|muito obrigad[oa]|valeu|blz|beleza|certo|combinado|t[áa] bom|tchau|at[ée] mais|👍|🙏)[\s.!,]*$/i.test(String(textBody || ''));
    if (!calibrando && !leadAguardando && !saudacaoDeChegada && !(await precisaDeResposta(phone, textBody))) {
      console.log(`[orchestrator] ${phone} não pede resposta — nenhuma mensagem gerada`);
      // A rotina de 1 h respeita esta leitura (17/12: 41 8870-5488 recebeu resposta 1 min depois de a Iara decidir que não cabia)
      try { setSetting('nao_pede_resposta:' + String(phone).replace(/\D/g, ''), String(Math.floor(Date.now() / 1000))); } catch { /* */ }
      return;
    }

    // Encerramento antes de qualquer resposta — vale para novos e existentes:
    // "Ok, obrigada", "Tudo bem", "Até mais" etc. não pedem resposta
    if (!calibrando && !saudacaoDeChegada && isEncerramento(textBody)) {
      console.log(`[orchestrator] encerramento detectado antes da saudação — sem resposta para ${phone}: "${textBody}"`);
      return;
    }

    // 5a. Detecta gênero — prioridade: salvo no banco → texto → nome → IA → neutro
    const genero: Genero = await detectarGeneroComIA(phone, textBody, session?.name, session?.genero);

    // 5b-saudação. Saudação inaugural: APENAS para contatos que NUNCA falaram com o escritório.
    // Fica aqui (e não em handleIncomingMessage) para que a janela de agrupamento de 30 min
    // seja respeitada — o cliente pode estar digitando várias mensagens seguidas antes de parar.
    // upsertSession é chamado AQUI para que na próxima mensagem session já exista e
    // a saudação não seja enviada de novo.
    // Triagem antes da abordagem de lead (regra de 08/12): a Iara lê a primeira mensagem e entende o contexto
    // antes de tratar o contato como lead. Quem fala de processo que já existe, chama por outro nome ou traz
    // assunto fora do escritório não recebe a abertura de lead: vai para o Dr. Wesley.
    let candidatoALead = false, avisoSemFrase = false, vereditoPrimeiro: import('../vendas/triagemLead').VereditoLead | null = null;
    if (!session && !temHistoricoAnterior(phone) && posicaoVendas() !== 'desligada') {
      const fichaInicial = await fichaDoCRM(phone).catch(() => null);
      const fichaDeVendas = ehDaFuncaoVendas(fichaInicial);
      const fraseAnuncioAqui = /\bvi (o|seu|um|esse|este|a) (anuncio|propaganda|publicacao|video)\b|\bpelo anuncio\b|\bno anuncio\b/.test(String(textBody || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase());
      avisoSemFrase = veioDeAnuncioHaPouco(phone) && !fraseAnuncioAqui && !fichaDeVendas;
      candidatoALead = veioDeAnuncioHaPouco(phone) || fichaDeVendas || fraseAnuncioAqui;
      if (candidatoALead) {
        const { avaliarLeadNovo } = await import('../vendas/triagemLead');
        vereditoPrimeiro = await avaliarLeadNovo(phone, textBody, { origemConfirmada: true });
        console.log(`[triagem-lead] ${phone}: ${vereditoPrimeiro.lead ? 'LEAD' : 'não é lead'} (${vereditoPrimeiro.motivo})`);
      }
    }
    if (!session && temHistoricoAnterior(phone)) {
      upsertSession(phone, { name: waName || phone, status: 'ativo' });
    } else if (!session && candidatoALead && vereditoPrimeiro && !vereditoPrimeiro.lead && vereditoPrimeiro.encaminhar) {
      upsertSession(phone, { name: waName || phone, status: 'ativo' });
      await naoEhLead(phone, vereditoPrimeiro.motivo, textBody, io, waName);
      return;
    } else if (!session && candidatoALead && vereditoPrimeiro?.lead) {
      // Lead em primeiro contato: NÃO recebe a saudação de secretária ("vou repassar ao Dr. Wesley").
      // Segue direto para a função Vendas, que faz a abordagem de lead pelo roteiro do produto (caso de 04/12).
      upsertSession(phone, { name: waName || phone, status: 'ativo' });
      // Origem pelo dado do anúncio, sem a frase pronta: agora (depois de lida a mensagem) entra no CRM como lead de anúncio
      if (avisoSemFrase && process.env.CRM_URL && process.env.CRM_API_KEY) {
        await fetch(process.env.CRM_URL.replace(/\/$/, '') + '/api/anuncio/registrar', { method: 'POST', headers: { 'x-api-key': process.env.CRM_API_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ telefone: phone.replace(/\D/g, ''), texto: 'Vi o anúncio. (Mensagem do contato: ' + String(textBody).slice(0, 200) + ')' }), signal: AbortSignal.timeout(15000) }).catch(err => console.error('[anuncio] aviso ao CRM falhou:', (err as Error).message));
      }
      console.log(`[orchestrator] lead em primeiro contato (${phone}): sem saudação de secretária, segue para Vendas`);
    } else if (!session) {
      upsertSession(phone, { name: waName || phone, status: 'ativo' });
      // "Demais contatos (secretária)" desligado: contato novo que não é lead fica só registrado, sem a recepção
      // (reauditoria de 09/12: a recepção saía para contatos novos mesmo com a chave desligada).
      if (!secretariaLigada()) { console.log(`[orchestrator] Secretária desligada — primeiro contato de ${phone} só registrado`); return; }
      // Tenta detectar o assunto: primeiro por regex (rápido), depois por IA se ambíguo.
      // Só pergunta ao cliente quando nenhuma das análises consegue identificar o tema.
      const assuntoDetectado = primeiraMessagemComAssunto(textBody) || await detectarAssuntoComIA(textBody);
      // Recepção com variações (regra permanente de 04/12): saudação do período, acolhimento, paciência e prioridade.
      // Advogado ou escritório da parte contrária recebe a recepção própria (o cliente será consultado).
      const rec = await import('../recepcao');
      const saudacao = rec.ehColegaDaParteContraria(textBody) ? rec.recepcaoColega(waName)
        : rec.recepcaoGeral(genero, !!assuntoDetectado, waName);
      await deliverOrQueue(phone, saudacao, 'saudação inicial', io, waName);
      registrarTipoEnviado(phone, 'saudacao');
      return;
    }

    // Leads (função Vendas ligada ou em treino) são atendidos 24 h: sem aviso de ausência (4.5)
    const fichaLead = posicaoVendas() !== 'desligada' ? await fichaDoCRM(phone).catch(() => null) : null;
    const ehLeadVendas = posicaoVendas() !== 'desligada' && (ehDaFuncaoVendas(fichaLead) ||
      /\bvi (o|seu|um|esse|este|a) (anuncio|propaganda|publicacao|video)\b|\bpelo anuncio\b|\bno anuncio\b/.test(String(textBody || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()));
    // Lead com Vendas em Treino (ou fora do escopo do Ativo): nenhum texto sai sozinho, nem os fixos
    // (pedido de falar com o advogado, "é robô?", PIX, e-mail). Antes esses saíam direto (revisão de 09/12).
    const leadSoComAprovacao = ehLeadVendas && posicaoParaLead(phone, (fichaLead?.produto as any) || null) !== 'ligada';
    // Secretária desligada (4.4): o que não é de Vendas fica só registrado
    if (!ehLeadVendas && !secretariaLigada()) {
      console.log(`[orchestrator] Secretária desligada — ${phone} só registrado`);
      return;
    }

    // 6. Modo ausência (Wesley em férias / feriado)
    const ausenciaMsg = getSetting('ausencia_msg');
    // Lead novo e lead de etiqueta do funil nunca recebem a ausência (pedido de 16/12), mesmo com Vendas desligada
    // ou sem a ficha contar como Vendas ainda: seguem no atendimento normal.
    let leadSemAusencia = ehLeadVendas;
    if (!ehLeadVendas && (ausenciaMsg || !isWithinBusinessHours())) {
      const { motivoSemAusencia } = await import('./ausenciaLead');
      const fichaAus = fichaLead ?? await fichaDoCRM(phone).catch(() => null);
      const motivo = motivoSemAusencia(phone, fichaAus);
      if (motivo) { leadSemAusencia = true; console.log(`[ausencia] ${phone} sem aviso de ausência — ${motivo}`); }
    }
    if (ausenciaMsg && !leadSemAusencia) {
      // No máximo uma vez por dia por contato: antes, cada bloco de mensagens
      // do cliente recebia a mesma mensagem de férias de novo
      if (!jaEnviouTipo(phone, 'ausencia_ferias', 24)) {
        const enviado = await deliverOrQueue(phone, ausenciaMsg, 'ausência / férias', io, waName);
        if (enviado) registrarTipoEnviado(phone, 'ausencia_ferias');
      }
      // Em férias, o aviso vem junto da informação: pedido informativo segue sendo respondido (4.16)
      if (!(await pedidoInformativo(textBody))) return;
    }

    // 7. Aviso de ausência: só quando REALMENTE fora do horário comercial (08:30-17h, seg-sex).
    // No máximo 1x por dia por contato. Entre 22h-7h (fora da janela de ausência) fica
    // pendente e é entregue automaticamente quando ela reabrir às 7h (cron ausencia.ts).
    // Fora do horário, pedido só informativo (andamento, documento, dados do escritório, dúvida
    // frequente) é respondido normalmente; o resto recebe o aviso de ausência (4.16)
    const foraDoHorario = !leadSemAusencia && !ausenciaMsg && !isWithinBusinessHours() && !wesleyAtendendoAgora(phone);
    if (foraDoHorario && await pedidoInformativo(textBody)) {
      console.log(`[orchestrator] fora do horário, pedido informativo de ${phone} — responde normalmente`);
    } else if (foraDoHorario) {
      const hojeStr = new Date().toLocaleDateString('sv-SE', { timeZone: process.env.TZ_APP || 'America/Sao_Paulo' });
      const avisoAusencia = getAusenciaNotice(phone);
      if (avisoAusencia?.sent_date !== hojeStr) {
        if (isWithinAusenciaWindow()) {
          // Reivindica ANTES de enviar: se outra mensagem do mesmo contato estiver
          // sendo processada ao mesmo tempo, só uma delas ganha o direito de enviar
          if (reivindicarAusencia(phone, hojeStr)) {
            try {
              const r = await sendMessage(phone, texto('ausencia.fora_horario', MSG_FORA_HORARIO));
              if (saiu(r)) {
                saveMessage(phone, 'iara', texto('ausencia.fora_horario', MSG_FORA_HORARIO));
                io?.emit('message', { phone, role: 'iara', body: texto('ausencia.fora_horario', MSG_FORA_HORARIO), timestamp: Date.now() });
              } else {
                liberarAusencia(phone); // não saiu (pausa/calibragem): não conta como enviado
              }
            } catch (err) {
              liberarAusencia(phone);
              throw err;
            }
          }
        } else {
          marcarAusenciaPendente(phone);
        }
      }
      // Fora do horário: não gera resposta de IA além do aviso de ausência
      return;
    }

    // 8. Detecta urgência
    // Palavra inteira: "presa" dentro de "empresa" disparava urgência falsa. "mandado" só como mandado judicial
    // ("foi mandado embora" disparou urgência falsa em 09/12).
    const isUrgent = /(?<![\p{L}])(urgente|urgência|preso|presa|mandado de (?:prisão|busca|penhora|despejo|intimação|citação|reintegração)|busca e apreensão|acidente|socorro|emergência)(?![\p{L}])/iu.test(textBody);
    if (isUrgent) {
      io?.emit('urgent_alert', { phone, body: textBody, timestamp: Date.now() });
    }
    // Lead de Vendas: o alerta sai, mas a resposta é a da conversa (09/12: o lead que falava de testemunha
    // recebeu o texto fixo de urgência em vez de uma resposta ao que disse)
    if (isUrgent && !ehLeadVendas) {
      await deliverOrQueue(phone, texto('fixa.urgencia', MSG_URGENCIA_AGUARDAR), 'urgência', io, waName);
      return;
    }

    // 9. Detecta reclamação e alerta Wesley com prioridade
    const isReclamacao = RECLAMACAO_KEYWORDS.some(k => textBody.toLowerCase().includes(k)) || contemDaLista('reclamacao', textBody);
    if (isReclamacao) {
      io?.emit('alert', {
        phone,
        type: 'RECLAMAÇÃO',
        message: `⚠️ Cliente insatisfeito: ${session?.name || phone} — "${textBody.slice(0, 80)}..."`,
        priority: 'high',
      });
    }

    // 10. Encerramento — cliente não está aguardando resposta
    if (!saudacaoDeChegada && isEncerramento(textBody)) {
      console.log(`[orchestrator] encerramento detectado — sem resposta para ${phone}: "${textBody}"`);
      return;
    }

    // 11. Lookup de identidade (antes das checagens que usam contact?.name)
    const sheetsContact = await lookupSheets(phone);
    const trelloContact = sheetsContact ? null : await lookupTrello(phone);
    const contact = sheetsContact || trelloContact;

    const instrPend = await import('../followup/pendencias').then(m => m.instrucao(phone)).catch(() => null);
    const instrFin = await import('../financeiro/cobranca').then(m => m.instrucao(phone)).catch(() => null);
    const customInstruction = [getContactInstruction(phone), instrPend, instrFin].filter(Boolean).join('\n\n') || getContactInstruction(phone);

    // 12. Detecta recusa à secretária / pedido para falar com advogado
    const recusaSecretaria = /(não\s+quero|recuso|não\s+aceito).*(secretár|robô|bot|ia\b|inteligência)/i.test(textBody);
    // "dr" casava dentro de outras palavras ("quadro", "pedra"); agora só a palavra inteira (15/12)
    const pedidoAdvogado = /(falar|fala|quero|preciso|chama|passa)\b.*\b(advogado|doutor|dr\.?|wesley)\b/i.test(textBody);

    if (recusaSecretaria || pedidoAdvogado) {
      const msgResposta = recusaSecretaria ? MSG_RECUSA_SECRETARIA(genero) : texto('fixa.pedir_advogado', MSG_PEDIR_ADVOGADO);
      io?.emit('alert', {
        phone,
        type: 'pedido_advogado',
        message: `${contact?.name || phone} ${recusaSecretaria ? 'recusou a secretária e' : ''} pediu para falar com o Dr. Wesley`,
      });
      await deliverOrQueue(phone, msgResposta, 'pedido_advogado', io, contact?.name, leadSoComAprovacao);
      return;
    }

    // 12b. E-mail e PIX: resposta fixa (não gerada por IA) para nunca inventar/errar o dado.
    // Apenas dispara quando a mensagem pede explicitamente o dado — mencionar a palavra "email"
    // num contexto jurídico/narrativo (ex: "foi direcionado para o email dele") não deve acionar.
    // Só dispara quando o cliente está claramente pedindo o dado do escritório.
    // Menções contextuais ("paguei via pix", "enviei e-mail para ele", "o processo
    // foi por e-mail") NÃO devem acionar — o verbo/pronome precisa indicar pedido
    // direto ao escritório ("qual o seu pix", "me passa o email de vocês", etc.)
    // 12a. "Você é robô?" — nunca nega ser assistente virtual (4.3). Resposta fixa.
    if (PERGUNTA_ROBO.test(textBody) && !jaEnviouTipo(phone, 'assistente_virtual', 24)) {
      registrarTipoEnviado(phone, 'assistente_virtual');
      await deliverOrQueue(phone, texto('fixa.assistente_virtual', MSG_ASSISTENTE_VIRTUAL_PADRAO), 'pergunta_assistente_virtual', io, contact?.name, leadSoComAprovacao);
      return;
    }

    const pedidoPix = PEDIDO_PIX.test(textBody) || contemDaLista('pix', textBody);
    const pedidoEmail = !pedidoPix && (PEDIDO_EMAIL.test(textBody) || contemDaLista('email', textBody));
    if (pedidoPix || pedidoEmail) {
      await deliverOrQueue(phone, pedidoPix ? texto('fixa.pix', MSG_PIX) : texto('fixa.email', MSG_EMAIL), pedidoPix ? 'pedido_pix' : 'pedido_email', io, contact?.name, leadSoComAprovacao, { contexto: 'literal' });
      return;
    }

    // Histórico da conversa (últimos 30 dias), usado tanto na classificação quanto na resposta,
    // para não perder o contexto do que já foi dito
    const historicoConversa = getHistory(phone, 30).map((m: any) => ({ role: m.role, body: m.body }));
    // Memória do contato para as respostas da Secretária (regra absoluta de 16/12), lida uma vez só quando precisar
    let memoriaSec: string | null | undefined;
    const memSec = async () => memoriaSec !== undefined ? memoriaSec : (memoriaSec = await memoriaDoContato(phone, await fichaDoCRM(phone).catch(() => null)).catch(() => null));

    // 13. Classificação via Claude Haiku
    const classification = await classifyContact({
      phone,
      found: !!contact,
      name: contact?.name,
      processes: contact?.processes,
      messageText: textBody,
      customInstruction,
      historico: historicoConversa,
    });

    // Nome de exibição no painel: replica o que aparece no WhatsApp.
    // Prioridade: nome do WhatsApp (fresco a cada mensagem, é o que o cliente vê salvo/pushname) >
    // nome de sessão já validado anteriormente > nome de lookup (Trello/Sheets) só se parecer nome de pessoa >
    // número do telefone (nunca o título de um card do Trello)
    const lookupName = (contact as any)?.displayName || contact?.name || '';
    // Nome dito na conversa ("meu nome é…", "aqui é o…", "sou a…") quando ainda não há nome
    const nomeDito = nomeNaMensagem(textBody);
    const candidatos = [waName, session?.name, lookupName, nomeDito];
    // Nome escrito à mão no painel fica; nos demais casos, o primeiro candidato que é nome de gente (não número)
    const nomesMod = await import('../contatos/nomes');
    const displayName = (nomesMod.nomeFixo(phone) && session?.name) || candidatos.find(n => isLikelyPersonName(n || '') && nomesMod.ehNome(n)) || phone;

    upsertSession(phone, {
      name: displayName,
      type: classification.type,
      status: 'ativo',
    });

    io?.emit('session_update', {
      phone,
      name: displayName,
      type: classification.type,
      processes: contact?.processes,
      timestamp: Date.now(),
    });

    // Refina gênero com o nome obtido no lookup (mais preciso que só a sessão)
    const generoFinal: Genero = await detectarGeneroComIA(phone, textBody, displayName, session?.genero);

    let draft = '';
    // Texto fixo da Secretária (não escrito lendo a conversa): passa pela leitura do caso no envio (15/12)
    let draftFixo = false;
    let context = '';

    // Função Vendas (4.4): leads seguem o funil com o POP do produto e a ficha do CRM.
    // Em TREINO nada vai ao lead: rascunho para aprovação, sem efeitos colaterais.
    let posVendas = posicaoVendas();
    if (posVendas !== 'desligada') {
      const ficha = await fichaDoCRM(phone);
      const peloAnuncio = /\bvi (o|seu|um|esse|este|a) (anuncio|propaganda|publicacao|video)\b|\bpelo anuncio\b|\bno anuncio\b/.test(String(textBody || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()) && ficha?.etapa?.codigo !== '11';
      vendas: if (ehDaFuncaoVendas(ficha, classification.type) || peloAnuncio) {
        // Primeira mensagem ao lead: a abertura é texto fixo, então sai NA HORA, sem esperar a IA redigir.
        // A IA roda em seguida só para registrar na ficha (produto, triagem), sem enviar outra mensagem.
        // Abertura fixa SÓ para lead novo na primeira mensagem (regra de 07/12): quem já conversou com o escritório
        // em qualquer direção, tem histórico no CRM ou já recebeu a abertura alguma vez nunca mais a recebe.
        const recA = await import('../recepcao');
        const semAbertura = recA.motivoSemAberturaDeLead(phone, {
          sessaoCriadaEm: session?.created_at ?? null, ficha: ficha as any,
          clienteConhecido: !!(contact && (contact as any).processes?.length),
        });
        if (semAbertura) console.log(`[vendas] ${phone} sem abertura de lead: ${semAbertura}`);
        // Antes da abertura, a Iara lê a mensagem (regra de 08/12). Não é lead: sem abertura e sem roteiro de Vendas.
        if (!semAbertura) {
          const { avaliarLeadNovo } = await import('../vendas/triagemLead');
          const cadastradoPeloEscritorio = !!(ficha?.etapa?.codigo && !(ficha?.origem && /^ADS/i.test(ficha.origem)));
          const v = await avaliarLeadNovo(phone, textBody, { origemConfirmada: peloAnuncio || veioDeAnuncioHaPouco(phone) || !!(ficha?.origem && /^ADS/i.test(ficha.origem)),
            tipoClassificacao: classification.type, cadastradoPeloEscritorio });
          if (!v.lead) {
            console.log(`[triagem-lead] ${phone}: não é lead, sem abertura (${v.motivo})`);
            if (v.encaminhar) { await naoEhLead(phone, v.motivo, textBody, io, displayName); return; }
            break vendas;
          }
        }
        let aberturaJaEnviada = false;
        if (posicaoParaLead(phone, (ficha?.produto as any) || null) === 'ligada' && !semAbertura) {
          setSetting('lead_sem_cabecalho:' + phone.replace(/\D/g, ''), '1');
          recA.marcarAberturaDeLead(phone); // marca ANTES de enviar: nunca sai duas vezes
          const abertura = recA.recepcaoLead(generoFinal, displayName, ficha?.produto || ficha?.origem || null);
          await deliverOrQueue(phone, abertura, JSON.stringify({ funcao: 'vendas', modo: posVendas, regra: 'abertura de lead' }), io, displayName, false, { contexto: 'literal', rotulo: 'abertura de lead (triagem leu a 1ª mensagem)' });
          aberturaJaEnviada = true;
        }
        const rv0 = await redigirVendas(phone, textBody, historicoConversa, generoFinal);
        const rv = rv0 ? await revisar(rv0, historicoConversa.concat([{ role: 'client', body: textBody }]), ficha?.etapa?.codigo || null) : null;
        if (rv) {
          posVendas = posicaoParaLead(phone, rv.produto);
          // Leitura do caso (15/12): quem conduz a conversa e a que o cliente está respondendo
          const histComCliente = historicoConversa.concat([{ role: 'client', body: textBody }]);
          const ctxMod = await import('../responder/contexto');
          const quadro = ctxMod.quadroDaConversa(histComCliente);
          // Regra do Dr. Wesley de 14/12 (caso Leonir): quando a Iara não entendeu de que caso se trata, em vez de
          // mandar o rascunho em dúvida para a fila ela diz que não entendeu e pergunta com o texto dele (uma vez por
          // conversa). Assunto sensível continua indo para ele.
          if (!aberturaJaEnviada && rv.assuntoIndefinido && !rv.revisao?.sensivel && !rv.silencio) {
            const esp = await import('../vendas/esperaAprovacao');
            // Quem disse que não é produtor rural não recebe a pergunta (caso 45 9801-4989, 14/12): fica a resposta
            // "fora do público" que a IA redigiu (encerramento com a oferta dos serviços do escritório)
            const naoProdutor = rv.naoProdutor || esp.disseQueNaoEhProdutor(textBody);
            if (naoProdutor) console.log(`[vendas] ${phone}: disse que não é produtor rural — sem pergunta de esclarecimento`);
            if (semAbertura && !naoProdutor && esp.podeEsclarecer(phone, historicoConversa)) {
              // Caso 5519999620759 (15/12): ele tinha acabado de explicar (carro financiado no nome dele) e recebeu a lista
              // Proagro/seguro/dívida/juros. A frase pronta só vale para quem não contou nada; quem contou recebe a
              // pergunta de esclarecimento que a Iara escreveu em cima do que ele disse.
              const ultimoEscritorio = histComCliente.map(m => m.role).lastIndexOf('iara') > histComCliente.map(m => m.role).lastIndexOf('wesley') ? histComCliente.map(m => m.role).lastIndexOf('iara') : histComCliente.map(m => m.role).lastIndexOf('wesley');
              // Com memória do contato (16/12) o caso já é conhecido: a pergunta pronta não cabe, vale a da Iara
              const contou = !!rv.memoria || ctxMod.contatoContouAlgo(histComCliente.slice(Math.max(0, ultimoEscritorio - 6)).filter(m => m.role === 'client').map(m => m.body));
              if (!contou || !rv.mensagem.trim()) rv.mensagem = esp.PERGUNTA_ESCLARECIMENTO;
              rv.certeza = 'alta'; rv.incompleto = false; rv.faltamEssenciais = []; rv.faltamEstrelas = [];
              if (rv.revisao) { rv.revisao.graves = []; rv.revisao.repetida = false; }
              rv.regra = 'pergunta de esclarecimento (14/12)';
              if (posVendas !== 'treino') esp.registrarEsclarecimento(phone);
              console.log(`[vendas] ${phone}: assunto não identificado — pergunta de esclarecimento`);
            }
          }
          // Regra do Dr. Wesley de 14/12 (caso Leonir): caso que exige o Dr. Wesley. Uma vez por conversa, fora da 1ª
          // mensagem e sem assunto sensível: sai a frase dele + a pergunta da cidade; a análise fica na fila e no CRM.
          const encMod = await import('../vendas/encaminhar');
          const comWesley = encMod.falandoComWesley(textBody, historicoConversa);
          const encaminhar = !aberturaJaEnviada && !!semAbertura && !!rv.exigeWesley && rv.regra !== 'pergunta de esclarecimento (14/12)'
            && !rv.revisao?.sensivel && !rv.silencio && !encMod.jaEncaminhou(phone, historicoConversa)
            // Conversa que o próprio Dr. Wesley está conduzindo (caso Leandro, 15/12): "vou pedir pra ele entrar em contato" não cabe
            && quadro.conduz !== 'wesley'
            // Decisão do Dr. Wesley de 16/12 (Arnoldo e Evandro): só quando imprescindível e quando não estão falando com ele
            && !comWesley && encMod.encaminharImprescindivel(rv.produto);
          const ctxVendas = JSON.stringify({
            funcao: 'vendas', modo: posVendas, produto: rv.produto, etapaAtual: ficha?.etapa?.codigo || null,
            etapaSugerida: rv.etapaSugerida, proximoPasso: rv.proximoPasso, regra: rv.regra, mensagemCliente: textBody.slice(0, 500),
            provasAceitas: !!rv.provasAceitas, revisao: rv.revisao || null,
          });
          // Rascunho também na ficha do CRM; perfil e nota em segundo plano (não essencial)
          registrarNaFicha(phone, { tipo: 'rascunho_iara', titulo: 'Rascunho da Iara (' + (posVendas === 'treino' ? 'treino' : 'Vendas') + ')' + (rv.etapaSugerida ? ' · etapa sugerida ' + rv.etapaSugerida : ''),
            detalhe: rv.mensagem + (rv.revisao && rv.revisao.problemas.length ? '\n\nRevisor: ' + rv.revisao.problemas.join(' | ') : ''), meta: { regra: rv.regra, produto: rv.produto } }).catch(() => {});
          atualizarPerfilENota(phone, historicoConversa.concat([{ role: 'client', body: textBody }]), ficha).catch(() => {});
          // Assunto sensível (4.9): vai para "Aguardando você" no CRM com a frase que gerou o alerta
          if (rv.revisao?.sensivel) registrarNaFicha(phone, { tipo: 'tarefa', tarefa: { tipo: 'assunto_sensivel', titulo: 'Assunto sensível na conversa', prazoDiasUteis: 1, detalhe: rv.revisao.sensivel } }).catch(() => {});
          // Regra do Dr. Wesley (09/12): com Vendas ligada, só vai para aprovação o que a Iara não tem certeza
          // elevada (não entendeu, ficou em dúvida, fala do conteúdo de documento, assunto sensível, erro que o
          // revisor não resolve). O resto sai direto, sem rascunho. Em Treino tudo continua indo para aprovação.
          // Travas viram aviso (15/12): o que a conferência do código aponta faz a Iara reler a conversa e reescrever uma
          // vez, em vez de a resposta dela ir para a fila e o lead receber uma frase pronta sorteada (casos Leandro e Marcio).
          // Caso 46 9983-4399 (16/12): a reescrita não sabia qual era a próxima ★ e inventou outra pergunta, que a trava leu
          // como pedido de documento; o lead novo ficou com a espera. Agora a reescrita recebe a pergunta obrigatória que falta.
          const proxima = perguntaQueFalta(rv.faltamEstrelas, rv.faltamEssenciais);
          const perguntou = ctxMod.clientePerguntou(textBody);
          if (!aberturaJaEnviada && semAbertura && !rv.silencio && !encaminhar && rv.regra !== 'pergunta de esclarecimento (14/12)') {
            const avisos: string[] = [];
            if (pulouEssenciais(rv.mensagem, rv.faltamEssenciais)) avisos.push('a mensagem pede documento ou ligação, mas pela leitura automática ainda falta perguntar: ' + (rv.faltamEssenciais || []).join(', '));
            else if (pulouEstrelas(rv.mensagem, rv.faltamEstrelas)) avisos.push('a mensagem pede documento ou ligação, mas falta pergunta obrigatória do roteiro: ' + (rv.faltamEstrelas || []).join('; '));
            if (rv.revisao?.avisoRevisor) avisos.push(rv.revisao.avisoRevisor + ': diga só o que é novo');
            avisos.push(...ctxMod.ritmoDeRobo(rv.mensagem, histComCliente));
            // Caso Leandro (16/12): ele perguntou como mandar os papéis e recebeu só a pergunta da safra. Pergunta dele vem primeiro.
            if (avisos.length && perguntou) avisos.push('ele perguntou ou pediu algo na última mensagem: comece respondendo a isso (se ele quer saber como mandar documento, explique); depois, se ainda faltar, a pergunta obrigatória');
            if (avisos.length) {
              const nova = await reescreverPorAvisos(rv, histComCliente, avisos, proxima);
              if (nova) {
                console.log(`[vendas] ${phone}: reescrita depois da conferência (${avisos.join(' | ').slice(0, 300)})`);
                rv.mensagem = nova;
                if (rv.revisao) rv.revisao.avisoRevisor = null;
              }
            }
            // Ainda pulou a pergunta obrigatória (16/12): não vai para a fila por isso. Sai a pergunta do roteiro, com o
            // texto do Dr. Wesley. A fila e a espera ficam para dúvida real (regra de 09/12).
            // Regra absoluta de 16/12: a pergunta pronta nunca sai por cima de uma pergunta dele. Se ele perguntou algo e
            // a reescrita respondeu e ainda pergunta o que falta, a mensagem sai; sem pergunta no fim, vai para a fila.
            if (proxima && (pulouEssenciais(rv.mensagem, rv.faltamEssenciais) || pulouEstrelas(rv.mensagem, rv.faltamEstrelas))) {
              if (perguntou && /\?/.test(rv.mensagem)) {
                console.log(`[vendas] ${phone}: ele perguntou algo; sai a resposta da Iara, que responde e faz a pergunta que falta`);
                rv.faltamEstrelas = []; rv.faltamEssenciais = [];
              } else if (!perguntou) {
                console.log(`[vendas] ${phone}: ainda pulava a pergunta obrigatória — sai a pergunta do roteiro: ${proxima}`);
                rv.mensagem = proxima;
              } else console.log(`[vendas] ${phone}: ele perguntou algo e a reescrita não fez a pergunta que falta — para aprovação`);
            }
          }
          const motivosIncerteza: string[] = [];
          if (rv.incompleto) motivosIncerteza.push('rascunho incompleto');
          if (rv.certeza !== 'alta') motivosIncerteza.push('Iara sem certeza: ' + (rv.motivoCerteza || '?'));
          if (rv.revisao?.sensivel) motivosIncerteza.push('assunto sensível');
          if (rv.revisao?.graves?.length) motivosIncerteza.push('revisor: ' + rv.revisao.graves.join(' | '));
          // Regra de 13/12 (caso Mauro): sem perguntar lavoura, safra e ano quando faltam, o texto não sai sozinho.
          // Desde 16/12 só chega aqui quando não há pergunta do roteiro para pôr no lugar (sem roteiro, ou 1ª mensagem).
          if (pulouEssenciais(rv.mensagem, rv.faltamEssenciais)) motivosIncerteza.push('pulou a entrevista: falta ' + (rv.faltamEssenciais || []).join(', '));
          else if (pulouEstrelas(rv.mensagem, rv.faltamEstrelas)) motivosIncerteza.push('pulou pergunta obrigatória do roteiro: falta ' + (rv.faltamEstrelas || []).join('; '));
          // Regra de 14/12 (caso Helio): lead frio faz as perguntas curtas antes; pergunta + oferta juntas não sai sozinha
          if (juntouPerguntaComEncerramento(rv.mensagem)) motivosIncerteza.push('juntou pergunta da entrevista com a oferta de serviços');
          const precisaOlhar = motivosIncerteza.length > 0;
          // Lead: sem cabeçalho "Iara - Secretária"; 1ª mensagem com a abertura curta de lead (assunto, meia linha de
          // apresentação e uma pergunta); nas seguintes, só o cumprimento do dia antes do texto da Iara
          setSetting('lead_sem_cabecalho:' + phone.replace(/\D/g, ''), '1');
          const recLead = await import('../recepcao');
          const primeiraAoLead = !aberturaJaEnviada && !semAbertura;
          if (primeiraAoLead && posVendas !== 'treino') recLead.marcarAberturaDeLead(phone);
          const msgLead = primeiraAoLead
            ? recLead.recepcaoLead(generoFinal, displayName, rv.produto || ficha?.origem || null)
            : recLead.comAberturaDoDia(phone, rv.mensagem, displayName, { lead: true });
          // A abertura de lead é texto fixo: não depende do revisor (só vai para aprovação em treino)
          // Caso 555596446252 (16/12, 8h17): o Dr. Wesley começou a escrever enquanto a Iara redigia ("escrevi errado",
          // "no caso é proagro") e a frase de espera dela saiu 10 s depois, por cima dele. Mesma regra do caminho da
          // Secretária: re-checa logo antes de enviar; se ele escreveu, a conversa é dele e nada sai (nem rascunho).
          if (!aberturaJaEnviada && !calibrando && !ordemDeResponder && (wesleyFalouPorUltimo(phone) || houveRespostaDeWesley(MINUTOS_ATIVIDADE_WESLEY, phone))) {
            console.log(`[vendas] rascunho pronto mas o Dr. Wesley escreveu durante a redação — nada sai para ${phone}`);
          } else if (!aberturaJaEnviada && !primeiraAoLead && devolverParaJanela(phone, textBody)) {
            // Chegou mensagem nova enquanto a Iara redigia: nada sai agora; o bloco volta para a janela e a
            // resposta única sai quando ele parar, levando tudo em conta (caso de 10/12)
            console.log(`[vendas] ${phone} escreveu de novo durante a redação — resposta adiada para juntar tudo`);
          } else if (aberturaJaEnviada) {
            console.log(`[vendas] abertura de lead já enviada a ${phone}; ficha atualizada`);
          } else if (comWesley && rv.exigeWesley && !rv.silencio && !primeiraAoLead) {
            // Falando direto com o Dr. Wesley sobre algo que é dele (16/12): a Iara não entra na conversa. Nada sai (nem frase de
            // espera); a resposta sugerida fica na fila para ele, com aviso no painel.
            savePendingApproval(phone, rv.mensagem, JSON.stringify({ ...JSON.parse(ctxVendas), motivoAprovacao: ['o contato está falando direto com o Dr. Wesley'] }));
            io?.emit('alert', { phone, type: 'falando_com_wesley', message: `${displayName || phone} está falando com o senhor: a Iara não respondeu, sugestão na fila`, priority: 'high' });
            console.log(`[vendas] ${phone}: falando direto com o Dr. Wesley — nada sai, sugestão para aprovação`);
          } else if (encaminhar) {
            const motivo = ['caso exige o Dr. Wesley'].concat(motivosIncerteza);
            await encaminharAoWesley(phone, generoFinal, displayName, io, posVendas, {
              analise: motivosIncerteza.length ? rv.mensagem : undefined, ctx: JSON.stringify({ ...JSON.parse(ctxVendas), motivoAprovacao: motivo }), detalhe: (rv.motivoCerteza || '') + ' · última mensagem: ' + textBody.slice(0, 300),
            });
          } else if (!primeiraAoLead && rv.silencio) {
            // Só chegaram mais arquivos do mesmo tipo, já confirmados, sem pergunta nem dado novo: não manda
            // outro "recebi" e não vira rascunho (regra de 09/12: texto que só repete não sai nem fica na fila)
            console.log(`[vendas] ${phone}: nada novo a dizer (${rv.motivoCerteza || 'mais arquivos já confirmados'}) — nada enviado, sem rascunho`);
          } else if (posVendas !== 'treino' && !primeiraAoLead && rv.revisao?.repetida) {
            // Só repetiria o que já foi dito: não envia e não vira rascunho (caso Roberto, 09/12)
            console.log(`[vendas] ${phone}: resposta repetiria mensagem já enviada — nada enviado, sem rascunho`);
          } else if (posVendas === 'treino' || (!primeiraAoLead && precisaOlhar)) {
            // Pedido do Dr. Wesley (13/12): o lead não fica sem resposta enquanto o rascunho espera a aprovação dele.
            // Com Vendas ligada sai na hora uma frase de espera (textos dele), no máximo uma a cada 3 h por contato.
            // Em Treino nada sai sozinho, então não há frase de espera. A frase leva o cumprimento do dia; o rascunho
            // que fica na fila vai sem ele, para o cumprimento não chegar depois da frase.
            let rascunhoDaFila = msgLead;
            if (posVendas !== 'treino' && !modoCalibragem() && process.env.MODO_TREINO !== 'true') {
              try {
                const esp = await import('../vendas/esperaAprovacao');
                const porLinha = await (await import('../config/linhas')).exigeAprovacaoPorLinha(phone).catch(() => true);
                if (!porLinha && esp.podeMandarEspera(phone)) {
                  const motivo = motivosIncerteza.join('; ');
                  // Áudio: pelo tipo da mensagem que chegou (antes procurava a palavra "áudio" no motivo da trava)
                  const veioAudio = Date.now() - Number(getSetting('ultimo_audio_em:' + phone.replace(/\D/g, '')) || 0) < 10 * 60000;
                  // Regra de 15/12: a espera é escrita pela Iara lendo a conversa. A frase pronta dele só quando ela não
                  // veio; e mesmo aí passa pela leitura do caso no envio, que adapta ou segura.
                  const daConversa = rv.mensagemEspera && !ctxMod.ritmoDeRobo(rv.mensagemEspera, histComCliente).length ? rv.mensagemEspera : null;
                  const tipo = daConversa ? 'pelo contexto' : esp.tipoDeEspera(textBody, motivo, veioAudio);
                  const frase = daConversa || esp.fraseDeEspera(phone, tipo as any, veioAudio, textBody);
                  if (daConversa) ctxMod.registrarEscritoPeloContexto(phone, daConversa);
                  const fraseComDia = recLead.comAberturaDoDia(phone, frase, displayName, { lead: true });
                  const saiu = await deliverOrQueue(phone, fraseComDia, JSON.stringify({ funcao: 'vendas', modo: posVendas, regra: 'frase de espera (' + tipo + ')' }), io, displayName);
                  if (saiu) {
                    esp.registrarEspera(phone, frase);
                    rascunhoDaFila = rv.mensagem;
                    console.log(`[vendas] frase de espera (${tipo}) enviada a ${phone} enquanto o rascunho aguarda aprovação`);
                  }
                }
              } catch (err) { console.error('[vendas] frase de espera:', (err as Error).message); }
            }
            // O rascunho novo já leva em conta as mensagens anteriores: substitui o rascunho de Vendas que ainda
            // esperava aprovação para este contato, em vez de acumular textos parecidos na fila
            const ctxFila = posVendas === 'treino' ? ctxVendas : JSON.stringify({ ...JSON.parse(ctxVendas), motivoAprovacao: motivosIncerteza });
            const id = savePendingApproval(phone, rascunhoDaFila, ctxFila);
            for (const velho of substituirRascunhosDeVendas(phone, Number(id))) io?.emit('approval_sent', { id: velho, phone, substituido: true });
            io?.emit('pending_approval', { id, phone, draft: rascunhoDaFila, context: ctxFila, timestamp: Date.now(), nome: displayName, tipo_contato: 'LEAD (Vendas)' });
            console.log(`[vendas] rascunho para aprovação (${posVendas === 'treino' ? 'treino' : motivosIncerteza.join('; ')}) — ${phone} (${rv.produto || 'produto ?'} · ${rv.regra || '-'})`);
          } else {
            if (!primeiraAoLead) ctxMod.registrarEscritoPeloContexto(phone, rv.mensagem);
            // Abertura de lead novo: texto fixo dele, já decidido pela triagem que leu a 1ª mensagem (regra de 08/12)
            const saiuLead = await deliverOrQueue(phone, msgLead, ctxVendas, io, displayName, false, primeiraAoLead ? { contexto: 'literal', rotulo: 'abertura de lead' } : {});
            if (saiuLead && quadro.conduz === 'wesley') io?.emit('alert', { phone, type: 'continuidade_wesley', message: `A Iara respondeu ${displayName} na conversa que o senhor estava conduzindo: "${rv.mensagem.slice(0, 160)}"`, priority: 'normal' });
          }
          return;
        }
        // Sem rascunho de Vendas. Em Treino (ou fora do escopo do Ativo) a resposta da Secretária sairia direto ao
        // lead, sem aprovação: não cai nela; o painel avisa para o Dr. Wesley responder (revisão de 09/12).
        if (posicaoParaLead(phone, (ficha?.produto as any) || null) !== 'ligada') {
          console.error(`[vendas] sem rascunho para ${phone} (Vendas em treino) — nada enviado, avisado no painel`);
          io?.emit('alert', { phone, type: 'vendas_sem_rascunho', message: `A Iara não conseguiu redigir a resposta para o lead ${displayName}. Nada foi enviado: responda pelo painel.`, priority: 'high' });
          return;
        }
        console.error(`[vendas] sem rascunho para ${phone} — segue o fluxo da Secretária`);
      }
    }
    // "Demais contatos (secretária)" desligado: daqui para baixo é atendimento de secretária. Chega aqui o lead
    // sem rascunho de Vendas e o contato que a triagem viu que não é lead; com a chave desligada, só registra
    // (antes esses recebiam a resposta da Secretária mesmo com a chave desligada — revisão de 09/12).
    if (!secretariaLigada()) {
      console.log(`[orchestrator] Secretária desligada — ${phone} só registrado (fora do funil de Vendas)`);
      return;
    }
    // Pausa geral com Vendas em treino: só os rascunhos de leads passam; a Secretária fica parada
    if (soVendasTreino) {
      console.log(`[orchestrator] pausa geral: ${phone} não recebe resposta da Secretária`);
      return;
    }

    switch (classification.type as ClassificationType) {
        case 'PROCESSO_ATIVO': {
          // Extrai dados mencionados em toda a conversa (não só na mensagem atual) para localizar o processo
          const dadosProcesso = extrairDadosProcesso(phone, textBody);
          const nomeMencionado = dadosProcesso.nome;
          const contraParteMencionada = dadosProcesso.contraParte;
          const processoMencionado = dadosProcesso.numero;

          const temNome = !!(contact?.name || nomeMencionado);
          const temContraParte = !!contraParteMencionada;
          const temProcesso = contact?.processes?.length || processoMencionado;
          const temDadosSuficientes = temProcesso || (temNome && temContraParte);

          if (!temDadosSuficientes) {
            // Pedir "contra quem é o processo" no meio de uma conversa que já
            // trata de um caso conhecido soa como se ela não tivesse lido nada.
            // Só manda a frase fixa quando o caso ainda não está em pauta.
            if (await conversaJaTrataDeCaso(phone, textBody)) {
              console.log(`[orchestrator] ${phone} já trata de um caso conhecido — não pede os dados de novo`);
              context = JSON.stringify({
                contact, intent: classification.intent, customInstruction,
                observacao: 'A conversa já trata de um caso específico. NÃO peça de novo contra quem é o processo nem o número — responda ao que o cliente disse agora, usando o histórico.',
              });
              draft = await draftResponse('DESCONHECIDO', textBody, context, generoFinal, historicoConversa, await memSec());
              break;
            }
            // Mensagem fixa (não gerada por IA) para garantir a frase obrigatória exata
            // Já pedimos esses dados a este contato há pouco: insistir a cada
            // mensagem é o que torna o atendimento repetitivo
            if (jaEnviouTipo(phone, 'pedido_dados_caso', 24)) {
              console.log(`[orchestrator] ${phone} — pedido de dados do caso já foi feito, não repete`);
              break;
            }
            draft = MSG_PEDIR_DADOS_PROCESSO(temNome); draftFixo = true;
            context = 'pedido_dados_processo';
            registrarTipoEnviado(phone, 'pedido_dados_caso');
            break;
          }

          let numBusca = processoMencionado || contact?.processes?.[0] || '';
          let trelloCard = numBusca ? await buscarCardTrello(numBusca) : null;

          // Sem número: tenta localizar o caso pelo nome da parte + parte contrária
          if (!trelloCard && temNome && temContraParte) {
            trelloCard = await buscarCardPorNomes(contact?.name || nomeMencionado, contraParteMencionada);
            if (trelloCard) {
              numBusca = (String(trelloCard.name || '') + ' ' + String(trelloCard.desc || '')).match(/\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}/)?.[0] || '';
            }
          }

          // Cliente com processo reconhecido: etiqueta "Clientes Processos ativos" (2.3), no máximo 1 vez por mês
          // Quem cita o número do processo ou os nomes das partes pode ser a parte contrária ou o advogado dela:
          // sem o telefone na planilha, só marca se a conversa mostrar com clareza que é o NOSSO cliente.
          if (trelloCard && !sheetsContact && !jaEnviouTipo(phone, 'etiqueta_cliente_ativo', 24 * 30)) {
            registrarTipoEnviado(phone, 'etiqueta_cliente_ativo');
            papelDoContato(phone, historicoConversa.concat([{ role: 'client', body: textBody }])).then(p => {
              if (p.papel === 'cliente' && p.certeza === 'alta') registrarNaFicha(phone, { tipo: 'etiqueta', nome: 'Clientes Processos ativos', motivo: 'Processo localizado no Trello e conversa de cliente: ' + p.motivo }).catch(() => {});
              else console.log(`[cliente-ativo] ${phone} NÃO marcado: ${p.papel} (${p.certeza}) — ${p.motivo}`);
            }).catch(() => {});
          }
          const djenData = numBusca ? await consultarDjen(numBusca) : null;
          context = JSON.stringify({ contact, djen: djenData, trello: trelloCard, nomeMencionado, contraParteMencionada, customInstruction });
          draft = await draftResponse(classification.type, textBody, context, generoFinal, historicoConversa, await memSec());
          break;
        }
        case 'NOVO_CASO_CLIENTE_ANTIGO': {
          // Se o cliente mencionou nome da parte e da parte contrária, tenta localizar um caso
          // parecido no Trello (pode já existir e ainda não estar vinculado a este telefone)
          const dadosCaso = extrairDadosProcesso(phone, textBody);
          const nomeCasoMencionado = dadosCaso.nome || contact?.name || '';
          const contraParteCaso = dadosCaso.contraParte;
          let casoEncontrado = null;
          let djenCaso = null;
          if (nomeCasoMencionado && contraParteCaso) {
            casoEncontrado = await buscarCardPorNomes(nomeCasoMencionado, contraParteCaso);
            if (casoEncontrado) {
              const numCaso = (String(casoEncontrado.name || '') + ' ' + String(casoEncontrado.desc || '')).match(/\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}/)?.[0] || '';
              if (numCaso) djenCaso = await consultarDjen(numCaso);
            }
          }
          context = JSON.stringify({ contact, intent: classification.intent, trello: casoEncontrado, djen: djenCaso, customInstruction });
          draft = await draftResponse(classification.type, textBody, context, generoFinal, historicoConversa, await memSec());
          await criarCardLead({ name: contact?.name || nomeDoContato(), phone, summary: `${classification.intent} ${textBody}`, type: 'NOVO_CASO_CLIENTE_ANTIGO' });
          io?.emit('alert', { phone, type: 'novo_caso', message: `Novo caso de cliente antigo: ${contact?.name || phone}` });
          break;
        }
        case 'LEAD_NOVO': {
          context = JSON.stringify({ phone, intent: classification.intent, customInstruction });
          draft = await draftResponse(classification.type, textBody, context, generoFinal, historicoConversa, await memSec());
          await criarCardLead({ name: nomeDoContato(), phone, summary: `${classification.intent} ${textBody}`, type: 'LEAD_NOVO' });
          io?.emit('alert', { phone, type: 'lead_novo', message: `Novo lead: ${phone} — ${classification.intent}` });
          break;
        }
        case 'AMIGO_PESSOAL': {
          // Dizer "parece cunho pessoal" a cada mensagem do amigo é constrangedor
          if (jaEnviouTipo(phone, 'amigo_pessoal', 24)) {
            console.log(`[orchestrator] ${phone} — aviso de cunho pessoal já foi dado, não repete`);
            break;
          }
          draft = texto('fixa.amigo', MSG_AMIGO); draftFixo = true;
          registrarTipoEnviado(phone, 'amigo_pessoal');
          io?.emit('alert', { phone, type: 'amigo', message: `Mensagem pessoal de ${contact?.name || phone}`, priority: 'low' });
          break;
        }
        case 'NEGOCIO_PARTICULAR':
        case 'INSTITUCIONAL': {
          context = JSON.stringify({ contact, type: classification.type, intent: classification.intent, customInstruction });
          draft = await draftResponse(classification.type, textBody, context, generoFinal, historicoConversa, await memSec());
          const priority = classification.type === 'INSTITUCIONAL' ? 'high' : 'medium';
          io?.emit('alert', { phone, type: classification.type.toLowerCase(), message: `${classification.type}: ${contact?.name || phone}`, priority });
          break;
        }
        default: {
          // DESCONHECIDO: cobrança de prazo, reclamação de demora, agradecimento etc.
          // Nunca reenviar a saudação aqui — usa a IA com o histórico para responder com contexto.
          if (session) {
            // Contato que já conversa com o escritório mas não está na planilha pelo telefone: procura o caso no
            // Trello pelo nome, para a Iara poder dizer se houve andamento em vez de "não localizei o cadastro".
            let trelloPorNome: any = null;
            try {
              const nomeBusca = [contact?.name, displayName, session?.name].find(n => n && String(n).trim().split(/\s+/).length >= 2 && !/\d{4,}/.test(String(n)));
              // Já foi atendido pelo escritório alguma vez (não só nos últimos dias)
              const jaAtendido = historicoConversa.some(m => m.role === 'wesley') || !!(await import('../memory/db')).getDb().prepare("SELECT 1 FROM messages WHERE phone = ? AND role = 'wesley' LIMIT 1").get(phone);
              if (!contact?.processes?.length && nomeBusca && jaAtendido) {
                const card = await (await import('../integrations/trello')).buscarCardPorNomeFlexivel(String(nomeBusca));
                if (card) trelloPorNome = { aviso: 'Caso localizado no Trello pelo NOME do contato (o telefone não está na planilha). Use para informar a última movimentação registrada, sem citar valores.', nome: card.name, descricao: String(card.desc || '').slice(0, 1500), ultimaAtividade: card.dateLastActivity || null, outrosCasosComEsseNome: card.outrosCasosComEsseNome || 0,
                  comentarios: (card.actions || []).filter((a: any) => a?.data?.text).slice(0, 5).map((a: any) => ({ em: a.date, texto: String(a.data.text).slice(0, 400) })) };
              }
            } catch (err) { console.error('[orchestrator] busca no Trello pelo nome:', (err as Error).message); }
            context = JSON.stringify({ contact, intent: classification.intent, trelloPorNome, customInstruction });
            draft = await draftResponse('DESCONHECIDO', textBody, context, generoFinal, historicoConversa, await memSec());
          } else {
            draft = (await import('../recepcao')).recepcaoGeral(generoFinal, false, displayName); draftFixo = true;
          }
          io?.emit('alert', { phone, type: 'desconhecido', message: `Contato desconhecido: ${phone}` });
        }
    }

    if (draft && draft.startsWith(MARCA_INCOMPLETO)) {
      // Rascunho cortado ou recusado pelo modelo: nunca vai direto ao cliente
      draft = draft.slice(MARCA_INCOMPLETO.length);
      const id = savePendingApproval(phone, draft, `${context}\n[rascunho incompleto — revisar antes de enviar]`);
      io?.emit('pending_approval', { id, phone, draft, context, timestamp: Date.now(), nome: contact?.name || session?.name || '', tipo_contato: session?.type || '' });
      console.log(`[orchestrator] rascunho incompleto para ${phone} — enviado para aprovação`);
      return;
    }
    if (draft) {
      draft = aplicarGlossario(draft);
      // Conferência de ritmo de robô (15/12): "Certo", "Anotado" em toda mensagem e devolver o que o cliente disse
      if (!draftFixo) {
        const ctxMod = await import('../responder/contexto');
        const robo = ctxMod.ritmoDeRobo(draft, historicoConversa.concat([{ role: 'client', body: textBody }]));
        if (robo.length) {
          const natural = await ctxMod.reescreverNatural(draft, historicoConversa.concat([{ role: 'client', body: textBody }]), robo);
          if (natural) { console.log(`[orchestrator] ${phone}: ritmo de robô corrigido (${robo.join('; ')})`); draft = aplicarGlossario(natural); }
        }
        ctxMod.registrarEscritoPeloContexto(phone, draft);
      }
      // Primeira resposta do dia a este contato: cumprimenta pelo período e se apresenta antes do recado
      draft = (await import('../recepcao')).comAberturaDoDia(phone, draft, contact?.name || displayName || session?.name);
      // Re-checa Wesley logo antes de enviar: ele pode ter respondido enquanto a IA processava
      if (!modoCalibragem() && !ordemDeResponder && (wesleyFoiOUltimoAResponder(phone) || houveRespostaDeWesley(MINUTOS_ATIVIDADE_WESLEY, phone))) {
        console.log(`[orchestrator] rascunho pronto mas Wesley respondeu durante o processamento — descartando para ${phone}`);
        return;
      }
      if (devolverParaJanela(phone, textBody)) {
        console.log(`[orchestrator] ${phone} escreveu de novo durante a redação — resposta adiada para juntar tudo`);
        return;
      }
      await deliverOrQueue(phone, draft, context, io, contact?.name || session?.name);
    }

  } catch (err) {
    console.error('[orchestrator] erro ao responder conversa:', err);
    io?.emit('error', { phone, error: String(err) });
  }
}

// soAprovacao: a mensagem vai para a fila de aprovação mesmo fora da calibragem. Usado para lead com a função
// Vendas em Treino (ou fora do escopo do Ativo): ali "nada sai sozinho", nem os textos fixos (revisão de 09/12).
/** Caso que exige o Dr. Wesley (regra dele de 14/12): frase fixa dele + pergunta da cidade, tarefa no CRM e, se houver,
 * o rascunho da Iara na fila para a análise dele. Em Treino (ou calibragem) as duas mensagens vão para aprovação. */
export async function encaminharAoWesley(phone: string, genero: Genero, displayName: string, io: any, posVendas: string,
  extra: { analise?: string; ctx?: string; detalhe?: string } = {}): Promise<boolean> {
  const enc = await import('../vendas/encaminhar');
  const recLead = await import('../recepcao');
  const ctx = JSON.stringify({ funcao: 'vendas', modo: posVendas, regra: 'caso exige o Dr. Wesley (14/12)' });
  const cidade = enc.perguntaCidade(genero);
  let saiu = false, cidadeSaiu = false;
  if (posVendas === 'treino' || modoCalibragem() || process.env.MODO_TREINO === 'true') {
    const id = savePendingApproval(phone, enc.FRASE_EXIGE_WESLEY + '\n\n' + cidade, ctx);
    io?.emit('pending_approval', { id, phone, draft: enc.FRASE_EXIGE_WESLEY + '\n\n' + cidade, context: ctx, timestamp: Date.now(), nome: displayName, tipo_contato: 'LEAD (Vendas)' });
  } else {
    saiu = await deliverOrQueue(phone, recLead.comAberturaDoDia(phone, enc.FRASE_EXIGE_WESLEY, displayName, { lead: true }), ctx, io, displayName, false, { contexto: 'decidir', rotulo: 'frase do Dr. Wesley: caso exige o Dr. Wesley' });
    if (saiu) {
      enc.registrarEncaminhamento(phone);
      await new Promise(r => setTimeout(r, 3000));
      // Regra dele (14/12): a pergunta da cidade vem logo depois da frase. Saía 'decidir' e a leitura do caso a segurava
      // (16/12: 94 8422-8514 e 49 9112-2070), com o registro dizendo "enviadas". Agora sai como ele escreveu (17/12).
      cidadeSaiu = await deliverOrQueue(phone, cidade, ctx, io, displayName, false, { contexto: 'literal', rotulo: 'pergunta da cidade' });
    }
  }
  if (extra.analise && extra.ctx) {
    const id = savePendingApproval(phone, extra.analise, extra.ctx);
    for (const velho of substituirRascunhosDeVendas(phone, Number(id))) io?.emit('approval_sent', { id: velho, phone, substituido: true });
    io?.emit('pending_approval', { id, phone, draft: extra.analise, context: extra.ctx, timestamp: Date.now(), nome: displayName, tipo_contato: 'LEAD (Vendas)' });
  }
  registrarNaFicha(phone, { tipo: 'tarefa', tarefa: { tipo: 'caso_exige_wesley', titulo: 'Caso exige o Dr. Wesley: entrar em contato', prazoDiasUteis: 1,
    detalhe: 'A Iara disse ao lead que o Dr. Wesley vai entrar em contato e segue a entrevista curta. ' + (extra.detalhe || '') } }).catch(() => {});
  console.log(`[vendas] ${phone}: caso exige o Dr. Wesley — ${saiu ? (cidadeSaiu ? 'frase e pergunta da cidade enviadas' : 'frase enviada, pergunta da cidade NÃO saiu') : 'para aprovação'}`);
  return saiu;
}

async function deliverOrQueue(phone: string, draft: string, context: string, io: any, contactName?: string, soAprovacao = false, envio: OpcoesEnvio = {}): Promise<boolean> {
  // Em calibragem a resposta nunca é enviada: vai sempre para a fila de revisão,
  // onde Wesley edita e o resultado é gravado no banco de treinamento
  // Cliente com processo ativo escrevendo no número da Iara: a resposta não sai sozinha
  const porLinha = await (await import('../config/linhas')).exigeAprovacaoPorLinha(phone).catch(() => false);
  if (porLinha) registrarNaFicha(phone, { tipo: 'tarefa', tarefa: { tipo: 'cliente_na_linha_iara', titulo: 'Cliente com processo escreveu no número da Iara', prazoDiasUteis: 1, detalhe: 'A resposta ficou aguardando a sua aprovação. O atendimento de cliente com processo é pelo número do escritório.' } }).catch(() => {});
  const modoTreino = process.env.MODO_TREINO === 'true' || modoCalibragem() || porLinha || soAprovacao;

  if (modoTreino) {
    const id = savePendingApproval(phone, draft, context);
    // Vai o nome junto: revisar um rascunho olhando só para o número não diz a
    // quem se está respondendo
    const sessao = getSession(phone);
    io?.emit('pending_approval', {
      id, phone, draft, context, timestamp: Date.now(),
      nome: contactName || sessao?.name || '',
      tipo_contato: sessao?.type || '',
    });
    console.log(`[treino] resposta enfileirada para aprovação — ${phone}`);
    return false;
  } else {
    const r = await sendMessage(phone, draft, envio);
    // Texto fixo pode ter sido adaptado à conversa pela leitura do caso (15/12): grava o que saiu de fato
    if (saiu(r) && r.texto) draft = r.texto;
    // Só grava como fala da Iara o que saiu ou entrou na fila de reenvio: bloqueado
    // (pausa/calibragem) ou duplicado nunca chegou ao cliente e, gravado, faria o
    // painel mostrar uma mensagem inexistente e até silenciar a conversa por engano
    if (!saiu(r)) {
      console.log(`[orchestrator] envio para ${phone} não saiu (${r.status}) — não registrado`);
      return false;
    }
    saveMessage(phone, 'iara', draft);
    io?.emit('message', { phone, role: 'iara', body: draft, timestamp: Date.now() });
    // Só detecta agendamento em mensagens realmente enviadas (não em rascunhos de treino)
    detectAppointment(phone, draft, contactName, io).catch(() => {});
    return true;
  }
}

function saiu(r: { status: string }): boolean {
  return r.status === 'enviado' || r.status === 'na_fila';
}

// PIX e e-mail: só quando o cliente pede o dado diretamente ("qual seu pix",
// "me passa o e-mail"…). A palavra sozinha ("paguei no pix", "mandei e-mail pro
// banco", "golpe do pix") não dispara. Na dúvida, não dispara.
// Pergunta direta se está falando com robô / IA / pessoa de verdade
const PERGUNTA_ROBO = new RegExp(
  String.raw`(?:(?:voc[eê]|vc|tu|c)\s+(?:[eé]|eh|seria)\s+(?:um\s+|uma\s+)?(?:rob[oô]|bot|ia\b|intelig[eê]ncia\s+artificial|m[aá]quina|atendente\s+virtual|assistente\s+virtual|pessoa(?:\s+de\s+verdade|\s+real)?|humana?|gente))` +
  String.raw`|(?:(?:[eé]|eh)\s+(?:um\s+)?(?:rob[oô]|bot)\s*\?)` +
  String.raw`|(?:(?:falando|conversando)\s+com\s+(?:um\s+|uma\s+)?(?:rob[oô]|bot|m[aá]quina|ia\b|intelig[eê]ncia\s+artificial|pessoa\s+de\s+verdade))`,
  'i');

const VERBO_PEDIR = String.raw`(?:me\s+)?(?:passa|passe|manda|mande|envia|envie|fala|fale|informa|informe|da|dá|de|dê)`;
const PEDIDO_PIX = new RegExp(
  String.raw`(?:qual\s+(?:[eé]\s+)?(?:a\s+|o\s+)?(?:sua\s+|seu\s+|teu\s+|tua\s+)?(?:chave\s+)?pix)` +
  String.raw`|(?:${VERBO_PEDIR}\s+(?:a\s+|o\s+)?(?:sua\s+|seu\s+)?(?:chave\s+)?pix)` +
  String.raw`|(?:(?:chave\s+)?pix\s+(?:de\s+voc[eê]s|do\s+escrit[oó]rio|do\s+(?:dr|doutor)\.?))` +
  String.raw`|(?:(?:tem|t[eê]m|voc[eê]s?\s+tem)\s+(?:chave\s+)?pix\s*\?)`,
  'i');
const PEDIDO_EMAIL = new RegExp(
  String.raw`(?:qual\s+(?:[eé]\s+)?(?:o\s+)?(?:seu\s+|teu\s+)?(?:endere[cç]o\s+de\s+)?e-?mail)` +
  String.raw`|(?:${VERBO_PEDIR}\s+(?:o\s+)?(?:seu\s+)?(?:endere[cç]o\s+de\s+)?e-?mail)` +
  String.raw`|(?:e-?mail\s+(?:de\s+voc[eê]s|do\s+escrit[oó]rio|do\s+(?:dr|doutor)\.?))` +
  String.raw`|(?:pra\s+qual\s+e-?mail|para\s+qual\s+e-?mail)`,
  'i');

// Horário comercial real: seg-sex, 08:30-17:00 — define QUANDO o aviso de ausência é necessário
// A conversa já está tratando de um caso concreto? Usado antes de mandar a frase
// fixa que pede contra quem é o processo: se o caso já está em pauta — porque o
// cliente já disse, porque Wesley já respondeu sobre ele, ou porque a mensagem
// de agora dá seguimento ao que já foi falado — repetir o pedido soa como se ela
// não tivesse lido a conversa. Em caso de erro ou dúvida, devolve false e a
// frase fixa sai, que é o comportamento que Wesley pediu como padrão.

// O bloco de mensagens do cliente realmente pede uma resposta do escritório?
// Nem toda mensagem pede: relato, desabafo, envio de documento e confirmações
// ("ok", "obrigado") não precisam de retorno — responder a tudo é o que deixa o
// atendimento exaustivo. Em caso de erro, responde, para não deixar no vácuo.
async function precisaDeResposta(phone: string, texto: string): Promise<boolean> {
  const t = (texto || '').trim();
  if (!t) return false;

  // Encerramentos claros — sem IA
  if (isEncerramento(t)) return false;

  // Pergunta explícita — sem IA
  if (t.includes('?')) return true;

  // Assunto jurídico ou pedido direto — sem IA
  if (/(?:processo|prazo|audiência|audiencia|recurso|contrato|pagamento|honorário|honorario|andamento|novidade|notícia|noticia|liberação|liberacao|bloqueado|poderia|gostaria|preciso|quero\s+saber|necessito|solicito|urgente|advogado)/i.test(t)) return true;

  // Texto muito curto sem pergunta — provavelmente confirmação ou relato breve
  if (t.length < 20) return false;

  // Ambíguo — chama IA apenas para casos que não se encaixam nas regras acima
  try {
    const historico = getHistory(phone, 8)
      .map((m: any) => `${m.role === 'client' ? 'Cliente' : m.role === 'wesley' ? 'Dr. Wesley' : 'Iara'}: ${(m.body || '').slice(0, 300)}`)
      .join('\n');

    const prompt = `Atendimento de um escritório de advocacia no WhatsApp.

HISTÓRICO RECENTE:
${historico}

BLOCO DE MENSAGENS QUE O CLIENTE ACABOU DE ENVIAR:
"${t.slice(0, 1500)}"

O escritório precisa responder algo agora? Responda false quando for apenas relato, desabafo, envio de documentos sem pergunta, agradecimento, confirmação ("ok", "entendi", "combinado") ou quando a última fala da Iara já cobriu o assunto e o cliente não trouxe nada novo.

APENAS JSON: {"precisaResponder": true ou false}`;

    const r = await criarMensagem('rapido', {
      max_tokens: 50,
      messages: [{ role: 'user', content: prompt }],
    });
    const b = r.content[0];
    const bruto = b && b.type === 'text' ? b.text : '{}';
    const m = bruto.match(/\{[\s\S]*\}/);
    return JSON.parse(m ? m[0] : bruto).precisaResponder !== false;
  } catch (err) {
    console.error('[orchestrator] falha ao avaliar se precisa responder:', err);
    return true;
  }
}

// Verifica via IA se o bloco de mensagens de um primeiro contato já deixa claro
// qual é o assunto — complementa a checagem por regex quando o texto é ambíguo.
// Em caso de erro retorna false (seguro: a saudação com pergunta é enviada).
async function detectarAssuntoComIA(texto: string): Promise<boolean> {
  const t = (texto || '').trim();
  if (!t || t.length < 15) return false;
  try {
    const prompt = `Um novo cliente entrou em contato com um escritório de advocacia pelo WhatsApp e enviou as seguintes mensagens:

"${t.slice(0, 1000)}"

O assunto já está claro o suficiente para o escritório entender o que o cliente precisa, sem precisar perguntar? Considere "claro" qualquer menção a: um problema jurídico, situação pessoal, pedido de orientação, nome de pessoa envolvida, valor, imóvel, processo, dívida, contrato, ou qualquer assunto concreto além de uma saudação simples.

APENAS JSON: {"assuntoClaro": true ou false}`;

    const r = await criarMensagem('rapido', {
      max_tokens: 50,
      messages: [{ role: 'user', content: prompt }],
    });
    const b = r.content[0];
    const bruto = b && b.type === 'text' ? b.text : '{}';
    const m = bruto.match(/\{[\s\S]*\}/);
    return JSON.parse(m ? m[0] : bruto).assuntoClaro === true;
  } catch (err) {
    console.error('[orchestrator] falha ao detectar assunto via IA:', err);
    return false;
  }
}

async function conversaJaTrataDeCaso(phone: string, mensagemAtual: string): Promise<boolean> {
  try {
    const historico = getHistory(phone, 10);
    // Sem histórico não há caso anterior possível
    if (!historico || historico.length < 2) return false;

    const linhas = historico
      .map((m: any) => `${m.role === 'client' ? 'Cliente' : m.role === 'wesley' ? 'Dr. Wesley' : 'Iara'}: ${(m.body || '').slice(0, 400)}`)
      .join('\n');

    const prompt = `Conversa de WhatsApp de um escritório de advocacia.

HISTÓRICO (mais antiga primeiro):
${linhas}

MENSAGEM DE AGORA, do cliente: "${(mensagemAtual || '').slice(0, 600)}"

Responda: esta conversa JÁ trata de um caso específico e identificado (um processo, contrato ou assunto concreto que já foi nomeado antes), de modo que perguntar agora "contra quem é o processo e qual o número" seria repetitivo e fora de contexto?

APENAS JSON: {"jaTrataDeCaso": true ou false}`;

    const resposta = await criarMensagem('rapido', {
      max_tokens: 50,
      messages: [{ role: 'user', content: prompt }],
    });
    const bloco = resposta.content[0];
    const bruto = bloco && bloco.type === 'text' ? bloco.text : '{}';
    const m = bruto.match(/\{[\s\S]*\}/);
    return JSON.parse(m ? m[0] : bruto).jaTrataDeCaso === true;
  } catch (err) {
    console.error('[orchestrator] falha ao verificar se a conversa já trata de um caso:', err);
    return false;
  }
}

// Quantos minutos de silêncio do Wesley para considerar que ele parou de atender
const MINUTOS_ATIVIDADE_WESLEY = parseInt(process.env.MINUTOS_ATIVIDADE_WESLEY || '') || 90;

// Interrompe o aviso de ausência quando Wesley está atendendo fora do horário:
// não faz sentido avisar que ele só responde em horário comercial enquanto ele
// Retorna true quando a primeira mensagem de um novo contato já traz contexto
// suficiente (assunto, pedido, situação) e não precisa ser questionado.
// Critério: texto com mais de 60 chars após remover saudações comuns, ou que
// contém pergunta clara ("poderia", "gostaria", "preciso", "quero saber" etc.)
function primeiraMessagemComAssunto(texto: string): boolean {
  // Remove saudação inicial de cada linha e analisa o bloco completo acumulado
  const limpo = texto
    .split('\n')
    .map(l => l.replace(/^(?:bom\s*dia|boa\s*tarde|boa\s*noite|olá|oi|tudo\s*bem|dr\.?)[?!.,\s]*/i, '').trim())
    .filter(Boolean)
    .join(' ')
    .trim();
  // Texto longo após saudação = o cliente já explicou o caso
  if (limpo.length > 40) return true;
  // Palavras-chave que indicam assunto jurídico/pedido mesmo em texto curto
  return /(?:poderia|gostaria|preciso|quero\s+saber|necessito|solicito|novidade|notícia|andamento|liberação|bloqueado|pagamento|indenização|processo|contrato|audiência|prazo|recurso|notificação|advogado)/i.test(limpo);
}

// está ali respondendo. Vale tanto para a própria conversa quanto para o plantão
// em geral — ao assumir a fila, ele atende vários contatos seguidos.
function wesleyAtendendoAgora(phone: string): boolean {
  try {
    if (houveRespostaDeWesley(MINUTOS_ATIVIDADE_WESLEY, phone)) {
      console.log(`[ausencia] suprimido — Wesley já respondeu esta conversa há menos de ${MINUTOS_ATIVIDADE_WESLEY} min: ${phone}`);
      return true;
    }
    return false;
  } catch (err) {
    console.error('[ausencia] erro ao verificar atividade do Wesley:', err);
    return false;
  }
}

function isWithinBusinessHours(): boolean {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: process.env.TZ_APP || 'America/Sao_Paulo' }));
  const day = now.getDay();
  if (day === 0 || day === 6) return false;
  const totalMinutes = now.getHours() * 60 + now.getMinutes();
  const inicio = HORARIO_ATENDIMENTO.semana.inicio * 60 + HORARIO_ATENDIMENTO.semana.inicioMinuto;
  const fim = HORARIO_ATENDIMENTO.semana.fim * 60;
  return totalMinutes >= inicio && totalMinutes < fim;
}

// Janela de silêncio: 07h-22h, todos os dias — define QUANDO é permitido efetivamente
// transmitir o aviso de ausência (evita mandar mensagem de madrugada)
function isWithinAusenciaWindow(): boolean {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: process.env.TZ_APP || 'America/Sao_Paulo' }));
  const hora = now.getHours();
  return hora >= JANELA_AUSENCIA.inicio && hora < JANELA_AUSENCIA.fim;
}
