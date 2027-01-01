import { iniciarAuditoria } from './auditoria/coleta'; // primeiro de todos: passa a observar o log e as rotinas agendadas
import crypto from 'crypto';
import express from 'express';
import { exigirLogin, registrarRotasLogin, usuarioDoCookie, chaveApiValida } from './auth/painel';
import http from 'http';
import { Server as SocketIO } from 'socket.io';
import cors from 'cors';
import path from 'path';
import cron from 'node-cron';
import { initDb } from './memory/db';
import { initDjenCache } from './integrations/djen';
import { webhookRouter } from './webhook/waspeed';
import { commandRouter } from './commands/router';
import { cronAudiencias } from './cron/audiencias';
import { cronPrazos } from './cron/prazos';
import { cronFollowUps } from './cron/followups';
import { cronNaoRespondidos } from './cron/naorespondidos';
import { cronDiarioManha } from './cron/resumos';
import { getResumosDoDia, getDatasComResumo, getDb } from './memory/db';
import { cronAusenciaPendentes } from './cron/ausencia';

const PORT = process.env.PORT || 3000;

export const app = express();
export const server = http.createServer(app);
export const io = new SocketIO(server, {
  cors: { origin: false }
});

// Só o próprio painel usa a API pelo navegador: sem liberar outros sites
app.use(cors({ origin: false }));
app.use(express.json({ limit: '200mb' }));
// Login do painel (login único com o CRM). Webhook, /health, /status e a reconexão
// do Google ficam públicos; todo o resto exige sessão.
registrarRotasLogin(app);
// Painel único: o endereço antigo leva direto ao CRM (antes do login daqui); ?direto=1 abre a Iara sozinha
app.get('/', (req, res, next) => {
  const unico = process.env.PAINEL_UNICO_URL;
  if (unico && !req.headers['x-api-key'] && req.query.direto !== '1') return res.redirect(unico.replace(/\/$/, '') + '/iara');
  next();
});
// Áudio/vídeo do aviso de golpe: público (o WhatsApp busca por aqui), nome sorteado e impossível de adivinhar
app.get('/midia/:arquivo', async (req, res) => {
  const p = (await import('./aviso/golpe')).arquivoPublico(String(req.params.arquivo));
  if (!p) return res.status(404).end();
  res.sendFile(path.resolve(p));
});
app.use(exigirLogin);
// O painel é um arquivo só, e o navegador o guardava em cache: toda mudança de
// tela exigia Ctrl+F5 para aparecer, o que já causou confusão (botão novo
// publicado e invisível na tela). Agora o HTML é sempre revalidado.
app.use(express.static(path.join(__dirname, '../public'), {
  index: false, // "/" passa pela rota abaixo (painel único)
  setHeaders: (res, caminho) => {
    if (caminho.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  },
}));

// Disponibiliza io para os módulos via app.locals
app.locals.io = io;
// Rascunho que sai da fila sozinho (já respondido) some do painel na hora
import('./memory/db').then(({ definirAvisoFila }) => definirAvisoFila((ids, phone) => ids.forEach(id => io.emit('approval_sent', { id, phone, superado: true }))));

// Payload muito grande: loga e descarta sem derrubar o processo
app.use((err: any, _req: any, res: any, next: any) => {
  if (err.type === 'entity.too.large') {
    console.warn('[webhook] payload rejeitado — arquivo muito grande (>200MB):', err.length || '?', 'bytes');
    res.status(413).json({ status: 'ignored', reason: 'payload too large' });
    return;
  }
  next(err);
});

// Rotas
app.use('/webhook', webhookRouter);
app.use('/command', commandRouter);

// Relatórios diários — consulta pelo painel
app.get('/api/resumos/datas', (_req, res) => {
  try {
    res.json(getDatasComResumo());
  } catch (err) {
    res.status(500).json({ error: 'Erro ao buscar datas' });
  }
});

app.get('/api/resumos/:data', (req, res) => {
  try {
    const data = req.params.data; // formato YYYY-MM-DD
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) {
      res.status(400).json({ error: 'Formato inválido. Use YYYY-MM-DD' });
      return;
    }
    res.json(getResumosDoDia(data));
  } catch (err) {
    res.status(500).json({ error: 'Erro ao buscar resumos' });
  }
});

