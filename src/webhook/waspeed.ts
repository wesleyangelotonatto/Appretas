import { melhorNome, aprenderNome } from '../contatos/nomes';
import { marcarLinha, lembrarIdWhatsapp } from '../config/linhas';
import { Router, Request, Response } from 'express';
import { handleIncomingMessage } from '../flow/orchestrator';
import { detectAppointment } from '../flow/appointmentDetector';

export const webhookRouter = Router();

// Número do agendador eletrônico — nunca tratado como cliente (normalizado, ver normalizePhone)
import { numero as numeroAjuste } from '../config/ajustes';

// Tipos que representam uma mensagem escrita/gravada por uma pessoa. Qualquer
// outro tipo vindo do WhatsApp é aviso de sistema e não deve virar atendimento.
const TIPOS_DE_MENSAGEM_REAL = new Set([
  'chat', 'text', 'image', 'video', 'audio', 'ptt',
  'document', 'sticker', 'location', 'vcard', 'multi_vcard',
]);

// Uma legenda de foto é curta; um texto longo formado só por caracteres de base64
// é o arquivo, não algo que alguém digitou.
function descartarConteudoBinario(texto: string): string {
  if (texto.length > 300 && /^[A-Za-z0-9+/=\s]+$/.test(texto)) return '';
  return texto;
}

// Processamento serializado por contato: duas mensagens do mesmo cliente chegando
// juntas (ex.: duas fotos seguidas) rodavam em paralelo e duplicavam avisos e
// rascunhos. Cada telefone agora tem uma fila própria; contatos diferentes
// continuam sendo atendidos em paralelo normalmente.
const filasPorContato = new Map<string, Promise<void>>();

function enfileirarPorContato(phone: string, tarefa: () => Promise<void>): Promise<void> {
  const anterior = filasPorContato.get(phone) || Promise.resolve();
  const atual = anterior.then(tarefa, tarefa).catch(err => {
    console.error('[webhook] erro ao processar mensagem de', phone, err);
  });
  filasPorContato.set(phone, atual);
  atual.finally(() => {
    if (filasPorContato.get(phone) === atual) filasPorContato.delete(phone);
  });
  return atual;
}

