import { getDb } from '../memory/db';
import express, { Router, Request, Response } from 'express';
import { parseCommand } from '../responder/claude';
import { sendMessage, sendFile, sistemaPausado, modoCalibragem, reenviarAgora } from '../responder/send';
import {
  saveMessage, upsertSession, getHistory, scheduleFollowUp,
  setContactInstruction, addBlacklist, getPendingApprovals, deletePendingApproval, deleteAllPendingApprovals, tirarRascunhosAntigos,
  createFollowUpV2, getFollowUpsForPhone, updateFollowUpV2Status,
  getSetting, setSetting, saveCorrection, savePendingApproval as _savePendingApproval,
  getActiveConversations, getRecentCorrections, getCorrectionsComContato, getGroups, setGroupActive,
  salvarTreinamento, listarTreinamento, contarTreinamento,
  listarAvisosPendentes, getAvisoPendente, marcarAvisoEnviado, marcarAvisoDescartado, descartarTodosAvisos, atualizarContatoAviso, atualizarDadosAviso,
  salvarContatoProcesso, listarContatosProcesso,
  listarEnviosFila, contarEnviosPerdidos, getEnvioFila, reagendarTodosEnviosPerdidos, descartarEnvio, listarConfirmacoes,
} from '../memory/db';
import { criarCardLead, buscarCardTrello, adicionarNotaCard } from '../integrations/trello';
import { consultarDjen } from '../integrations/djen';

export const commandRouter = Router();

// POST /command — recebe comandos do painel
commandRouter.post('/', async (req: Request, res: Response) => {
  const { text, context } = req.body;
  if (!text) return res.status(400).json({ error: 'Comando vazio' });

  try {
    const parsed = await parseCommand(text, context || '{}');

    // Fallback: se a ação é enviar mensagem mas o telefone não veio identificado,
    // usa a conversa ativa no painel (activePhone) como alvo
    if (parsed.action === 'send_message' && !parsed.params?.phone) {
      try {
        const ctx = JSON.parse(context || '{}');
        if (ctx.activePhone) parsed.params = { ...parsed.params, phone: ctx.activePhone };
      } catch {}
    }

    const result = await executeCommand(parsed, req.app.locals.io);

    // Log real: comando dado + confirmação de que foi de fato enviado/executado
    const sentOk = parsed.action === 'send_message' ? !!result?.sent : true;
    req.app.locals.io?.emit('command_log', {
      command: text,
      response: sentOk ? (parsed.response || 'Executado') : (result?.status === 'bloqueado' ? 'Não enviada: o Atendimento está Pausado' : result?.status ? 'Não enviada (' + result.status + ')' : 'Falha: telefone não identificado, mensagem não enviada'),
      ok: sentOk,
      timestamp: Date.now(),
    });

    res.json({ parsed, result });
  } catch (err) {
    console.error('[command] erro:', err);
    req.app.locals.io?.emit('command_log', { command: text, response: `Erro: ${String(err)}`, ok: false, timestamp: Date.now() });
    res.status(500).json({ error: String(err) });
  }
});