// Relatório de situação atual — quem está aguardando resposta agora
app.get('/api/situacao-atual', (_req, res) => {
  try {
    const db = getDb();
    const TZ = process.env.TZ_APP || 'America/Sao_Paulo';
    const spNow = new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
    const inicioDia = Math.floor(Date.UTC(spNow.getFullYear(), spNow.getMonth(), spNow.getDate(), 3, 0, 0) / 1000);

    // Pega todos os contatos com mensagens hoje
    const contatos = db.prepare(`
      SELECT DISTINCT m.phone, s.name
      FROM messages m
      LEFT JOIN sessions s ON s.phone = m.phone
      WHERE m.created_at >= ?
        AND m.role IN ('client','iara','wesley')
      ORDER BY m.phone
    `).all(inicioDia) as { phone: string; name: string | null }[];

    const resultado = contatos.map(({ phone, name }) => {
      const ultima = db.prepare(
        `SELECT role, created_at FROM messages WHERE phone = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1`
      ).get(phone, inicioDia) as { role: string; created_at: number } | undefined;

      const fmt = (role: string) => {
        const row = db.prepare(
          `SELECT created_at FROM messages WHERE phone = ? AND role = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1`
        ).get(phone, role, inicioDia) as { created_at: number } | undefined;
        if (!row) return null;
        return new Date(row.created_at * 1000).toLocaleTimeString('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
      };

      return {
        phone,
        name: name || null,
        ultimaRole: ultima?.role || null,
        ultimaTs: ultima?.created_at || null,
        horarioWesley: fmt('wesley'),
        horarioIara:   fmt('iara'),
        horarioCliente: fmt('client'),
      };
    });

    // Ordena: cliente primeiro, depois iara, depois wesley
    const ordem: Record<string, number> = { client: 0, iara: 1, wesley: 2 };
    resultado.sort((a, b) => (ordem[a.ultimaRole || ''] ?? 9) - (ordem[b.ultimaRole || ''] ?? 9));

    res.json(resultado);
  } catch (err) {
    res.status(500).json({ error: 'Erro ao gerar situação atual' });
  }
});

// ── Reconectar o Google Drive (link protegido por GOOGLE_CONECTAR_CHAVE) ──
// O Wesley abre o link, entra com a conta Google do escritório, copia o endereço
// da página para onde o Google o levar e cola aqui. A autorização fica salva no
// banco, é repassada ao CRM e os documentos que não subiram são reenviados.
function chaveConectarOk(chave: any): boolean {
  const esperada = process.env.GOOGLE_CONECTAR_CHAVE || '';
  return !!esperada && typeof chave === 'string' && chave.length === esperada.length &&
    require('crypto').timingSafeEqual(Buffer.from(chave), Buffer.from(esperada));
}
const paginaGoogle = (corpo: string) => `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Conectar Google Drive</title><style>body{font-family:system-ui,sans-serif;max-width:640px;margin:24px auto;padding:0 16px;line-height:1.5}a.b,button{display:inline-block;background:#1a73e8;color:#fff;padding:12px 18px;border-radius:8px;text-decoration:none;border:0;font-size:16px}textarea{width:100%;height:90px;font-size:14px}.ok{color:#137333}.erro{color:#c5221f}</style></head><body>${corpo}</body></html>`;

app.get('/google/conectar', async (req, res) => {
  if (!chaveConectarOk(req.query.chave)) return res.status(404).send('Não encontrado');
  const { urlAutorizacao } = await import('./integrations/drive');
  const chave = String(req.query.chave);
  res.send(paginaGoogle(`<h1>Conectar o Google Drive</h1>
<p><b>Passo 1.</b> Toque no botão, entre com a conta Google do escritório e clique em <b>Permitir</b>.</p>
<p><a class="b" href="${urlAutorizacao()}" target="_blank" rel="noopener">Entrar com o Google</a></p>
<p><b>Passo 2.</b> O Google vai abrir uma página chamada "OAuth 2.0 Playground". Não precisa mexer nela: copie o <b>endereço completo</b> que aparece na barra do navegador (começa com https://developers.google.com/oauthplayground/?code=…) e cole abaixo.</p>
<form method="post" action="/google/conectar?chave=${encodeURIComponent(chave)}"><textarea name="codigo" required placeholder="Cole aqui o endereço copiado"></textarea><p><button type="submit">Concluir conexão</button></p></form>`));
});

app.post('/google/conectar', express.urlencoded({ extended: false }), async (req, res) => {
  if (!chaveConectarOk(req.query.chave)) return res.status(404).send('Não encontrado');
  const drive = await import('./integrations/drive');
  const r = await drive.concluirAutorizacao(String(req.body?.codigo || ''));
  if (!r.ok) return res.send(paginaGoogle(`<h1 class="erro">Não deu certo</h1><p>${String(r.erro).replace(/</g, '&lt;')}</p><p><a href="/google/conectar?chave=${encodeURIComponent(String(req.query.chave))}">Tentar de novo</a></p>`));
  // Repassa ao CRM (mesma conta do Drive) e reenvia os documentos que ficaram para trás
  let crm = 'não configurado';
  if (process.env.CRM_URL && process.env.CRM_API_KEY) {
    try {
      const axios = (await import('axios')).default;
      await axios.post(`${process.env.CRM_URL.replace(/\/$/, '')}/renovar-drive`, { token: r.refreshToken }, { headers: { 'x-api-key': process.env.CRM_API_KEY }, timeout: 15000 });
      crm = 'atualizado';
    } catch (err: any) { crm = `falhou (${err?.response?.status || err?.message})`; }
  }
  const pend = await drive.reenviarPendentes();
  res.send(paginaGoogle(`<h1 class="ok">Google Drive conectado ✔</h1><p>A Iara voltou a salvar os documentos no Drive.</p><p>CRM: ${crm}.<br>Documentos que estavam aguardando: ${pend.enviados} enviado(s), ${pend.restantes} restante(s).</p>`));
});

// Estado do vigia para um monitor externo de disponibilidade (ex.: UptimeRobot):
// responde 503 quando alguma verificação falhou
app.get('/status', async (_req, res) => {
  const { statusAtual } = await import('./cron/monitor');
  const st = statusAtual();
  res.status(st.ok ? 200 : 503).json(st);
});

// Integração com o CRM (chave CRM_API_KEY): gasto de IA do dia para o teto e o painel de custo
app.get('/integracao/uso-ia', async (req, res) => {
  const chave = process.env.CRM_API_KEY || '';
  const enviada = String(req.headers['x-api-key'] || '');
  if (!chave || enviada.length !== chave.length || !crypto.timingSafeEqual(Buffer.from(enviada), Buffer.from(chave))) {
    return res.status(401).json({ erro: 'chave inválida' });
  }
  const dia = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.dia)) ? String(req.query.dia)
    : new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const { custoDoDia } = await import('./ia');
  const { usoIAPorDia } = await import('./memory/db');
  res.json({ dia, custo: Number((await custoDoDia(dia)).toFixed(4)), linhas: usoIAPorDia(Number(req.query.dias) || 1) });
});