webhookRouter.post('/', async (req: Request, res: Response) => {
  // Token compartilhado com o CRM (que recebe do Waspeed e repassa): sem ele, qualquer um que
  // soubesse a URL poderia forjar mensagens. Ativo quando WEBHOOK_TOKEN_IARA estiver definido.
  const tk = process.env.WEBHOOK_TOKEN_IARA;
  if (tk) {
    const v = String(req.headers['x-webhook-token'] || req.query.token || '');
    if (v.length !== tk.length || !require('crypto').timingSafeEqual(Buffer.from(v), Buffer.from(tk))) return res.status(401).json({ erro: 'token inválido' });
  }
  try {
    const payload = req.body;

    res.json({ status: 'received' });
    import('../cron/monitor').then(m => m.registrarEventoWebhook()).catch(() => {});

    if (!payload || payload.eventID !== 'messages') {
      console.log('[webhook] ignorado — eventID:', payload?.eventID);
      return;
    }

    const det = payload.eventDetails || {};
    const last = payload.lastMessage || {};

    // O Waspeed entrega o mesmo evento mais de uma vez. Sem esta trava, cada
    // entrega repetida virava um atendimento novo e o cliente recebia a mesma
    // resposta duas vezes. Descarta tudo que já tenha sido processado antes.
    // Mensagem ainda ilegível ("ciphertext") tem o MESMO id da versão legível que chega segundos depois: a chave
    // leva o tipo junto, senão a versão legível era descartada como repetida (caso de 09/12, lead de Proagro sem resposta).
    const idBase: string = det.id?._serialized || det.id?.id || '';
    const eventId: string = idBase && (det.type || last.type) === 'ciphertext' ? idBase + ':ciphertext' : idBase;
    if (eventId) {
      const { registrarEventoNovo } = await import('../memory/db');
      if (!registrarEventoNovo(eventId)) {
        console.log('[webhook] ignorado — evento repetido pelo Waspeed:', eventId);
        return;
      }
    }

    const from: string = payload.number || det.from || '';
    // Linha por onde chegou (o CRM repassa _linha; direto do Waspeed, ?linha=iara na URL)
    { const ln = String(payload._linha || req.query.linha || ''); if (from && ['iara', 'principal', 'prospeccao'].includes(ln) && !(det.id?.fromMe || det.fromMe)) marcarLinha(from, ln); }
    // Guarda com que número o contato realmente escreve (com ou sem o 9): os envios vão para esse (caso de 12/12)
    if (from && !(det.id?.fromMe || det.fromMe)) lembrarIdWhatsapp(from);
    // Em mídia, o Waspeed coloca o arquivo inteiro em base64 no campo body. Sem esse
    // filtro o blob era gravado no histórico como se fosse o texto da mensagem: inchava
    // o banco, aparecia no painel e estourava o limite de tokens das chamadas de IA
    // ("prompt is too long: 258530 tokens"), derrubando resumos e verificações.
    const messageType: string = det.type || last.type || 'chat';
    // Em áudio, foto, vídeo e documento o texto só pode vir do PRÓPRIO evento (legenda). O campo
    // lastMessage.text, nesses casos, ainda traz o texto da mensagem ANTERIOR da conversa: o áudio do
    // Dr. Wesley era gravado com a última frase do cliente no lugar (caso de 04/12).
    const ehTexto = messageType === 'chat' || messageType === 'text';
    const fromMeCedo: boolean = !!(det.id?.fromMe || det.fromMe);
    const corpoBruto: string = descartarConteudoBinario(ehTexto ? (det.body || last.text || '') : (det.caption || (typeof det.body === 'string' && det.body.length < 2000 ? det.body : '') || ''));
    // Mensagem ENCAMINHADA pelo contato (texto de terceiros que ele repassou): marca no início, para a Iara
    // não responder como se aquilo tivesse sido escrito para ela (caso de 04/12: cobrança de banco encaminhada).
    const encaminhada = !fromMeCedo && !!(det.isForwarded || Number(det.forwardingScore || 0) > 0) && !!corpoBruto.trim();
    const body: string = encaminhada ? `[Mensagem encaminhada pelo contato, escrita por outra pessoa] ${corpoBruto}` : corpoBruto;
    const mediaUrl: string | undefined = det.mediaUrl || det.url || undefined;
    const fromMe: boolean = !!(det.id?.fromMe || det.fromMe);
    const isGroup: boolean = from.includes('@g.us') || String(from).includes('-') || /^120363\d{8,}/.test(String(from)) || /@(newsletter|broadcast)/.test(String(from)); // 120363…: grupo, comunidade ou canal
    // Nome do contato: o da agenda/conversa (payload.name); se vier só o número, o nome de perfil que a pessoa
    // usa no WhatsApp (notifyName), que só vale em mensagem DELA (na enviada pelo escritório é o nosso nome).
    const waName: string = (melhorNome(payload.name, !fromMe ? det.notifyName : null) || String(payload.name || '')).trim();

    if (!from) return;

    // Só processa tipos que são mensagem de verdade. O WhatsApp manda pelo mesmo
    // eventID vários avisos de sistema — troca de código de segurança
    // (e2e_notification), entrada/saída de grupo, registro de chamada, mensagem
    // apagada — e alguns vêm com um identificador interno no campo body (ex.:
    // "79281371742286@lid"), o que os fazia passar pela checagem de conteúdo e
    // serem tratados como se o cliente tivesse escrito algo. Lista branca é o
    // caminho seguro: tipo desconhecido não vira conversa.
    // Aviso de sistema do WhatsApp (notification_template): NÃO quer dizer "veio de anúncio". Chega em grupos, em
    // rajadas de vários números no mesmo minuto e em contatos comuns (caso de 08/12, 17h27: um contato que falava
    // do "nosso processo" virou lead por causa dele). Só fica registrado no log, com o subtipo, para diagnóstico.
    // A origem de anúncio vale só com o dado do anúncio na própria mensagem (ctwaContext), logo abaixo.
    if (messageType === 'notification_template' && !fromMe && !isGroup) {
      console.log('[webhook] aviso do WhatsApp (não conta como anúncio):', from, '|', JSON.stringify({ subtype: det.subtype ?? null, templateParams: det.templateParams ?? null, body: typeof det.body === 'string' ? det.body.slice(0, 80) : null }).slice(0, 300));
    }
    // Dado técnico do anúncio (Click-to-WhatsApp) na mensagem do contato: esse sim confirma a origem de anúncio
    if (!fromMe && !isGroup && dadoDeAnuncio(det)) {
      import('../flow/orchestrator').then(m => m.marcarOrigemAnuncio(normalizePhone(from))).catch(() => {});
      console.log('[webhook] mensagem com dado de anúncio (Click-to-WhatsApp):', from);
      // Follow-up do lead de anúncio que não responde (12/12): conta a partir deste clique
      import('../followup/anuncio').then(m => m.armarAnuncio(normalizePhone(from))).catch(() => {});
    }
    // Mensagem que o WhatsApp Web não conseguiu abrir: não é ignorada em silêncio (ver mensagemIlegivel)
    if (messageType === 'ciphertext' && !fromMe && !isGroup && from !== 'status' && !from.startsWith('status@')) {
      import('../flow/orchestrator').then(m => m.mensagemIlegivel(normalizePhone(from), waName, req.app.locals.io)).catch(() => {});
    }
    if (!TIPOS_DE_MENSAGEM_REAL.has(messageType)) {
      console.log('[webhook] ignorado — evento de sistema, não é mensagem:', messageType, '|', from);
      return;
    }

    // Ignora Status/Stories do WhatsApp — nunca é uma conversa real com um cliente,
    // mesmo quando tem texto (ex: legenda de um Status de terceiros)
    if (from === 'status' || from.startsWith('status@')) {
      console.log('[webhook] ignorado — Status/Story do WhatsApp:', from);
      return;
    }

    // Grupos: só respondem se o Wesley ativou explicitamente pelo painel (Grupos).
    // Por padrão só registra silenciosamente, sem processar nem poluir o log.
    if (isGroup) {
      const { upsertGroupSeen, isGroupActive } = await import('../memory/db');
      upsertGroupSeen(from, waName);

      if (!isGroupActive(from)) {
        await handleGroupMessage(from, req.app.locals.io);
        return;
      }

      if (fromMe) {
        // Registra a fala do Wesley (ou o eco da Iara) no grupo: sem isso a Iara não
        // percebia que ele estava respondendo e continuava respondendo junto
        const { saveMessage } = await import('../memory/db');
        const { isEcoDeEnvioProprio } = await import('../responder/send');
        const registro = body?.trim() || `[${messageType} enviado pelo Dr. Wesley]`;
        if (!isEcoDeEnvioProprio(from, registro)) saveMessage(from, 'wesley', registro);
        return;
      }

      // Grupo ativado: processa a mensagem normalmente, usando o ID do grupo como "telefone"
      let base64rawGrupo: string | undefined = det.base64 || det.data || det.file || det.media || last.base64 || undefined;
      if (base64rawGrupo?.startsWith('data:')) base64rawGrupo = base64rawGrupo.split(',')[1];
      const temConteudoGrupo = !!(body?.trim() || base64rawGrupo || mediaUrl);
      if (!temConteudoGrupo) return;

      console.log('[webhook] mensagem em grupo ATIVADO:', from, '| body:', body.slice(0, 80));
      await enfileirarPorContato(from, () => handleIncomingMessage({
        phone: from,
        body,
        mediaUrl,
        messageType,
        waName,
        base64: base64rawGrupo,
        filename: det.filename || det.caption || undefined,
        mimetype: det.mimetype || det.mimeType || undefined,
        io: req.app.locals.io,
      }));
      return;
    }

    // O campo com o conteúdo em base64 varia conforme o tipo de mídia/versão do Waspeed;
    // tenta os nomes mais comuns e remove prefixo "data:...;base64," se presente
    let base64raw: string | undefined = det.base64 || det.data || det.file || det.media || last.base64 || undefined;
    if (base64raw?.startsWith('data:')) {
      base64raw = base64raw.split(',')[1];
    }
    const base64 = base64raw;

    const filename: string | undefined = det.filename || det.caption || undefined;
    const mimetype: string | undefined = det.mimetype || det.mimeType || undefined;

    console.log('[webhook] from:', from, '| type:', messageType, '| fromMe:', fromMe, '| body:', body.slice(0, 80));

    // Ignora eventos que não são mensagens reais (reações, confirmações de leitura, etc.)
    // — sem texto e sem mídia não há nada para processar
    const temConteudo = !!(body?.trim() || base64 || mediaUrl);
    if (!temConteudo) {
      console.log('[webhook] ignorado — evento sem conteúdo (não é mensagem real):', from);
      return;
    }

    const phone = normalizePhone(from);
    // Contato que ainda aparece só pelo número ganha o nome assim que uma fonte segura o traz
    aprenderNome(phone, [waName], req.app.locals.io);

    // Número do agendador eletrônico: nunca é tratado como cliente, só recebe a notificação
    // automática de compromisso (ver appointmentDetector.ts) — qualquer mensagem vinda dele é ignorada
    if (phone === numeroAjuste('agendador')) {
      console.log('[webhook] ignorado — mensagem do número agendador:', phone);
      return;
    }

    // Mensagens enviadas por Wesley diretamente pelo WhatsApp (fora do painel): registra
    // como resposta do staff (para o cron de "não respondidos" saber que já foi respondido)
    // e detecta agendamentos, mas não processa pelo pipeline de IA
    if (fromMe) {
      const { getSession, saveMessage, upsertSession } = await import('../memory/db');
      const { isEcoDeEnvioProprio, confirmarEnvioPorEco } = await import('../responder/send');
      // Eco de mensagem da própria Iara: confirma o envio e libera a anotação no Trello
      if (body?.trim()) confirmarEnvioPorEco(phone, body).catch(err => console.error('[webhook] erro ao confirmar envio:', err));
      const session = getSession(phone);
      // O WhatsApp devolve como "fromMe" também as mensagens que a própria Iara
      // enviou. Gravá-las como fala do Wesley duplicaria o histórico e faria o
      // sistema acreditar que o cliente já foi atendido por uma pessoa.
      // Áudio, foto e documento do Wesley chegam sem texto, mas são resposta dele
      // do mesmo jeito: sem registro a Iara acha que o cliente ficou sem atendimento.
      // Áudio do Dr. Wesley: transcreve para a conversa ficar completa (e para a Iara saber o que foi dito)
      const ehAudio = messageType === 'ptt' || messageType === 'audio';
      // Áudio que o próprio sistema mandou (saudação de lead, aviso de golpe): já está na conversa como fala da Iara
      if (ehAudio) {
        const eco = (await import('../responder/send')).consumirEcoDeAudio(phone, Number(det.duration) || null);
        if (eco) {
          console.log('[webhook] eco de áudio enviado pelo sistema, não é fala do Dr. Wesley |', phone);
          if (eco.transcricao) import('../integrations/crm').then(m => m.enviarTranscricaoAoCRM(phone, eco.transcricao, true)).catch(() => {});
          return;
        }
      }
      if (ehAudio && (base64 || mediaUrl)) {
        (async () => {
          let texto = '', hash: string | null = null;
          try { const t = await (await import('../classifier/groq')).transcreverComHash(mediaUrl, base64); texto = String(t.texto || '').trim(); hash = t.hash; } catch (err) { console.error('[webhook] transcrição do áudio do Dr. Wesley:', err); }
          const falhou = !texto || /não foi possível transcrever/i.test(texto);
          // Envio em massa (17/12): o mesmo áudio a 3 ou mais contatos em 3 h não conta como ele conduzindo a conversa
          const db = await import('../memory/db');
          const chave = hash ? 'audio:' + hash : null;
          const massa = db.seraEnvioEmMassa(chave, phone);
          const registroAudio = (massa ? db.MARCA_MASSA : '') + (falhou ? '[áudio enviado pelo Dr. Wesley — não foi possível transcrever]' : `[Áudio do Dr. Wesley] ${texto}`);
          const id = saveMessage(phone, 'wesley', registroAudio);
          db.registrarEnvioWesley(chave, phone, id);
          req.app.locals.io?.emit('message', { phone, role: 'wesley', body: registroAudio, timestamp: Date.now() });
          if (!session) upsertSession(phone, { name: waName || phone, status: 'ativo' });
          console.log('[webhook] áudio do Dr. Wesley', falhou ? 'sem transcrição' : 'transcrito', massa ? '(envio em massa)' : '', '|', phone);
          if (!falhou) {
            // O CRM usa esta transcrição em vez de transcrever o mesmo áudio de novo (16/12)
            import('../integrations/crm').then(m => m.enviarTranscricaoAoCRM(phone, texto, true)).catch(() => {});
            if (!massa) {
              import('../followup/pendencias').then(m => m.sugerirDe(phone, texto)).catch(() => {});
              import('../financeiro/cobranca').then(m => m.detectarCombinado(phone, texto, 'wesley')).catch(() => {});
              detectAppointment(phone, texto, session?.name, req.app.locals.io).catch(() => {});
            }
          }
        })().catch(err => console.error('[webhook] áudio do Dr. Wesley:', err));
        return;
      }
      const registro = body?.trim() || `[${ehAudio ? 'áudio' : messageType} enviado pelo Dr. Wesley]`;
      if (!isEcoDeEnvioProprio(phone, registro)) {
        // Envio em massa (17/12): o mesmo texto longo a 3 ou mais contatos em 3 h
        const db = await import('../memory/db');
        const chave = body?.trim() ? db.chaveDoTexto(body) : null;
        const massa = db.seraEnvioEmMassa(chave, phone);
        db.registrarEnvioWesley(chave, phone, saveMessage(phone, 'wesley', (massa ? db.MARCA_MASSA : '') + registro));
        req.app.locals.io?.emit('message', { phone, role: 'wesley', body: registro, timestamp: Date.now() });
        if (body?.trim() && !massa) import('../followup/pendencias').then(m => m.sugerirDe(phone, body)).catch(() => {});
        if (body?.trim() && !massa) import('../financeiro/cobranca').then(m => m.detectarCombinado(phone, body, 'wesley')).catch(() => {});
        // Garante que a sessão existe para clientes que Wesley atende manualmente.
        // Sem isso, quando a Iara eventualmente age nessa conversa, session = null
        // e ela envia a saudação inaugural como se fosse um contato novo.
        if (!session) upsertSession(phone, { name: waName || phone, status: 'ativo' });
      }
      detectAppointment(phone, body, session?.name, req.app.locals.io).catch(() => {});
      return;
    }

    await enfileirarPorContato(phone, () => handleIncomingMessage({
      phone,
      body,
      mediaUrl,
      messageType,
      waName,
      base64,
      filename,
      mimetype,
      io: req.app.locals.io,
    }));
  } catch (err) {
    console.error('[webhook] erro:', err);
  }
});