// POST /command/approve/:id — aprova resposta pendente (modo treino)
commandRouter.post('/approve/:id', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id);
  const { draft, phone } = req.body;

  if (draft === '__DISCARD__') {
    // Descarte de rascunho de Vendas conta no placar, com o motivo
    const orig = getPendingApprovals().find((a: any) => a.id === id);
    const ctx = lerContextoVendas(orig?.context);
    if (orig && ctx) salvarTreinamento({ phone: orig.phone, tipo: 'vendas_descartado', contexto: JSON.stringify({ ...ctx, motivoDescarte: String(req.body.motivo || '').slice(0, 300) || null }), textoOriginal: orig.draft, textoFinal: '' });
    deletePendingApproval(id);
    return res.json({ ok: true, discarded: true });
  }

  // Atendimento Pausado: antes, aprovar "enviava" sem sair nada, o rascunho sumia da fila e a conversa mostrava
  // uma mensagem que o cliente nunca recebeu (revisão de 09/12). Agora avisa; confirmado, envia mesmo assim
  // (regra de 08/12: o sistema avisa, não impede a ação do Dr. Wesley).
  const forcarPausa = req.body?.forcar === true;
  if (sistemaPausado() && !modoCalibragem() && !forcarPausa) {
    return res.status(409).json({ error: 'O Atendimento está Pausado: nenhuma mensagem automática sai para clientes.', podeForcar: true });
  }

  try {
    // Detecta se houve edição e salva para treinamento
    const approvals = getPendingApprovals();
    const original = approvals.find((a: any) => a.id === id);
    if (original && original.draft !== draft) {
      saveCorrection(phone, original.draft, draft, original.context);
      console.log(`[correction] salva para ${phone} — original: "${original.draft.slice(0, 60)}..." → editado: "${draft.slice(0, 60)}..."`);
    }

    // Rascunho da função Vendas: registra no placar e, aprovado, a etapa sugerida passa a valer
    // (no CRM; etapas de decisão 02/07/11 viram sugestão para o Wesley aprovar lá)
    const ctxV = lerContextoVendas(original?.context);
    if (original && ctxV) {
      salvarTreinamento({ phone, tipo: 'vendas', contexto: original.context, textoOriginal: original.draft, textoFinal: draft });
      // "Enviar provas" (4.14): a Iara só oferece; aceito pelo lead, vira tarefa do Wesley (1 dia útil)
      if (ctxV.provasAceitas) {
        import('../integrations/crm').then(({ registrarNaFicha }) => registrarNaFicha(phone, { tipo: 'tarefa', tarefa: {
          tipo: 'enviar_provas', titulo: 'Enviar provas ao lead', prazoDiasUteis: 1,
          detalhe: 'O lead aceitou receber decisões de casos parecidos e/ou contato de clientes. Produto: ' + (ctxV.produto || '?') + '. Pedido: "' + String(ctxV.mensagemCliente || '').slice(0, 300) + '"' } }))
          .catch(err => console.error('[vendas] tarefa provas:', err));
      }
      if (ctxV.etapaSugerida && ctxV.etapaSugerida !== ctxV.etapaAtual) {
        import('../integrations/crm').then(({ sugerirEtapa }) => sugerirEtapa(phone, ctxV.etapaSugerida, { observacao: 'Sugerido pela Iara (Vendas) ao aprovar o rascunho' + (ctxV.proximoPasso ? ': ' + ctxV.proximoPasso : '') }))
          .catch(err => console.error('[vendas] etapa sugerida:', err));
      }
    }

    // Em calibragem, aprovar NÃO envia: guarda no banco de treinamento o que a IA
    // redigiu e o que ficou depois da sua edição. Nada chega ao cliente, e o
    // histórico real da conversa não recebe uma resposta que nunca existiu.
    if (modoCalibragem()) {
      salvarTreinamento({
        phone,
        tipo: 'rascunho',
        contexto: original?.context || null,
        textoOriginal: original?.draft || draft,
        textoFinal: draft,
      });
      deletePendingApproval(id);
      req.app.locals.io?.emit('approval_sent', { id, phone, draft, calibragem: true });
      req.app.locals.io?.emit('command_log', { command: `[Calibragem] ${phone}`, response: 'Resposta guardada para treinamento — nada foi enviado', ok: true, timestamp: Date.now() });
      console.log(`[calibragem] resposta de ${phone} guardada para treinamento — NÃO enviada`);
      return res.json({ ok: true, calibragem: true });
    }

    // Aprovado com o Atendimento pausado (confirmado acima): sai como ação do Dr. Wesley, que a pausa não segura
    const r = await sendMessage(phone, draft, forcarPausa && sistemaPausado() ? { interno: true, rotulo: 'rascunho aprovado' } : { rotulo: 'rascunho aprovado', contexto: 'literal' });
    if (r.status !== 'enviado' && r.status !== 'na_fila') {
      // Não saiu: o rascunho fica na fila e nada entra na conversa como se tivesse sido enviado
      return res.status(502).json({ ok: false, status: r.status, error: 'A mensagem não saiu (' + r.status + '). O rascunho continua na fila.' });
    }
    saveMessage(phone, 'iara', draft);
    deletePendingApproval(id);
    tirarRascunhosAntigos(phone); // os outros rascunhos deste contato ficaram para trás (regra de 09/12)

    req.app.locals.io?.emit('approval_sent', { id, phone, draft });
    req.app.locals.io?.emit('message', { phone, role: 'iara', body: draft, timestamp: Date.now() });
    req.app.locals.io?.emit('command_log', { command: `[Aprovação] ${phone}`, response: draft, ok: true, timestamp: Date.now() });

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// POST /command/resumos — dispara resumos diários manualmente
commandRouter.post('/resumos', async (_req, res) => {
  try {
    // Manual: refaz os resumos e o relatório do dia anterior (mesma rotina das 06h)
    const { cronDiarioManha } = await import('../cron/resumos');
    cronDiarioManha().catch(err => console.error('[resumos] erro:', err));
    res.json({ ok: true, message: 'Geração de resumos iniciada' });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// POST /command/naorespondidos — dispara sob demanda os avisos de "não esquecemos".
// O envio automático está desligado; este endpoint existe para usar a função
// deliberadamente, quando Wesley quiser, em vez de ela rodar sozinha toda hora.
commandRouter.post('/naorespondidos', async (_req, res) => {
  try {
    const { cronNaoRespondidos } = await import('../cron/naorespondidos');
    cronNaoRespondidos().catch(err => console.error('[naorespondidos] erro:', err));
    res.json({ ok: true, message: 'Verificação de conversas sem resposta iniciada' });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// POST /command/pending/descartar-todos — limpa a fila inteira de rascunhos
commandRouter.post('/pending/descartar-todos', (req, res) => {
  try {
    const removidos = deleteAllPendingApprovals();
    req.app.locals.io?.emit('approvals_cleared', { removidos });
    console.log(`[treino] ${removidos} rascunho(s) descartado(s) de uma vez`);
    res.json({ ok: true, removidos });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ─── Avisos de audiência e prazo: confirmação antes de enviar ─────────────────

// POST /command/avisos/gerar — varre as listas e enfileira para revisão
commandRouter.post('/avisos/gerar', async (req: Request, res: Response) => {
  try {
    const { gerarAvisosParaConfirmacao } = await import('../flow/avisos');
    const dias = parseInt(String(req.body?.dias || '')) || 15;
    const r = await gerarAvisosParaConfirmacao(dias);
    req.app.locals.io?.emit('avisos_update', {});
    res.json({ ok: true, ...r });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

commandRouter.get('/avisos', (_req, res) => {
  res.json(listarAvisosPendentes().map(a => ({ ...a, datas: JSON.parse(a.datas_json || '[]') })));
});

// POST /command/avisos/:id/aprovar — só aqui a mensagem sai, com a data que
// Wesley confirmou e o texto que ele deixou
commandRouter.post('/avisos/:id/aprovar', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id);
  const { dataIso, mensagem } = req.body || {};
  try {
    const aviso = getAvisoPendente(id);
    if (!aviso || aviso.status !== 'pendente') return res.status(404).json({ error: 'Aviso não está pendente' });
    const texto = String(mensagem || aviso.mensagem || '').trim();
    if (!texto) return res.status(400).json({ error: 'Mensagem vazia' });

    // Nos processos fora da planilha o telefone chega vazio: sem ele não há
    // para quem enviar, e mandar para um número em branco seria pior que falhar
    const destino = String(req.body?.phone || aviso.phone || '').replace(/[^0-9]/g, '');
    if (destino.length < 10) {
      return res.status(400).json({ error: 'Informe o telefone do cliente (DDD + número) antes de enviar' });
    }
    if (destino !== aviso.phone || req.body?.nome) {
      atualizarContatoAviso(id, String(req.body?.nome || aviso.nome || ''), destino);
    }
    // Aprender o contato vale também ao aprovar, não só ao clicar em salvar
    salvarContatoProcesso({
      processo: aviso.processo, cardId: aviso.card_id,
      nome: String(req.body?.nome || aviso.nome || ''), phone: destino,
      partes: String(req.body?.partes || ''), juizo: String(req.body?.juizo || ''),
      posicao: String(req.body?.posicao || ''),
    });

    // Atendimento Pausado: avisa; confirmado, o aviso aprovado sai mesmo assim (antes ficava marcado como
    // enviado sem ter saído — revisão de 09/12)
    const forcarAviso = req.body?.forcar === true;
    if (sistemaPausado() && !modoCalibragem() && !forcarAviso) {
      return res.status(409).json({ error: 'O Atendimento está Pausado: nenhuma mensagem automática sai para clientes.', podeForcar: true });
    }
    const rAviso = await sendMessage(destino, texto, forcarAviso && sistemaPausado() ? { interno: true, rotulo: 'aviso aprovado' } : { rotulo: 'aviso aprovado', contexto: 'literal' });
    if (rAviso.status === 'bloqueado' || rAviso.status === 'duplicado') {
      return res.status(502).json({ error: 'O aviso não saiu (' + rAviso.status + '). Continua na fila.' });
    }
    marcarAvisoEnviado(id, String(dataIso || ''), texto);

    // Em calibragem o envio é interceptado e guardado no banco de treinamento,
    // então nada chega ao cliente e o histórico real não recebe a mensagem
    if (!modoCalibragem()) {
      saveMessage(destino, 'iara', texto);
      req.app.locals.io?.emit('message', { phone: destino, role: 'iara', body: texto, timestamp: Date.now() });
    }
    req.app.locals.io?.emit('avisos_update', {});
    res.json({ ok: true, calibragem: modoCalibragem() });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// POST /command/avisos/:id/contato — salva nome e telefone corrigidos na tela
commandRouter.post('/avisos/:id/contato', (req: Request, res: Response) => {
  const { nome, phone, mensagem, partes, juizo, posicao } = req.body || {};
  const limpo = String(phone || '').replace(/[^0-9]/g, '');
  if (limpo && (limpo.length < 10 || limpo.length > 13)) {
    return res.status(400).json({ error: 'Telefone deve ter DDD + número (10 a 13 dígitos)' });
  }
  const id = parseInt(req.params.id);
  atualizarContatoAviso(id, String(nome || ''), limpo, mensagem);
  // Guarda por processo: na próxima varredura o contato já vem preenchido
  const aviso = getAvisoPendente(id);
  if (aviso) {
    atualizarDadosAviso(id, { partes: String(partes || ''), juizo: String(juizo || ''), posicao: String(posicao || '') });
    salvarContatoProcesso({
      processo: aviso.processo, cardId: aviso.card_id,
      nome: String(nome || ''), phone: limpo,
      partes: String(partes || ''), juizo: String(juizo || ''), posicao: String(posicao || ''),
    });
  }
  req.app.locals.io?.emit('avisos_update', {});
  res.json({ ok: true, phone: limpo });
});

// POST /command/avisos/:id/refazer — reescreve a mensagem no servidor, com a
// data e os dados escolhidos. O painel tinha uma cópia do modelo em JavaScript,
// que ficou para trás quando o texto mudou: agora existe um modelo só.
commandRouter.post('/avisos/:id/refazer', async (req: Request, res: Response) => {
  try {
    const aviso = getAvisoPendente(parseInt(req.params.id));
    if (!aviso) return res.status(404).json({ error: 'Aviso não encontrado' });
    const { montarMensagem } = await import('../flow/avisos');
    const { dataIso, nome, partes, juizo } = req.body || {};
    const mensagem = montarMensagem(
      aviso.tipo,
      String(nome || aviso.nome || ''),
      String(dataIso || aviso.data_escolhida || ''),
      aviso.processo,
      { partes: String(partes ?? aviso.partes ?? ''), juizo: String(juizo ?? aviso.juizo ?? ''), momento: aviso.momento },
    );
    res.json({ ok: true, mensagem });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

commandRouter.post('/avisos/descartar-todos', (req: Request, res: Response) => {
  const removidos = descartarTodosAvisos();
  req.app.locals.io?.emit('avisos_update', {});
  console.log(`[avisos] ${removidos} aviso(s) descartado(s) de uma vez`);
  res.json({ ok: true, removidos });
});

commandRouter.post('/avisos/:id/descartar', (req: Request, res: Response) => {
  marcarAvisoDescartado(parseInt(req.params.id));
  req.app.locals.io?.emit('avisos_update', {});
  res.json({ ok: true });
});

// GET /command/contatos-processo — o que já foi aprendido na tela de avisos
commandRouter.get('/contatos-processo', (_req, res) => {
  res.json(listarContatosProcesso());
});

// GET /command/diagnostico-cards — percorre as listas de audiências e prazos e
// mostra, para cada card, o caminho inteiro: número do processo, datas achadas
// (e de onde vieram) e o cliente localizado na planilha pelo número do processo.
// Só lê; não envia nada.
commandRouter.get('/diagnostico-cards', async (req, res) => {
  try {
    const { getCardsAudiencias, getCardsPrazos } = await import('../integrations/trello');
    const { coletarDatasDoCard, extrairNumeroProcesso } = await import('../flow/dadosCard');
    const { carregarPlanilha, acharPorProcesso } = await import('../lookup/sheets');

    const dias = parseInt(String(req.query.dias || '')) || 15;
    const agora = Date.now();
    const limite = agora + dias * 86400000;
    const planilha = await carregarPlanilha(); // uma vez só, não por card

    const saida: any = { janelaDias: dias };
    for (const [rotulo, buscar] of [['audiencias', getCardsAudiencias], ['prazos', getCardsPrazos]] as const) {
      const cards = await buscar();
      // Comentários e checklists de cada card em paralelo — sequencial estourava o tempo
      const analisados = await Promise.all(cards.map(async (card: any) => {
        const processo = extrairNumeroProcesso(`${card.name || ''} ${card.desc || ''}`);
        const datas = await coletarDatasDoCard(card);
        return { card, processo, datas };
      }));

      const naJanela = analisados
        .map(a => {
          const futuras = a.datas.filter(d => {
            const t = new Date(d.dataIso).getTime();
            return t >= agora - 86400000 && t <= limite;
          });
          return { ...a, futuras };
        })
        .filter(a => a.futuras.length > 0)
        .sort((a, b) => a.futuras[0].dataIso.localeCompare(b.futuras[0].dataIso));

      saida[rotulo] = {
        totalNaLista: cards.length,
        naJanela: naJanela.length,
        cards: naJanela.map(a => {
          const cliente = a.processo ? acharPorProcesso(planilha, a.processo) : null;
          return {
            card: String(a.card.name || '').slice(0, 95),
            processo: a.processo || '(nenhum número encontrado)',
            datas: a.futuras.map(d => ({ origem: d.origem, data: d.dataIso, trecho: d.trecho.slice(0, 120) })),
            outrasDatas: a.datas.filter(d => !a.futuras.includes(d)).map(d => ({ origem: d.origem, data: d.dataIso })),
            cliente: cliente ? { nome: cliente.name, telefone: cliente.phone } : '(não localizado na planilha)',
          };
        }),
      };
    }
    res.json(saida);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// GET /command/pending — lista aprovações pendentes (modo treino)
commandRouter.get('/pending', (_req, res) => {
  res.json(getPendingApprovals());
});

// GET /command/conversations — reconstrói o estado do painel após refresh (F5)
// GET /command/buscar?q= — pesquisa em TODAS as conversas (nome, número e texto das mensagens), sem acento nem maiúscula
const semAcento = (t: unknown) => String(t ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
commandRouter.get('/buscar', (req, res) => {
  const q = semAcento(String(req.query.q || '').trim()).slice(0, 80);
  if (q.length < 2) return res.json({ contatos: [], mensagens: [] });
  const db = getDb();
  try { db.function('semacento', { deterministic: true }, semAcento); } catch { /* já registrada */ }
  const like = '%' + q.replace(/[%_]/g, ' ') + '%', dig = q.replace(/\D/g, '');
  const contatos = db.prepare(`SELECT phone, name, type, status, updated_at AS timestamp FROM sessions
    WHERE semacento(name) LIKE ? ${dig.length >= 3 ? 'OR phone LIKE ?' : ''} ORDER BY updated_at DESC LIMIT 30`).all(...(dig.length >= 3 ? [like, '%' + dig + '%'] : [like])) as any[];
  const mensagens = db.prepare(`SELECT m.phone, s.name, s.type, s.status, m.role, m.body, m.created_at AS timestamp FROM messages m LEFT JOIN sessions s ON s.phone = m.phone
    WHERE semacento(m.body) LIKE ? ORDER BY m.created_at DESC LIMIT 60`).all(like) as any[];
  res.json({ contatos, mensagens: mensagens.map(m => { const i = Math.max(0, semAcento(m.body).indexOf(q) - 30); return { ...m, body: undefined, trecho: (i > 0 ? '…' : '') + String(m.body).slice(i, i + 110) }; }) });
});
// GET /command/conversa/:phone — histórico completo de um contato (para abrir um resultado da pesquisa)
commandRouter.get('/conversa/:phone', (req, res) => {
  const db = getDb(), phone = String(req.params.phone);
  const s = db.prepare('SELECT * FROM sessions WHERE phone = ?').get(phone) as any;
  const msgs = (db.prepare('SELECT role, body, media_url as mediaUrl, created_at as timestamp FROM messages WHERE phone = ? ORDER BY created_at DESC LIMIT 800').all(phone) as any[]).reverse();
  res.json({ phone, name: s?.name || null, type: s?.type || null, status: s?.status || 'ativo', messages: msgs });
});

// GET /command/situacao/:phone — pedido do Dr. Wesley (14/12): o que a Iara sabe da situação
// do contato, para as tags no topo da conversa (independe das etiquetas do WhatsApp)
commandRouter.get('/situacao/:phone', (req, res) => {
  const db = getDb(), phone = String(req.params.phone), dig = phone.replace(/@.*/, '').replace(/\D/g, '');
  const ult = db.prepare("SELECT role, created_at AS em FROM messages WHERE phone = ? AND role IN ('client','iara','wesley') ORDER BY created_at DESC, id DESC LIMIT 1").get(phone) as any;
  const cli = db.prepare("SELECT COUNT(*) n, MAX(created_at) em, SUM(CASE WHEN media_url IS NOT NULL THEN 1 ELSE 0 END) midias FROM messages WHERE phone = ? AND role = 'client'").get(phone) as any;
  const textos = (db.prepare("SELECT body FROM messages WHERE phone = ? AND role = 'client' ORDER BY created_at DESC LIMIT 80").all(phone) as any[]).map(m => semAcento(m.body)).join(' \n ');
  const assuntos: string[] = [];
  if (/proagro/.test(textos)) assuntos.push('proagro');
  if (/\bsegur(o|adora)|apolice|sinistro/.test(textos)) assuntos.push('seguro');
  if (/divida|cedula|custeio|prorroga|alongament|renegoci|execuc|financiamento|parcela/.test(textos)) assuntos.push('dívida');
  if (/\bjuros/.test(textos)) assuntos.push('juros');
  if (/leilao/.test(textos)) assuntos.push('leilão');
  let anuncio: any = null;
  try {
    const v = [dig]; if (dig.length === 13) v.push(dig.slice(0, 4) + dig.slice(5)); if (dig.length === 12) v.push(dig.slice(0, 4) + '9' + dig.slice(4));
    const marca = v.map(() => '?').join(',');
    const a = db.prepare(`SELECT status FROM fu_anuncio WHERE phone IN (${marca}) LIMIT 1`).get(...v) as any;
    if (a) anuncio = { status: a.status, toques: (db.prepare(`SELECT COUNT(DISTINCT indice) n FROM fu_envios WHERE tipo = 'anuncio' AND phone IN (${marca}) AND status IN ('enviado','na_fila')`).get(...v) as any).n };
  } catch { /* follow-up de anúncio ainda não usado */ }
  const sess = db.prepare('SELECT status FROM sessions WHERE phone = ?').get(phone) as any;
  res.json({
    ultima: ult ? { quem: ult.role === 'client' ? 'cliente' : 'escritorio', em: ult.em * 1000 } : null,
    clienteEscreveu: (cli?.n || 0) > 0, ultimaDoCliente: cli?.em ? cli.em * 1000 : null, arquivosDoCliente: cli?.midias || 0,
    assuntos, anuncio, potencial: getSetting('lead_potencial:' + dig) === '1',
    rascunhos: (db.prepare('SELECT COUNT(*) n FROM pending_approvals WHERE phone = ?').get(phone) as any).n,
    status: sess?.status || 'ativo',
  });
});

commandRouter.get('/conversations', (_req, res) => {
  // "potencial": lead que a Iara identificou como produtor rural com problema (aparece em azul no painel)
  res.json(getActiveConversations(7).map((c: any) => ({ ...c, potencial: getSetting('lead_potencial:' + String(c.phone).replace(/\D/g, '')) === '1' })));
});

// GET /command/corrections — lista correções salvas para treinamento (edições antes de aprovar)
commandRouter.get('/corrections', (_req, res) => {
  res.json(getCorrectionsComContato(50));
});

// POST /command/takeover — Wesley assume conversa
commandRouter.post('/takeover', (req, res) => {
  const { phone } = req.body;
  upsertSession(phone, { status: 'takeover' });
  req.app.locals.io?.emit('session_update', { phone, status: 'takeover' });
  import('../vendas/vendas').then(async ({ briefingDePassagem }) => {
    const { getHistory } = await import('../memory/db');
    await briefingDePassagem(phone, getHistory(phone, 60).map((m: any) => ({ role: m.role, body: m.body })));
  }).catch(err => console.error('[takeover] briefing:', err));
  res.json({ ok: true });
});

// POST /command/handback — devolve conversa à IA
commandRouter.post('/handback', (req, res) => {
  const { phone } = req.body;
  upsertSession(phone, { status: 'ativo' });
  req.app.locals.io?.emit('session_update', { phone, status: 'ativo' });
  res.json({ ok: true });
});

// POST /command/send — envia mensagem direta de Wesley
commandRouter.post('/send', async (req, res) => {
  const { phone, message, assinarIara } = req.body;
  try {
    // Mensagem escrita pelo Wesley (painel ou CRM): sai mesmo com as respostas automáticas pausadas
    const r = await sendMessage(phone, message, { assinar: assinarIara === true, interno: true, rotulo: 'mensagem do escritório' });
    if (r.status !== 'enviado' && r.status !== 'na_fila') return res.status(502).json({ ok: false, status: r.status, erro: 'A mensagem não saiu (' + r.status + ')' });
    // Em calibragem a mensagem não saiu (ficou registrada no banco de treinamento),
    // então não entra no histórico real como se o cliente a tivesse recebido
    if (modoCalibragem()) {
      return res.json({ ok: true, calibragem: true, aviso: 'Modo calibragem: nada foi enviado ao cliente' });
    }
    saveMessage(phone, assinarIara === true ? 'iara' : 'wesley', message);
    req.app.locals.io?.emit('message', { phone, role: assinarIara === true ? 'iara' : 'wesley', body: message, timestamp: Date.now() });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// POST /command/send-document — envia documento ao contato
// A Iara escreve uma mensagem a partir de uma instrução do Wesley (não envia: devolve o texto)
commandRouter.post('/redigir', async (req, res) => {
  const phone = String(req.body?.phone || ''), instrucao = String(req.body?.instrucao || '').slice(0, 1000);
  if (!phone || !instrucao) return res.status(400).json({ erro: 'Informe o telefone e o que a Iara deve dizer' });
  try {
    const { getHistory } = await import('../memory/db');
    const { draftResponse } = await import('../responder/claude');
    const hist = getHistory(phone.replace(/\D/g, ''), 30).map((m: any) => ({ role: m.role, body: m.body }));
    const texto = await draftResponse('DESCONHECIDO', '(mensagem iniciada pelo escritório)', JSON.stringify({ instrucaoDoDrWesley: instrucao, observacao: 'Escreva a mensagem que o Dr. Wesley pediu, para enviar a este contato agora, considerando a conversa.' }), 'N', hist);
    res.json({ ok: true, texto: texto.replace(/^\u27E6incompleto\u27E7/, '') });
  } catch (err) { res.status(500).json({ erro: String(err) }); }
});

commandRouter.post('/send-document', async (req: Request, res: Response) => {
  const { phone, url, caption } = req.body;
  if (!phone || !url) return res.status(400).json({ error: 'Informe phone e url' });

  try {
    const r = await sendFile(phone, url, caption || '');
    if (r.status === 'bloqueado') return res.json({ ok: false, error: 'O sistema está pausado: o arquivo não foi enviado.' });
    if (r.status === 'calibragem') return res.json({ ok: true, aviso: 'Modo calibragem: nada foi enviado ao cliente.' });
    const rotulo = r.tipo === 'video' ? 'Vídeo' : r.tipo === 'audio' ? 'Áudio' : r.tipo === 'imagem' ? 'Imagem' : 'Documento';
    saveMessage(phone, 'iara', `[${rotulo} enviado] ${caption || r.nome || url}`);
    req.app.locals.io?.emit('message', {
      phone, role: 'iara',
      body: `📎 ${rotulo}: ${caption || r.nome || url}`,
      timestamp: Date.now()
    });
    res.json({ ok: true, tipo: r.tipo, aviso: r.aviso });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message || String(err) });
  }
});

// ─── Follow-ups v2 ────────────────────────────────────────────────────────────

// POST /command/followup — cria follow-up
commandRouter.post('/followup', (req: Request, res: Response) => {
  const { phone, message, startDate, recurrenceDays, stopCondition, stopDate } = req.body;
  if (!phone || !message || !startDate) return res.status(400).json({ error: 'Informe phone, message e startDate' });

  const id = createFollowUpV2({
    phone,
    message,
    nextSendAt: new Date(startDate),
    recurrenceDays: recurrenceDays || 0,
    stopCondition: stopCondition || 'manual',
    stopDate: stopDate ? new Date(stopDate) : undefined,
  });

  req.app.locals.io?.emit('followup_created', { id, phone, message, recurrenceDays, stopCondition });
  console.log(`[followup] criado id=${id} para ${phone}`);
  res.json({ ok: true, id });
});

// GET /command/followup/:phone — lista follow-ups de um contato
commandRouter.get('/followup/:phone', (req: Request, res: Response) => {
  res.json(getFollowUpsForPhone(req.params.phone));
});

// POST /command/followup/:id/cancel — encerra follow-up
commandRouter.post('/followup/:id/cancel', (req: Request, res: Response) => {
  updateFollowUpV2Status(parseInt(req.params.id), 'concluido');
  req.app.locals.io?.emit('followup_updated', { id: req.params.id, status: 'concluido' });
  res.json({ ok: true });
});

// POST /command/followup/:id/pause — pausa ou retoma follow-up
commandRouter.post('/followup/:id/pause', (req: Request, res: Response) => {
  const { status } = req.body; // 'pausado' ou 'ativo'
  updateFollowUpV2Status(parseInt(req.params.id), status || 'pausado');
  req.app.locals.io?.emit('followup_updated', { id: req.params.id, status });
  res.json({ ok: true });
});

// ─── Modo Ausência ────────────────────────────────────────────────────────────

// Botão do topo das Conversas: só mostra se há ausência valendo; a tela fica em Central → Ausência (30/12)
commandRouter.get('/ausencia', async (_req, res) => { const m = (await import('../ausencia/ausencia')).ausenciaDoWesley(); res.json({ ativo: !!m, mensagem: m || '' }); });

const verAusencias = async () => {
  const a = await import('../ausencia/ausencia'); const c = a.configAusencias();
  const tipos = ['temporaria', 'ferias', 'horario'] as const;
  return {
    numeroUrgencia: (await import('../config/ajustes')).numero('wesley'),
    config: c, frases: a.FRASES, motivos: a.MOTIVOS, emVigor: a.avisoEmVigor()?.tipo || null,
    situacao: Object.fromEntries(tipos.map(t => [t, a.situacao(t, c)])), previa: Object.fromEntries(tipos.map(t => [t, a.montarAviso(t, c)])),
    alertas: a.alertasAusencia(c, { secretaria: (await import('../vendas/vendas')).secretariaLigada(), pausado: sistemaPausado() }),
  };
};
const TIPOS_AUSENCIA = ['temporaria', 'ferias', 'horario'];
commandRouter.get('/ausencias', async (_req, res) => res.json(await verAusencias()));
commandRouter.post('/ausencias/:tipo', async (req, res) => {
  const tipo = String(req.params.tipo); if (!TIPOS_AUSENCIA.includes(tipo)) return res.status(404).json({ erro: 'Tipo de ausência desconhecido.' });
  const a = await import('../ausencia/ausencia');
  a.salvarAusencia(tipo as any, req.body || {});
  const m = a.ausenciaDoWesley();
  req.app.locals.io?.emit('ausencia_update', { ativo: !!m, mensagem: m || '' });
  console.log(`[ausencia] ${tipo}: ${a.situacao(tipo as any)}`);
  res.json(await verAusencias());
});
// Prévia do que está na tela, antes de salvar
commandRouter.post('/ausencias/:tipo/previa', async (req, res) => {
  const tipo = String(req.params.tipo) as 'temporaria' | 'ferias' | 'horario'; if (!TIPOS_AUSENCIA.includes(tipo)) return res.status(404).json({ erro: 'Tipo de ausência desconhecido.' });
  const a = await import('../ausencia/ausencia'); const c = a.configAusencias(); Object.assign(c[tipo], req.body || {});
  try { res.json({ texto: a.montarAviso(tipo, c) }); } catch { res.json({ texto: '' }); }
});

// ─── Modo calibragem: treinar sem que nada chegue ao cliente ───────────────────
// Recebe, interpreta e redige normalmente; toda resposta vai para o banco de
// treinamento em vez do WhatsApp. Resumos, notas e Drive seguem funcionando.

commandRouter.get('/calibragem', (_req, res) => {
  res.json({ ativo: modoCalibragem(), ...contarTreinamento() });
});

commandRouter.post('/calibragem/ativar', (req: Request, res: Response) => {
  setSetting('modo_calibragem', '1');
  req.app.locals.io?.emit('calibragem_update', { ativo: true });
  console.log('[calibragem] LIGADA — nenhuma mensagem será enviada a clientes');
  res.json({ ok: true, ativo: true });
});

commandRouter.post('/calibragem/desativar', (req: Request, res: Response) => {
  setSetting('modo_calibragem', '0');
  req.app.locals.io?.emit('calibragem_update', { ativo: false });
  console.log('[calibragem] DESLIGADA — envios normais retomados');
  res.json({ ok: true, ativo: false });
});

// GET /command/treinamento — registros de calibração (também em CSV, ?formato=csv)
commandRouter.get('/treinamento', (req: Request, res: Response) => {
  const registros = listarTreinamento(parseInt(String(req.query.limit || '')) || 200);
  if (req.query.formato === 'csv') {
    const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const linhas = [
      'data,telefone,tipo,editado,contexto,texto_original,texto_final',
      ...registros.map(r => [
        new Date(r.created_at * 1000).toLocaleString('pt-BR', { timeZone: process.env.TZ_APP || 'America/Sao_Paulo' }),
        r.phone, r.tipo, r.editado ? 'sim' : 'nao', r.contexto, r.texto_original, r.texto_final,
      ].map(esc).join(',')),
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="calibragem-iara.csv"');
    return res.send('﻿' + linhas.join('\n'));
  }
  res.json({ ...contarTreinamento(), registros });
});

// ─── Ativar/Desativar a secretária (Iara) ──────────────────────────────────────
// Enquanto pausada, nenhuma mensagem sai para o WhatsApp (webhook, crons e painel
// continuam recebendo e processando normalmente, só o envio real é bloqueado)

// GET /command/secretaria — retorna se a secretária está ativa
commandRouter.get('/secretaria', (_req, res) => {
  res.json({ ativa: !sistemaPausado() });
});

// POST /command/secretaria/pausar — desativa a secretária
commandRouter.post('/secretaria/pausar', (req: Request, res: Response) => {
  setSetting('sistema_pausado', '1');
  req.app.locals.io?.emit('secretaria_update', { ativa: false });
  console.log('[secretaria] PAUSADA pelo painel');
  res.json({ ok: true, ativa: false });
});

// POST /command/secretaria/ativar — reativa a secretária
commandRouter.post('/secretaria/ativar', (req: Request, res: Response) => {
  setSetting('sistema_pausado', '0');
  req.app.locals.io?.emit('secretaria_update', { ativa: true });
  console.log('[secretaria] REATIVADA pelo painel');
  res.json({ ok: true, ativa: true });
});

// ─── Grupos: quais têm atendimento por IA ativado ──────────────────────────────

// GET /command/groups — lista grupos já vistos e se estão ativos
commandRouter.get('/groups', (_req, res) => {
  res.json(getGroups());
});

// POST /command/groups/:groupId/activate — Iara passa a responder neste grupo
commandRouter.post('/groups/:groupId/activate', (req: Request, res: Response) => {
  setGroupActive(req.params.groupId, true);
  req.app.locals.io?.emit('group_update', { groupId: req.params.groupId, active: true });
  console.log('[groups] ativado:', req.params.groupId);
  res.json({ ok: true });
});

// POST /command/groups/:groupId/deactivate — Iara para de responder neste grupo
commandRouter.post('/groups/:groupId/deactivate', (req: Request, res: Response) => {
  setGroupActive(req.params.groupId, false);
  req.app.locals.io?.emit('group_update', { groupId: req.params.groupId, active: false });
  console.log('[groups] desativado:', req.params.groupId);
  res.json({ ok: true });
});

async function executeCommand(parsed: any, io: any): Promise<any> {
  const { action, params } = parsed;

  switch (action) {
    case 'send_message': {
      // Ordem do Dr. Wesley pelo painel: só entra na conversa se de fato saiu (com o Atendimento pausado
      // a mensagem era descartada e mesmo assim aparecia como enviada — revisão de 09/12)
      const r = await sendMessage(params.phone, params.message, { rotulo: 'ordem do Dr. Wesley', contexto: 'literal' });
      if (r.status !== 'enviado' && r.status !== 'na_fila') return { sent: false, status: r.status };
      saveMessage(params.phone, 'iara', params.message);
      io?.emit('message', { phone: params.phone, role: 'iara', body: params.message, timestamp: Date.now() });
      return { sent: true };
    }

    case 'update_trello': {
      const card = await buscarCardTrello(params.cardName);
      if (card && params.note) await adicionarNotaCard(card.id, params.note);
      return { updated: !!card };
    }

    case 'create_lead':
      await criarCardLead({ name: params.name, phone: params.phone, summary: params.summary, type: 'LEAD_MANUAL' });
      return { created: true };

    case 'search_process': {
      const djen = await consultarDjen(params.query);
      return { result: djen };
    }

    case 'pause_contact':
      upsertSession(params.phone, { status: 'pausado' });
      io?.emit('session_update', { phone: params.phone, status: 'pausado' });
      return { paused: true };

    case 'resume_contact':
      upsertSession(params.phone, { status: 'ativo' });
      io?.emit('session_update', { phone: params.phone, status: 'ativo' });
      return { resumed: true };

    case 'set_instruction':
      setContactInstruction(params.phone, params.instruction);
      return { set: true };

    case 'schedule_followup': {
      const scheduledAt = new Date();
      scheduledAt.setDate(scheduledAt.getDate() + (params.days || 3));
      scheduleFollowUp(params.phone, params.message, scheduledAt);
      return { scheduled: scheduledAt.toLocaleDateString('pt-BR') };
    }

    default:
      return { unknown: true };
  }
}

// ─── Envios perdidos ─────────────────────────────────────────────────────────

// Teste dos modelos em produção: classifica e redige uma resposta de exemplo,
// sem enviar nada a ninguém. Usado para conferir os modelos depois de uma troca.
commandRouter.post('/teste-ia', async (_req, res) => {
  const { classifyContact } = await import('../classifier/groq');
  const { draftResponse, parseCommand } = await import('../responder/claude');
  const { modeloDa } = await import('../ia');
  const msg = 'Boa tarde, tive o Proagro negado na safra de soja e queria saber se vocês podem me ajudar';
  const t0 = Date.now();
  try {
    const classificacao = await classifyContact({ phone: '0000000000000', found: false, messageText: msg });
    const t1 = Date.now();
    const resposta = await draftResponse(classificacao.type, msg, '(teste automático, sem dados do sistema)', 'M', []);
    const t2 = Date.now();
    const comando = await parseCommand('Responda: ok, vou verificar', '{"activePhone":"0000000000000"}');
    res.json({ modelos: { rapido: modeloDa('rapido'), resposta: modeloDa('resposta') }, classificacao, ms_classificacao: t1 - t0, resposta, ms_resposta: t2 - t1, comando });
  } catch (err: any) {
    res.status(500).json({ erro: String(err?.message || err) });
  }
});

// Backup manual e estado do vigia (botões no painel)
commandRouter.post('/backup', async (_req, res) => {
  const { executarBackup } = await import('../cron/backup');
  res.json(await executarBackup());
});
commandRouter.post('/monitor', async (_req, res) => {
  const { executarMonitor } = await import('../cron/monitor');
  res.json(await executarMonitor());
});

// Custo estimado de IA por dia, função e modelo (últimos 30 dias)
commandRouter.get('/crm-ficha/:phone', async (req, res) => {
  const { fichaDoCRM } = await import('../integrations/crm');
  const f = await fichaDoCRM(req.params.phone);
  res.status(f ? 200 : 502).json(f ?? { erro: 'CRM não respondeu' });
});

commandRouter.get('/buscar', async (req, res) => {
  const { buscarConversas } = await import('../memory/busca');
  const q = String(req.query.q || '');
  const dia = (s: unknown, fim: boolean) => /^\d{4}-\d{2}-\d{2}$/.test(String(s)) ? Date.parse(String(s) + (fim ? 'T23:59:59-03:00' : 'T00:00:00-03:00')) : undefined;
  try {
    res.json(buscarConversas(q, { phone: req.query.phone ? String(req.query.phone) : undefined, desde: dia(req.query.de, false), ate: dia(req.query.ate, true), limite: Number(req.query.limite) || 30 }));
  } catch (err) { res.status(400).json({ erro: 'Busca inválida: ' + (err as Error).message }); }
});

function lerContextoVendas(ctx?: string | null): any {
  try { const j = JSON.parse(ctx || ''); return j && j.funcao === 'vendas' ? j : null; } catch { return null; }
}

// Função Vendas: posição (desligada / treino / ligada) e placar do treino
commandRouter.get('/vendas', async (_req, res) => {
  const { posicaoVendas } = await import('../vendas/vendas');
  const { getSetting } = await import('../memory/db');
  res.json({ posicao: posicaoVendas(), desde: JSON.parse(getSetting('funcao_vendas_desde') || 'null') });
});
commandRouter.post('/vendas', async (req, res) => {
  const p = String(req.body?.posicao || '');
  if (!['desligada', 'treino', 'ligada'].includes(p)) return res.status(400).json({ erro: 'posição inválida' });
  const { definirPosicaoVendas } = await import('../vendas/vendas');
  definirPosicaoVendas(p as any, (req as any).usuario?.login || 'painel');
  res.json({ ok: true, posicao: p });
});
// Envio de iniciativa do escritório vindo do CRM (lembrete da agenda etc.): passa pela pausa,
// descadastro, limites, intervalo e janela (5.4)
// Auditoria: o que a Iara registrou num dia (log por assunto, erros, rotinas, números). Lido pelo CRM.
commandRouter.get('/auditoria', async (req, res) => {
  const { relatorioDoDia, diaSP } = await import('../auditoria/coleta');
  const dia = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.dia || '')) ? String(req.query.dia) : diaSP();
  res.json(relatorioDoDia(dia));
});
// "Responder agora": faz a Iara responder à última mensagem do contato (para quem ficou sem resposta)
export async function responderAgora(telefone: string): Promise<{ ok: true; mensagem: string } | { erro: string }> {
  const phone = String(telefone).replace(/\D/g, '');
  const { getDb, acumularNaJanela, getSession, setSetting } = await import('../memory/db');
  const ult = getDb().prepare("SELECT body FROM messages WHERE phone = ? AND role = 'client' ORDER BY created_at DESC, id DESC LIMIT 1").get(phone) as any;
  if (!ult) return { erro: 'Este contato não tem mensagem recebida.' };
  setSetting('responder_agora:' + phone, String(Date.now()));
  acumularNaJanela(phone, String(ult.body || ''), (getSession(phone) as any)?.name || undefined, 1);
  return { ok: true, mensagem: String(ult.body || '').slice(0, 120) };
}
commandRouter.post('/responder-agora/:phone', async (req, res) => {
  const r = await responderAgora(req.params.phone);
  if ('erro' in r) return res.status(404).json(r);
  res.json({ ...r, respostaEm: 'cerca de 1 a 2 minutos' });
});
// Marca (ou desmarca) à mão um lead como "com potencial" (cor azul no painel e entra no relatório das 21h)
commandRouter.post('/potencial/:phone', async (req, res) => {
  const phone = String(req.params.phone).replace(/\D/g, '');
  const pot = req.body?.potencial !== false;
  const { setSetting } = await import('../memory/db');
  setSetting('lead_potencial:' + phone, pot ? '1' : '0');
  const { registrarNaFicha } = await import('../integrations/crm');
  await registrarNaFicha(phone, { tipo: 'perfil_agro', agricultor: req.body?.agricultor === 'nao' ? 'nao' : 'sim', planta: req.body?.planta || null, problema: req.body?.problema || null, potencial: pot, manual: true }).catch(() => {});
  res.json({ ok: true, potencial: pot });
});
// Nome do contato escrito à mão (campo ao lado do número): fica fixo e vai para o CRM
commandRouter.post('/contato/:phone/nome', async (req, res) => {
  const r = (await import('../contatos/nomes')).fixarNome(String(req.params.phone).replace(/\D/g, ''), String(req.body?.nome || ''));
  res.status(r.erro ? 400 : 200).json(r);
});
// Clientes da planilha de processos → etiqueta "Clientes Processos ativos". GET simula; POST aplica (em segundo plano).
commandRouter.get('/clientes/planilha', async (_req, res) => { const m = await import('../contatos/nomes'); res.json(Object.assign(await m.marcarClientesDaPlanilha(false), { ultima: m.ultimaMarcacao })); });
commandRouter.post('/clientes/planilha', async (_req, res) => res.json(await (await import('../contatos/nomes')).marcarClientesDaPlanilha(true)));
commandRouter.post('/nomes/preencher', async (_req, res) => res.json({ ok: true, preenchidos: await (await import('../contatos/nomes')).preencherNomesQueFaltam(300) }));
// Audiências do Trello num dia (para a lista noturna da agenda, montada pelo CRM)
commandRouter.get('/audiencias', async (req, res) => {
  const ok = (x: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''));
  if (ok(req.query.de) && ok(req.query.ate)) {
    try { return res.json({ ok: true, de: req.query.de, ate: req.query.ate, audiencias: await (await import('../cron/audiencias')).audienciasEntre(String(req.query.de), String(req.query.ate)) }); }
    catch (e: any) { return res.status(502).json({ erro: e?.message || 'Trello não respondeu' }); }
  }
  const dia = String(req.query.dia || '');
  if (!ok(dia)) return res.status(400).json({ erro: 'Informe dia=AAAA-MM-DD ou de= e ate=' });
  try { res.json({ ok: true, dia, audiencias: await (await import('../cron/audiencias')).audienciasDoDia(dia) }); }
  catch (e: any) { res.status(502).json({ erro: e?.message || 'Trello não respondeu' }); }
});
// Botão "Enviar ao agendador" da Agenda: manda ao robô agendador o pedido de um compromisso escolhido
commandRouter.post('/agendador/enviar', async (req, res) => {
  const { nome, tel, inicio } = req.body || {};
  const t = Date.parse(String(inicio || ''));
  if (isNaN(t)) return res.status(400).json({ erro: 'Data inválida.' });
  const { numero: numeroAjuste } = await import('../config/ajustes');
  const { sendMessage } = await import('../responder/send');
  const quando = new Date(t).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const quem = [String(nome || '').trim(), String(tel || '').replace(/\D/g, '')].filter(Boolean).join(' — ') || 'contato';
  try { await sendMessage(numeroAjuste('agenda'), `Agendar compromisso com ${quem} em ${quando}`, { assinar: false, interno: true } as any); res.json({ ok: true }); }
  catch (e: any) { console.error('[agenda] envio ao agendador:', e?.message); res.status(502).json({ erro: 'Não consegui enviar ao agendador. Tente de novo.' }); }
});
commandRouter.post('/enviar-proativo', async (req, res) => {
  const { enviarProativo } = await import('../vendas/disparo');
  const { phone, message, prioridade, tipo } = req.body || {};
  if (!phone || !message) return res.status(400).json({ erro: 'phone e message' });
  const r = await enviarProativo(String(phone), String(message), { prioridade: ['lead_ativo', 'posvenda', 'campanha'].includes(prioridade) ? prioridade : 'posvenda', tipo: String(tipo || 'crm') });
  if (r.status === 'enviado' || r.status === 'na_fila') saveMessage(String(phone), 'iara', String(message));
  res.json({ ok: r.status === 'enviado' || r.status === 'na_fila', ...r });
});
// Ajustes da Iara (telefones, horários das rotinas, listas de palavras) e manutenção
commandRouter.get('/ajustes', async (_req, res) => res.json({ ...(await import('../config/ajustes')).tudo(), avisarAgendador: getSetting('avisar_agendador') === '1' }));
commandRouter.post('/ajustes/agendador', (req, res) => { setSetting('avisar_agendador', req.body?.ligado === true ? '1' : '0'); res.json({ ok: true, ligado: req.body?.ligado === true }); });
commandRouter.post('/ajustes', async (req, res) => { const r = (await import('../config/ajustes')).salvar(req.body || {}); res.status((r as any).erro ? 400 : 200).json(r); });
commandRouter.post('/manutencao/:acao', async (req, res) => {
  try {
    const a = req.params.acao;
    if (a === 'backup') { const m: any = await import('../cron/backup'); return res.json({ ok: true, r: await m.executarBackup() }); }
    if (a === 'resumos') { const m: any = await import('../cron/resumos'); await m.cronResumosDiarios(); return res.json({ ok: true }); }
    if (a === 'monitor') { const m: any = await import('../cron/monitor'); await m.executarMonitor(); return res.json({ ok: true, status: m.statusAtual() }); }
    if (a === 'avisos') { const m: any = await import('../flow/avisos'); return res.json({ ok: true, r: await m.gerarAvisosParaConfirmacao() }); }
    res.status(400).json({ erro: 'ação desconhecida' });
  } catch (e) { res.status(500).json({ erro: (e as Error).message }); }
});
// ===== Follow-up unificado (6/12): uma tela só para todos os follow-ups =====
commandRouter.get('/fu', async (_req, res) => {
  const fu = await import('../followup/motor'); const { consumoHoje } = await import('../vendas/disparo'); const { regrasDeLinhaLigadas, linhaIaraAtiva } = await import('../config/linhas');
  const pub = await fu.publico(true);
  res.json({ geral: fu.geralLigado(), tipos: await fu.resumo(), etapas: pub.etapas, etiquetas: pub.etiquetas, periodos: fu.PERIODOS, grupos: fu.GRUPOS_PUBLICO, links: fu.links(),
    protecao: { ...consumoHoje(), regrasLinha: regrasDeLinhaLigadas(), linhaIaraAtiva: linhaIaraAtiva() }, treino: (await import('../responder/send')).modoCalibragem(), pausado: (await import('../responder/send')).sistemaPausado() });
});
// Follow-up do lead de anúncio que não respondeu (12/12): interruptor e lista
commandRouter.get('/fu/anuncio', async (_req, res) => { const m = await import('../followup/anuncio'); const pub = await (await import('../followup/motor')).publico();
  res.json({ ligado: m.anuncioLigado(), config: m.configAnuncio(), padrao: m.TEXTOS_ANUNCIO, hoje: m.feitosHojeAnuncio(), etiquetas: pub.etiquetas || [], contatos: m.listaAnuncio() }); });
commandRouter.post('/fu/anuncio/config', async (req, res) => { const r = (await import('../followup/anuncio')).salvarConfigAnuncio(req.body || {}); res.status('erro' in r ? 400 : 200).json(r); });
commandRouter.post('/fu/anuncio/parar', async (req, res) => res.json((await import('../followup/anuncio')).pararAnuncio(String(req.body?.phone || ''))));
commandRouter.post('/fu/anuncio', async (req, res) => { (await import('../followup/anuncio')).ligarAnuncio(req.body?.ligado === true); res.json({ ok: true }); });
commandRouter.post('/fu/geral', async (req, res) => { (await import('../followup/motor')).ligarGeral(req.body?.ligado === true); res.json({ ok: true }); });
commandRouter.post('/fu/tipo', async (req, res) => {
  const fu = await import('../followup/motor'); const t = req.body?.tipo; if (!t || typeof t !== 'object') return res.status(400).json({ erro: 'tipo' });
  const lista = fu.tipos(); const i = lista.findIndex(x => x.id === t.id);
  if (i >= 0) lista[i] = { ...lista[i], ...t }; else lista.push(t);
  const salvos = fu.salvarTipos(lista); res.json({ ok: true, tipo: salvos[i >= 0 ? i : salvos.length - 1] });
});
commandRouter.post('/fu/tipo/remover', async (req, res) => { const fu = await import('../followup/motor'); fu.salvarTipos(fu.tipos().filter(x => x.id !== String(req.body?.id || ''))); res.json({ ok: true }); });
commandRouter.get('/fu/publico/:id', async (req, res) => res.json(await (await import('../followup/motor')).listaDoTipo(String(req.params.id))));
commandRouter.post('/fu/testar', async (req, res) => {
  try { res.json(await (await import('../followup/motor')).testar(req.body?.tipo || {}, Number(req.body?.indice) || 0, req.body?.phone ? String(req.body.phone) : undefined)); }
  catch (e) { res.status(502).json({ erro: 'A Iara não conseguiu escrever agora: ' + (e as Error).message }); }
});
commandRouter.post('/fu/links', async (req, res) => {
  const { salvarConfigRelac } = await import('../vendas/relacionamento'); const b = req.body || {}, c: any = {};
  for (const [k, d] of [['grupo', 'linkGrupo'], ['avaliacao', 'linkAvaliacao']]) if (typeof b[k] === 'string') { const v = b[k].trim(); if (v && !/^https:\/\//.test(v)) return res.status(400).json({ erro: 'O link deve começar com https://' }); c[d] = v; }
  salvarConfigRelac(c); res.json({ ok: true });
});
// ===== Saudação de lead: texto ou áudio (Central → Saudação, 30/12) =====
const verSaudacao = async () => {
  const s = await import('../saudacao/lead'); const c = s.configSaudacao();
  return { formato: c.formato, texto: c.texto, padrao: s.TEXTO_PADRAO, audio: s.caminhoDoAudio() ? c.audio : null, alertas: s.alertasSaudacao(c) };
};
commandRouter.get('/saudacao-lead', async (_req, res) => res.json(await verSaudacao()));
commandRouter.post('/saudacao-lead', async (req, res) => { (await import('../saudacao/lead')).salvarSaudacao(req.body || {}); res.json(await verSaudacao()); });
commandRouter.get('/saudacao-lead/audio', async (_req, res) => {
  const p = (await import('../saudacao/lead')).caminhoDoAudio();
  if (!p) return res.status(404).end();
  res.setHeader('Cache-Control', 'no-store'); res.sendFile(require('path').resolve(p));
});
commandRouter.post('/saudacao-lead/audio', express.raw({ type: () => true, limit: '30mb' }), async (req, res) => {
  try {
    const r = await (await import('../saudacao/lead')).guardarAudio(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
    if (r.erro) return res.status(400).json(r);
    res.json(await verSaudacao());
  } catch (e) { res.status(500).json({ erro: (e as Error).message }); }
});
commandRouter.post('/saudacao-lead/audio/remover', async (_req, res) => { (await import('../saudacao/lead')).removerAudio(); res.json(await verSaudacao()); });
commandRouter.post('/saudacao-lead/teste', async (req, res) => {
  try {
    const s = await import('../saudacao/lead'); const tel = (await import('../config/ajustes')).numero('wesley');
    if (!tel) return res.status(400).json({ erro: 'O número do Dr. Wesley não está cadastrado em Ajustes.' });
    if (req.body?.formato === 'audio' && !s.caminhoDoAudio()) return res.status(400).json({ erro: 'Ainda não há áudio salvo.' });
    const r = await sendMessage(tel, req.body?.formato === 'audio' ? s.corpoDoAudio() : s.configSaudacao().texto, { interno: true, assinar: false, rotulo: 'teste da saudação' });
    res.json({ status: r.status });
  } catch (e) { res.status(500).json({ erro: 'Não saiu: ' + (e as Error).message }); }
});
// ===== Aviso de golpe e convite ao grupo (tela própria, 10/12) =====
commandRouter.get('/aviso-golpe', async (_req, res) => {
  try {
    const g = await import('../aviso/golpe'); const fu = await import('../followup/motor');
    const cfg = g.config(); const pub = await fu.publico();
    res.json({ config: cfg, periodicidades: g.PERIODICIDADES, etapas: pub.etapas, etiquetas: pub.etiquetas, linkGrupo: fu.links().grupo, urlMidia: cfg.midia.arquivo ? '/midia/' + cfg.midia.arquivo : '', alertas: await g.alertas(cfg), situacao: await g.situacaoGeral(), rodada: g.ultimaRodada() });
  } catch (e) { res.status(500).json({ erro: (e as Error).message }); }
});
commandRouter.post('/aviso-golpe', async (req, res) => {
  const g = await import('../aviso/golpe'); const b = req.body || {}; const c: any = {};
  for (const k of ['ativo', 'textos', 'modoTexto', 'gatilhoAndamento', 'esperaMin', 'etiquetas', 'numeros', 'periodicidade', 'limiteDia', 'permitirRepetido', 'linha']) if (k in b) c[k] = b[k];
  if (b.midia && typeof b.midia === 'object') c.midia = { legenda: b.midia.legenda, ordem: b.midia.ordem };
  const cfg = g.salvarConfig(c); res.json({ ok: true, config: cfg, alertas: await g.alertas(cfg) });
});
commandRouter.post('/aviso-golpe/midia', async (req, res) => {
  const g = await import('../aviso/golpe'); const b = req.body || {};
  const r = await g.guardarMidia(String(b.nome || ''), String(b.mime || ''), String(b.base64 || ''), b.legenda, b.ordem);
  res.status(r.erro ? 400 : 200).json(r);
});
// Mesmo envio de arquivo, mas com o arquivo puro no corpo (sem base64 em JSON): passa pelo painel único
// sem o limite de tamanho do JSON do CRM (vídeo de 40 MB dava erro 413 em 10/12)
commandRouter.post('/aviso-golpe/midia-arquivo', express.raw({ type: () => true, limit: '200mb' }), async (req, res) => {
  const g = await import('../aviso/golpe'); const q = req.query as any;
  const r = await g.guardarMidia(String(q.nome || ''), String(q.mime || ''), Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), q.legenda != null ? String(q.legenda) : undefined, q.ordem != null ? String(q.ordem) : undefined);
  res.status(r.erro ? 400 : 200).json(r);
});
commandRouter.post('/aviso-golpe/midia/remover', async (_req, res) => res.json((await import('../aviso/golpe')).removerMidia()));
commandRouter.post('/aviso-golpe/enviar', async (req, res) => {
  try { const r = await (await import('../aviso/golpe')).enviarAgora(String(req.body?.phone || ''), req.body?.forcar === true, (req as any).usuario?.login || 'painel'); res.status(r.erro ? 400 : 200).json(r); }
  catch (e) { res.status(500).json({ erro: (e as Error).message }); }
});
commandRouter.post('/aviso-golpe/teste', async (req, res) => {
  try { const r = await (await import('../aviso/golpe')).testeParaMim(req.body?.indice != null ? Number(req.body.indice) : undefined); res.status(r.erro ? 400 : 200).json(r); }
  catch (e) { res.status(500).json({ erro: (e as Error).message }); }
});
commandRouter.post('/aviso-golpe/previa', async (req, res) => {
  try { const g = await import('../aviso/golpe'); const cfg = { ...g.config(), ...(req.body?.config || {}) }; res.json(await g.montarTexto(cfg, 'João', req.body?.indice != null ? Number(req.body.indice) : undefined)); }
  catch (e) { res.status(500).json({ erro: (e as Error).message }); }
});
// Incluir um contato à mão num follow-up (botão no cartão do contato)
commandRouter.get('/fu/manual/:phone', async (req, res) => { const fu = await import('../followup/motor'); res.json({ ...fu.manualDe(String(req.params.phone)), tipos: fu.tipos().map(t => ({ id: t.id, nome: t.nome, mensagens: t.mensagens.length, ativo: t.ativo })) }); });
commandRouter.post('/fu/manual', async (req, res) => { const r = (await import('../followup/motor')).incluirManual(String(req.body?.phone || ''), String(req.body?.tipo || ''), (req as any).usuario?.login || 'painel'); res.status((r as any).erro ? 400 : 200).json(r); });
commandRouter.post('/fu/manual/retirar', async (req, res) => res.json((await import('../followup/motor')).retirarManual(String(req.body?.phone || ''))));

// ===== Pendências com um contato (8/12) =====
commandRouter.get('/pendencias', async (req, res) => { const p = await import('../followup/pendencias'); res.json({ lista: p.listar(req.query.phone ? { phone: String(req.query.phone) } : undefined), tipos: p.TIPOS_PENDENCIA, cada: p.CADA, linhaIaraAtiva: (await import('../config/linhas')).linhaIaraAtiva() }); });
commandRouter.post('/pendencias', async (req, res) => { const r: any = (await import('../followup/pendencias')).criar(req.body || {}, (req as any).usuario?.login || 'painel'); res.status(r.erro ? 400 : 200).json(r); });
commandRouter.post('/pendencias/previa', async (req, res) => { try { res.json(await (await import('../followup/pendencias')).previa(req.body || {})); } catch (e) { res.status(502).json({ erro: 'A Iara não conseguiu escrever agora: ' + (e as Error).message }); } });
commandRouter.post('/pendencias/:id', async (req, res) => { const r: any = (await import('../followup/pendencias')).editar(Number(req.params.id), req.body || {}); res.status(r.erro ? 400 : 200).json(r); });
commandRouter.post('/pendencias/:id/:acao', async (req, res) => { const r: any = (await import('../followup/pendencias')).acao(Number(req.params.id), String(req.params.acao)); res.status(r.erro ? 400 : 200).json(r); });

// ===== Prospecção ativa por lista (7/12) =====
commandRouter.get('/prospeccao', async (_req, res) => { const p = await import('../followup/prospeccao'); const { linhaProspeccaoAtiva } = await import('../config/linhas'); const { modoCalibragem, sistemaPausado } = await import('../responder/send');
  res.json({ listas: p.listas(), limite: p.limiteDiario(), numeroLigado: linhaProspeccaoAtiva(), treino: modoCalibragem(), pausado: sistemaPausado() }); });
commandRouter.post('/prospeccao/analisar', async (req, res) => { const a: any = await (await import('../followup/prospeccao')).analisar(Array.isArray(req.body?.linhas) ? req.body.linhas : []); if (a.prontos) { a.amostra = a.prontos.slice(0, 8); a.prontos = a.prontos.length; } res.json(a); });
commandRouter.post('/prospeccao/importar', async (req, res) => { const r: any = await (await import('../followup/prospeccao')).importar(String(req.body?.nome || ''), Array.isArray(req.body?.linhas) ? req.body.linhas : [], (req as any).usuario?.login || 'painel'); res.status(r.erro ? 400 : 200).json(r); });
commandRouter.post('/prospeccao/lista/:id', async (req, res) => { const r: any = (await import('../followup/prospeccao')).salvarLista(Number(req.params.id), req.body || {}); res.status(r.erro ? 400 : 200).json(r); });
commandRouter.post('/prospeccao/lista/:id/remover', async (req, res) => res.json((await import('../followup/prospeccao')).removerLista(Number(req.params.id))));
commandRouter.get('/prospeccao/lista/:id/contatos', async (req, res) => res.json((await import('../followup/prospeccao')).contatosDaLista(Number(req.params.id))));
commandRouter.post('/prospeccao/limite', async (req, res) => { (await import('../followup/prospeccao')).salvarLimite(Number(req.body?.limite)); res.json({ ok: true }); });
commandRouter.post('/prospeccao/testar', async (req, res) => {
  try { const p = await import('../followup/prospeccao'); const b = req.body || {}; const out: string[] = [];
    for (const ex of (Array.isArray(b.exemplos) ? b.exemplos : []).slice(0, 2)) { const t = await p.variar(String(b.modelo || ''), ex.nome || null, ex.dados || {}, b.segunda === true); if (t) out.push(t); }
    res.json({ textos: out }); } catch (e) { res.status(502).json({ erro: 'A Iara não conseguiu escrever agora: ' + (e as Error).message }); }
});

// Nome da atendente (como ela se apresenta ao cliente)
commandRouter.get('/atendente', async (_req, res) => { const { nomeAtendente } = await import('../responder/send'); res.json({ nome: nomeAtendente() }); });
commandRouter.post('/atendente', async (req, res) => {
  const nome = String(req.body?.nome || '').replace(/\s+/g, ' ').trim();
  if (nome.length < 2 || nome.length > 30 || !/^[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ .'-]*$/.test(nome)) return res.status(400).json({ erro: 'Use de 2 a 30 letras (sem números nem símbolos).' });
  setSetting('nome_atendente', nome); res.json({ ok: true, nome });
});
commandRouter.get('/funcao-secretaria', async (_req, res) => {
  const { secretariaLigada } = await import('../vendas/vendas');
  const { getSetting } = await import('../memory/db');
  res.json({ ligada: secretariaLigada(), desde: JSON.parse(getSetting('funcao_secretaria_desde') || 'null') });
});
commandRouter.post('/funcao-secretaria', async (req, res) => {
  const { definirSecretaria } = await import('../vendas/vendas');
  definirSecretaria(req.body?.ligada !== false, (req as any).usuario?.login || 'painel');
  res.json({ ok: true, ligada: req.body?.ligada !== false });
});
commandRouter.get('/vendas/escopo', async (_req, res) => {
  const { escopoVendas } = await import('../vendas/vendas');
  const { configDoCRM } = await import('../integrations/crm');
  const cfg: any = await configDoCRM();
  res.json({ escopo: escopoVendas(), produtos: ((cfg?.produtos?.produtos) || []).map((p: any) => p.nome) });
});
commandRouter.post('/vendas/escopo', async (req, res) => {
  const { definirEscopoVendas, escopoVendas } = await import('../vendas/vendas');
  definirEscopoVendas({ produtos: req.body?.produtos || [], numeros: req.body?.numeros || [] });
  res.json({ ok: true, escopo: escopoVendas() });
});
commandRouter.post('/vendas/reprocessar', async (req, res) => {
  const { reprocessarConversas } = await import('../vendas/vendas');
  const limite = Math.min(30, Math.max(1, Number(req.body?.limite) || 10));
  res.json(await reprocessarConversas(limite));
});
commandRouter.post('/vendas/comparacoes/limpar', async (_req, res) => {
  const { limparComparacoes } = await import('../vendas/vendas');
  res.json({ removidas: limparComparacoes() });
});
commandRouter.get('/vendas/comparacoes', async (_req, res) => {
  const { listarComparacoes } = await import('../vendas/vendas');
  res.json({ comparacoes: listarComparacoes(100) });
});
// Follow-up automático de leads: liga/desliga, etapas e textos prontos
// Simulador de conversa (7.18, item 18): nada é enviado nem gravado
commandRouter.post('/vendas/simular', async (req, res) => {
  const { redigirVendas, revisar } = await import('../vendas/vendas');
  const b = req.body || {};
  const hist = (Array.isArray(b.historico) ? b.historico : []).slice(-30).map((m: any) => ({ role: m.role === 'client' ? 'client' : 'iara', body: String(m.body || '').slice(0, 2000) }));
  const msg = String(b.mensagem || '').trim(); if (!msg) return res.status(400).json({ erro: 'Escreva a mensagem do cliente.' });
  try {
    const rv0 = await redigirVendas('simulador', msg, hist, 'N', undefined, { produtoId: b.produto || undefined });
    if (!rv0) return res.json({ erro: 'Sem resposta.' });
    const rv = await revisar(rv0, hist.concat([{ role: 'client', body: msg }]), null);
    res.json({ mensagem: rv.mensagem, regra: rv.regra, produto: rv.produto, etapaSugerida: rv.etapaSugerida, revisao: rv.revisao || null });
  } catch (e) { res.status(500).json({ erro: (e as Error).message }); }
});
commandRouter.get('/aprendizado', async (_req, res) => { const a = await import('../vendas/aprendizado'); res.json({ ...a.listar(), tipos: a.TIPOS }); });
commandRouter.post('/aprendizado/destilar', async (_req, res) => { res.json(await (await import('../vendas/aprendizado')).destilar()); });
commandRouter.post('/aprendizado/nova', async (req, res) => { res.json((await import('../vendas/aprendizado')).criarManual(req.body || {}, (req as any).usuario?.login || 'painel')); });
commandRouter.post('/aprendizado/:tabela/:id/:acao', async (req, res) => {
  const t = req.params.tabela === 'roteiros' ? 'roteiros' : 'licoes';
  const r = (await import('../vendas/aprendizado')).decidir(t, parseInt(req.params.id), req.params.acao, (req as any).usuario?.login || 'painel', req.body || {});
  res.status((r as any).erro ? 400 : 200).json(r);
});
commandRouter.get('/relacionamento', async (_req, res) => {
  const { configRelac, GRUPOS } = await import('../vendas/relacionamento');
  res.json({ config: configRelac(), grupos: GRUPOS });
});
commandRouter.post('/relacionamento', async (req, res) => {
  const { salvarConfigRelac, GRUPOS } = await import('../vendas/relacionamento');
  const b = req.body || {}, c: any = {};
  if (typeof b.ativo === 'boolean') c.ativo = b.ativo;
  if (typeof b.aprovarAntes === 'boolean') c.aprovarAntes = b.aprovarAntes;
  if (b.grupos) c.grupos = Object.fromEntries(Object.keys(GRUPOS).map(g => [g, !!b.grupos[g]]));
  for (const k of ['linkGrupo', 'linkAvaliacao']) if (typeof b[k] === 'string') { const v = b[k].trim(); if (v && !/^https:\/\//.test(v)) return res.status(400).json({ erro: k + ' deve começar com https://' }); c[k] = v; }
  res.json({ ok: true, config: salvarConfigRelac(c) });
});
commandRouter.get('/disparos', async (_req, res) => {
  const { consumoHoje } = await import('../vendas/disparo');
  const { getSetting } = await import('../memory/db');
  const { regrasDeLinhaLigadas, linhaIaraAtiva } = await import('../config/linhas');
  res.json({ ...consumoHoje(), descadastrados: JSON.parse(getSetting('descadastro_meta') || '{}'), regrasLinha: regrasDeLinhaLigadas(), linhaIaraAtiva: linhaIaraAtiva() });
});
commandRouter.post('/disparos/config', async (req, res) => {
  const { salvarConfigDisparo } = await import('../vendas/disparo');
  const b = req.body || {}, c: any = {};
  for (const k of ['limite', 'limiteLeads', 'intervaloMin', 'intervaloMax', 'inicio', 'fim', 'falhasFreio']) if (b[k] !== undefined && b[k] !== '') c[k] = Number(b[k]);
  res.json({ ok: true, config: salvarConfigDisparo(c) });
});
commandRouter.post('/disparos/regras-linha', async (req, res) => { const { setSetting } = await import('../memory/db'); setSetting('regras_linha', (req.body || {}).ligadas === false ? '0' : '1'); res.json({ ok: true }); });
commandRouter.post('/disparos/soltar-freio', async (_req, res) => { (await import('../vendas/disparo')).soltarFreio(); res.json({ ok: true }); });
commandRouter.post('/disparos/recadastrar', async (req, res) => {
  const { recadastrar } = await import('../vendas/disparo');
  const { getSetting, setSetting } = await import('../memory/db');
  const t = String(req.body?.phone || '').replace(/\D/g, ''); recadastrar(t);
  const m = JSON.parse(getSetting('descadastro_meta') || '{}'); delete m[t]; setSetting('descadastro_meta', JSON.stringify(m));
  res.json({ ok: true });
});
commandRouter.get('/followup-auto', async (_req, res) => {
  const { configFollowup, ROTULO_ETAPA, TEXTOS_PADRAO } = await import('../vendas/cadencia');
  const { getSetting, getDb } = await import('../memory/db');
  let ultimos: any[] = [];
  try { ultimos = getDb().prepare('SELECT phone, cadencia, indice, status, enviado_em FROM vendas_toques ORDER BY enviado_em DESC LIMIT 30').all(); } catch { /* sem toques */ }
  res.json({ config: configFollowup(), rotulos: ROTULO_ETAPA, padrao: TEXTOS_PADRAO, alterado: JSON.parse(getSetting('followup_config_em') || 'null'), ultimos });
});
commandRouter.post('/followup-auto', async (req, res) => {
  const { salvarConfigFollowup, TEXTOS_PADRAO } = await import('../vendas/cadencia');
  const b = req.body || {};
  const c: any = {};
  if (typeof b.ativo === 'boolean') c.ativo = b.ativo;
  if (typeof b.cobrancaDocs === 'boolean') c.cobrancaDocs = b.cobrancaDocs;
  if (b.etapas && typeof b.etapas === 'object') c.etapas = Object.fromEntries(Object.keys(TEXTOS_PADRAO).map(e => [e, !!b.etapas[e]]));
  if (b.diasConversa) c.diasConversa = Math.max(1, Math.min(180, Number(b.diasConversa) || 30));
  if (b.textos && typeof b.textos === 'object') {
    c.textos = {};
    for (const e of Object.keys(b.textos)) {
      if (!TEXTOS_PADRAO[e] || !Array.isArray(b.textos[e])) continue;
      c.textos[e] = b.textos[e].map((t: any, i: number) => ({ dia: Math.max(0, Number(t.dia) || TEXTOS_PADRAO[e][i]?.dia || 1), texto: String(t.texto || '').slice(0, 1000), depois: TEXTOS_PADRAO[e][i]?.depois }))
        .filter((t: any) => t.texto.trim());
    }
  }
  if (b.restaurarTextos === true) c.textos = TEXTOS_PADRAO;
  res.json({ ok: true, config: salvarConfigFollowup(c, (req as any).usuario?.login || 'painel') });
});

// ===== Menu Textos: todos os textos num lugar só =====
async function crmProdutos(metodo: 'GET' | 'POST', caminho: string, corpo?: unknown) {
  const url = process.env.CRM_URL, chave = process.env.CRM_API_KEY;
  if (!url || !chave) throw new Error('CRM não configurado');
  const r = await fetch(url.replace(/\/$/, '') + caminho, { method: metodo, headers: { 'x-api-key': chave, 'Content-Type': 'application/json' }, body: corpo ? JSON.stringify(corpo) : undefined, signal: AbortSignal.timeout(20000) });
  const j: any = await r.json();
  if (!r.ok || j.erro) throw new Error(j.erro || 'HTTP ' + r.status);
  return j;
}
commandRouter.get('/textos', async (_req, res) => {
  const { listar } = await import('../textos/textos');
  const { configFollowup, ROTULO_ETAPA, TEXTOS_PADRAO } = await import('../vendas/cadencia');
  let produtos: any[] = [], erroProdutos: string | null = null;
  try { produtos = (await crmProdutos('GET', '/api/config/produtos')).produtos || []; } catch (e) { erroProdutos = (e as Error).message; }
  const fu = configFollowup();
  res.json({
    itens: listar(),
    followup: Object.keys(ROTULO_ETAPA).sort().map(e => ({ etapa: e, titulo: ROTULO_ETAPA[e], atual: fu.textos[e] || [], padrao: TEXTOS_PADRAO[e] || [] })),
    produtos: produtos.map(p => ({ id: p.id, nome: p.nome, editado: !!p.editado, textoCompleto: p.textoCompleto, perguntas: p.perguntas || [], documentos: p.documentos || [] })),
    erroProdutos,
  });
});
commandRouter.post('/textos', async (req, res) => {
  const b = req.body || {}, quem = (req as any).usuario?.login || 'painel';
  try {
    if (b.tipo === 'followup') {
      const { salvarConfigFollowup, TEXTOS_PADRAO } = await import('../vendas/cadencia');
      const e = String(b.etapa || '');
      if (!TEXTOS_PADRAO[e]) return res.status(400).json({ erro: 'etapa inválida' });
      const lista = b.restaurar ? TEXTOS_PADRAO[e] : (Array.isArray(b.toques) ? b.toques : []).map((t: any, i: number) => ({ dia: Math.max(0, Number(t.dia) || 0), texto: String(t.texto || '').slice(0, 1000), depois: TEXTOS_PADRAO[e][i]?.depois })).filter((t: any) => t.texto.trim());
      salvarConfigFollowup({ textos: { [e]: lista } }, quem);
      return res.json({ ok: true });
    }
    if (b.tipo === 'produto') {
      const id = encodeURIComponent(String(b.id || ''));
      if (b.restaurar) await crmProdutos('POST', '/api/config/produtos/' + id + '/restaurar', {});
      else {
        const campos: any = {};
        if (typeof b.textoCompleto === 'string') campos.textoCompleto = b.textoCompleto;
        if (typeof b.perguntas === 'string') campos.perguntas = b.perguntas.split('\n').map((x: string) => x.trim()).filter(Boolean);
        if (typeof b.documentos === 'string') campos.documentos = b.documentos.split('\n').map((l: string) => { const c = l.split('|').map(x => x.trim()); return c[0] ? { documento: c[0], comoPedir: c[1] || null, prioridade: c[2] || 'Indispensável' } : null; }).filter(Boolean);
        await crmProdutos('POST', '/api/config/produtos/' + id, campos);
      }
      return res.json({ ok: true });
    }
    const { salvar } = await import('../textos/textos');
    const r = salvar(String(b.id || ''), b.restaurar ? null : String(b.valor ?? ''), quem);
    res.status(r.erro ? 400 : 200).json(r);
  } catch (err) { res.status(500).json({ erro: (err as Error).message }); }
});

commandRouter.get('/vendas/placar', async (_req, res) => {
  const { getDb } = await import('../memory/db');
  const linhas = getDb().prepare("SELECT tipo, contexto, texto_original, texto_final FROM treinamento WHERE tipo IN ('vendas','vendas_descartado')").all() as any[];
  const grupos: Record<string, { produto: string; etapa: string; total: number; semEdicao: number; editados: number; descartados: number }> = {};
  for (const l of linhas) {
    let c: any = {}; try { c = JSON.parse(l.contexto || '{}'); } catch { /* */ }
    const k = (c.produto || 'sem produto') + '|' + (c.etapaAtual || '—');
    const g = grupos[k] ||= { produto: c.produto || 'sem produto', etapa: c.etapaAtual || '—', total: 0, semEdicao: 0, editados: 0, descartados: 0 };
    g.total++;
    if (l.tipo === 'vendas_descartado') g.descartados++;
    else if ((l.texto_original || '').trim() === (l.texto_final || '').trim()) g.semEdicao++;
    else g.editados++;
  }
  const lista = Object.values(grupos).map(g => ({ ...g, taxaSemEdicao: g.total ? Math.round(g.semEdicao / g.total * 100) : 0 }));
  const tot = lista.reduce((a, g) => ({ total: a.total + g.total, semEdicao: a.semEdicao + g.semEdicao }), { total: 0, semEdicao: 0 });
  res.json({ referencia: '90% sem edição em 50 rascunhos do produto', total: tot.total, taxaSemEdicao: tot.total ? Math.round(tot.semEdicao / tot.total * 100) : 0, porProdutoEtapa: lista });
});

commandRouter.get('/custo-ia', async (_req, res) => {
  const { usoIAPorDia } = await import('../memory/db');
  const { custoEstimado, modeloDa } = await import('../ia');
  const linhas = usoIAPorDia(30).map(l => ({ ...l, custoUSD: Number(custoEstimado(l.modelo, l.entrada, l.saida, l.cache_leitura, l.cache_escrita).toFixed(4)) }));
  res.json({ modelos: { rapido: modeloDa('rapido'), resposta: modeloDa('resposta') }, totalUSD: Number(linhas.reduce((t, l) => t + l.custoUSD, 0).toFixed(2)), linhas });
});

commandRouter.get('/envios-perdidos', (_req, res) => {
  res.json({
    perdidos: listarEnviosFila(['falhou']),
    naFila: listarEnviosFila(['pendente']),
    semConfirmacao: listarConfirmacoes(['sem_confirmacao', 'erro_trello'], 50),
    total: contarEnviosPerdidos() + listarConfirmacoes(['sem_confirmacao', 'erro_trello'], 1000).length,
  });
});

commandRouter.post('/envios-perdidos/reenviar-todos', (_req, res) => {
  // Devolve todos à fila; a verificação periódica reenvia com intervalo entre eles
  res.json({ ok: true, reagendados: reagendarTodosEnviosPerdidos() });
});

commandRouter.post('/envios-perdidos/:id/reenviar', async (req: Request, res: Response) => {
  const envio = getEnvioFila(Number(req.params.id));
  if (!envio || envio.status !== 'falhou') return res.status(404).json({ error: 'envio não encontrado' });
  // Regra do Dr. Wesley: com a Iara pausada, avisa; confirmado, o reenvio manual sai mesmo assim
  if ((sistemaPausado() || modoCalibragem()) && !req.body?.forcar) return res.status(409).json({ error: 'A secretária está pausada ou em calibragem.', podeForcar: true });
  const ok = await reenviarAgora(envio, req.body?.forcar === true);
  res.json({ ok });
});

commandRouter.post('/envios-perdidos/:id/descartar', (req: Request, res: Response) => {
  res.json({ ok: descartarEnvio(Number(req.params.id)) });
});