app.get('/health', (_req, res) => res.json({
  status: 'ok',
  modoTreino: process.env.MODO_TREINO === 'true',
  timestamp: new Date().toISOString()
}));

app.get('/', (req, res) => {
  // Painel único (7.17): quem abre o endereço antigo vai para o CRM, onde estão a Iara e o CRM juntos.
  // Pelo repasse do CRM (x-api-key) ou com ?direto=1 (CRM fora do ar), abre aqui mesmo.
  const unico = process.env.PAINEL_UNICO_URL;
  if (unico && !req.headers['x-api-key'] && req.query.direto !== '1') return res.redirect(unico.replace(/\/$/, '') + '/iara');
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

// Socket.IO: só aceita o painel com sessão válida
io.use((socket, next) => {
  if (usuarioDoCookie(socket.handshake.headers.cookie)) return next();
  if (chaveApiValida(socket.handshake.headers['x-api-key'])) return next(); // painel único via CRM (7.17)
  next(new Error('login necessário'));
});

// Socket.IO: conexão do painel
io.on('connection', (socket) => {
  console.log('[painel] conectado:', socket.id);
  // Envia estado inicial do modo treino
  socket.emit('config', { modoTreino: process.env.MODO_TREINO === 'true' });
  socket.on('disconnect', () => console.log('[painel] desconectado:', socket.id));
});

const TZ = process.env.TZ_APP || 'America/Sao_Paulo';

// Cron jobs
// Rotinas diárias no horário de "Ajustes da Iara" (tela): audiências, prazos, resumos, ausência, backup e aprendizado
setInterval(() => {
  import('./config/ajustes').then(a => {
    a.iniciarRotinas();
    if (a.rotinaDevida('audiencias')) cronAudiencias();
    if (a.rotinaDevida('prazos')) cronPrazos();
    if (a.rotinaDevida('manha')) cronDiarioManha().catch(err => console.error('[cron-manha] erro:', err));
    if (a.rotinaDevida('ausencia')) cronAusenciaPendentes();
    if (a.rotinaDevida('backup')) import('./cron/backup').then(m => m.executarBackup()).catch(err => console.error('[backup] erro:', err));
    if (a.rotinaDevida('aprendizado')) import('./vendas/aprendizado').then(({ destilar }) => destilar()).then(r => console.log(`[aprendizado] ${r.propostas} lição(ões) e ${r.roteiros} roteiro(s) propostos`)).catch(err => console.error('[aprendizado] erro:', err));
  }).catch(err => console.error('[rotinas] erro:', err));
}, 60 * 1000);
cron.schedule('0 * * * *', () => cronFollowUps(), { timezone: TZ });       // a cada hora
// Avisos de "não esquecemos": DESLIGADO. Disparou três vezes para clientes que não
// aguardavam resposta. Decidir automaticamente quem está esperando retorno se mostrou
// pouco confiável para uma mensagem que vai direto ao cliente sem revisão. Continua
// disponível sob demanda pelo painel (POST /command/naorespondidos); para voltar a
// rodar sozinho, defina AVISOS_NAO_RESPONDIDOS=true.
if (process.env.AVISOS_NAO_RESPONDIDOS === 'true') {
  cron.schedule('0 * * * *', () => cronNaoRespondidos(), { timezone: TZ });
  console.log('[iara] avisos de não-respondidos: ATIVADOS (envio automático a cada hora)');
} else {
  console.log('[iara] avisos de não-respondidos: DESLIGADOS (nenhum envio automático)');
}
// Todo dia às 06h: resumos de cada conversa do dia anterior (nota Waspeed + Drive + banco)
// e, em seguida, o relatório consolidado para o Wesley — ordem garantida na mesma rotina
// A cada minuto: responde as conversas cuja janela de agrupamento venceu. É o
// que torna a janela resistente a reinício — ao subir, a primeira passagem
// recolhe o que venceu enquanto o processo estava fora do ar.
setInterval(() => {
  import('./flow/orchestrator')
    .then(m => m.processarJanelasVencidas())
    .catch(err => console.error('[janelas] erro na verificação periódica:', err));
}, 2 * 1000); // a cada 2 s: lead é respondido poucos segundos depois de parar de escrever

// A cada minuto: reenvia o que ficou na fila por instabilidade do Waspeed
setInterval(() => {
  import('./responder/send')
    .then(m => { m.expirarConfirmacoesSemEco(); return m.processarFilaEnvios(); })
    .catch(err => console.error('[fila] erro na verificação periódica:', err));
}, 60 * 1000);

// 03h: backup diário do banco, com teste de restauração e cópia no Drive

// A cada 10 min: vigia (Waspeed, recebimento de mensagens, CRM)
// Follow-up automático de leads (5.1): só age com o botão "Follow-up automático" ligado
// Follow-up unificado (6/12): um só motor para leads, documentos, relacionamento e pós-fechamento.
// Substitui a cadência e o relacionamento antigos; só age com o "Follow-up geral" ligado.
let fuRodando = false;
cron.schedule('*/5 8-20 * * *', () => {
  if (fuRodando) return; fuRodando = true;
  import('./financeiro/cobranca').then(({ rodarCobrancas }) => rodarCobrancas()).then(fc => { if (!['nada', 'fora_da_janela', 'desligado'].includes(fc.status)) console.log(`[financeiro] ${fc.status}${fc.phone ? ' — lançamento ' + fc.id + ' para ' + fc.phone : ''}`); }).catch(err => console.error('[financeiro] erro:', err))
    .then(() => import('./followup/pendencias')).then(({ rodarPendencias }) => rodarPendencias()).then(pe => { if (!['nada', 'fora_da_janela'].includes(pe.status)) console.log(`[pendencias] ${pe.status}${pe.phone ? ' — ' + pe.phone : ''}`); }).catch(err => console.error('[pendencias] erro:', err))
    .then(() => import('./followup/motor')).then(({ rodarFollowups }) => rodarFollowups())
    .then(async r => { const pr = await (await import('./followup/prospeccao')).rodarProspeccao().catch(e => ({ status: 'erro: ' + e.message } as any)); if (!['desligado', 'nada', 'fora_da_janela', 'sem_numero', 'teto_diario'].includes(pr.status)) console.log(`[prospeccao] ${pr.status}${pr.phone ? ' — lista ' + pr.lista + ' para ' + pr.phone : ''}`); return r; })
    .then(r => { if (!['desligado', 'nada', 'fora_da_janela'].includes(r.status)) console.log(`[followup] ${r.status}${r.tipo ? ' — ' + r.tipo + ' para ' + r.phone : ''}`); })
    .then(() => import('./followup/anuncio')).then(({ rodarFollowupAnuncio }) => rodarFollowupAnuncio()).then(fa => { if (!['desligado', 'nada', 'aguardando_intervalo', 'pausado', 'teto_diario'].includes(fa.status)) console.log(`[fu-anuncio] ${fa.status}${fa.phone ? ' — toque ' + fa.toque + ' para ' + fa.phone : ''}`); }).catch(err => console.error('[fu-anuncio] erro:', err))
    .then(() => import('./aviso/golpe')).then(({ rodarAvisoGolpe }) => rodarAvisoGolpe()).then(ag => { if (!['desligado', 'nada', 'teto_diario', 'aguardando_intervalo', 'fora_da_janela', 'pausado'].includes(ag.status)) console.log(`[aviso-golpe] ${ag.status}${ag.phone ? ' — ' + ag.phone : ''}`); }).catch(err => console.error('[aviso-golpe] erro:', err))
    .catch(err => console.error('[followup] erro:', err)).finally(() => { fuRodando = false; });
}, { timezone: 'America/Sao_Paulo' });

// Cliente esperando o Dr. Wesley há mais de 1 h (decisão dele de 16/12): a Iara responde pelo contexto, 8h–20h
cron.schedule('*/5 8-19 * * *', () => {
  import('./cron/esperandoWesley').then(m => m.rodarEsperandoWesley()).then(r => { if (r.respondidos) console.log(`[espera-wesley] ${r.respondidos} respondido(s) de ${r.vistos}`); }).catch(err => console.error('[espera-wesley] erro:', err));
}, { timezone: 'America/Sao_Paulo' });

// Leitura dos leads que escreveram, mesmo quando quem responde é o Dr. Wesley (31/12): só grava na ficha, nada é enviado
cron.schedule('*/10 * * * *', () => {
  import('./vendas/qualificar').then(m => m.rodarQualificacao()).then(r => { if (r.lidos) console.log(`[qualificar] ${r.lidos} conversa(s) lida(s), ${r.pendentes} pendente(s)`); }).catch(err => console.error('[qualificar] erro:', err));
}, { timezone: TZ });

cron.schedule('*/10 * * * *', () => {
  import('./cron/monitor').then(m => m.executarMonitor()).catch(err => console.error('[monitor] erro:', err));
}, { timezone: TZ });

// Aprendizado contínuo (4.12): destilação noturna às 2h — só PROPÕE lições; o Wesley aprova
// Todo dia às 10h10: clientes da planilha de processos ficam etiquetados como ativos (pega os novos e refaz o que falhou)
cron.schedule('10 10 * * *', () => { import('./contatos/nomes').then(m => m.marcarClientesDaPlanilha(true)).catch(() => {}); }, { timezone: TZ });
cron.schedule('30 3 * * *', async () => {                                    // todo dia às 03h30 — limpa IDs de eventos antigos
  const { limparEventosAntigos } = await import('./memory/db');
  limparEventosAntigos();
}, { timezone: TZ });

async function main() {
  await initDb();
  // Abertura de lead: quem já recebeu ganha marca permanente (não depende das mensagens, que expiram em 90 dias)
  import('./recepcao').then(m => console.log(`[recepcao] marcas de abertura de lead conferidas: ${m.migrarMarcasDeAbertura()} contato(s)`)).catch(() => {});
  import('./followup/anuncio').then(m => { if (m.migrarLimiteDoAnuncio()) console.log('[fu-anuncio] limite por dia: 10 → 30'); }).catch(() => {});
  // "Responder agora" sem o painel (13/12: Dr. Wesley pelo celular): variável RESPONDER_AGORA na Railway com os números
  // separados por vírgula. Cada número é atendido UMA vez por valor da variável (marca no banco), mesmo com reinícios.
  setTimeout(async () => {
    const lista = String(process.env.RESPONDER_AGORA || '').split(',').map(t => t.replace(/\D/g, '')).filter(t => t.length >= 12);
    if (!lista.length) return;
    const { getSetting, setSetting } = await import('./memory/db');
    const { responderAgora } = await import('./commands/router');
    for (const tel of lista) {
      const marca = 'responder_agora_env:' + tel, valor = String(process.env.RESPONDER_AGORA);
      if (getSetting(marca) === valor) continue;
      setSetting(marca, valor);
      const r = await responderAgora(tel).catch(e => ({ erro: (e as Error).message }));
      console.log(`[responder-agora] ${tel}: ${'erro' in r ? 'não deu: ' + r.erro : 'resposta pedida (última mensagem: "' + r.mensagem.slice(0, 60) + '")'}`);
    }
  }, 30000);
  // "Encaminhar ao Dr. Wesley" sem o painel (14/12, caso Leonir): variável ENCAMINHAR_WESLEY com os números. Manda a frase
  // dele e a pergunta da cidade uma vez por valor da variável, e nunca a quem já recebeu a frase.
  setTimeout(async () => {
    const lista = String(process.env.ENCAMINHAR_WESLEY || '').split(',').map(t => t.replace(/\D/g, '')).filter(t => t.length >= 12);
    if (!lista.length) return;
    const { getSetting, setSetting, getHistory, getSession } = await import('./memory/db');
    const { encaminharAoWesley } = await import('./flow/orchestrator');
    const { jaEncaminhou } = await import('./vendas/encaminhar');
    const { posicaoVendas } = await import('./vendas/vendas');
    for (const tel of lista) {
      const marca = 'encaminhar_wesley_env:' + tel, valor = String(process.env.ENCAMINHAR_WESLEY);
      if (getSetting(marca) === valor) continue;
      setSetting(marca, valor);
      if (jaEncaminhou(tel, getHistory(tel, 30) as any)) { console.log(`[encaminhar-wesley] ${tel}: já recebeu a frase — nada enviado`); continue; }
      const s: any = getSession(tel) || {};
      const g = s.genero === 'F' || s.gender === 'F' ? 'F' : 'M';
      const ok = await encaminharAoWesley(tel, g as any, s.name || '', null, posicaoVendas()).catch(e => { console.error('[encaminhar-wesley]', (e as Error).message); return false; });
      console.log(`[encaminhar-wesley] ${tel}: ${ok ? 'enviado' : 'não saiu ou foi para aprovação'}`);
    }
  }, 35000);
  iniciarAuditoria();
  setTimeout(() => import('./flow/orchestrator').then(m => m.encurtarJanelasDeLeads()).catch(() => {}), 20000);
  // Contatos sem nome: procura no CRM e na planilha 2 min após subir e depois a cada 6 h
  setTimeout(() => import('./contatos/nomes').then(m => m.preencherNomesQueFaltam()).catch(() => {}), 120000);
  setInterval(() => import('./contatos/nomes').then(m => m.preencherNomesQueFaltam()).catch(() => {}), 6 * 3600000).unref();
  initDjenCache();
  server.listen(PORT, () => {
    console.log(`[iara] servidor rodando em http://localhost:${PORT}`);
    console.log(`[iara] modo treino: ${process.env.MODO_TREINO === 'true' ? 'ATIVO (30 dias)' : 'DESATIVADO'}`);
    console.log(`[iara] webhook esperado em: POST /webhook`);
  });
}

main().catch(console.error);