// Grupo ainda não ativado: só emite alerta na primeira vez que o painel o vê
const gruposAlertados = new Set<string>();
async function handleGroupMessage(groupId: string, io: any) {
  if (gruposAlertados.has(groupId)) return;
  gruposAlertados.add(groupId);
  io?.emit('new_group', { groupId, message: `Novo grupo detectado. Ative pelo painel (Grupos) se quiser que a Iara responda aqui.` });
}

export function normalizePhone(raw: string): string {
  let phone = raw.replace(/@.*/, '').replace(/[^0-9]/g, '');

  if (phone.startsWith('55') && phone.length === 13) {
    const ddd = parseInt(phone.substring(2, 4));
    if (ddd > 30) {
      phone = phone.substring(0, 4) + phone.substring(5);
    }
  }

  return phone;
}

// Dado técnico do anúncio (Click-to-WhatsApp), nos campos que o WhatsApp Web costuma usar
export function dadoDeAnuncio(det: any): boolean {
  if (!det || typeof det !== 'object') return false;
  const c = det.ctwaContext || det.externalAdReply || det.adReply || (det.contextInfo && (det.contextInfo.externalAdReply || det.contextInfo.ctwaContext)) || det.referral || null;
  return !!(c && typeof c === 'object' && Object.keys(c).length);
}
