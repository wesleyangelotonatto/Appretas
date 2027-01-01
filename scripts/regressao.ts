// Testes de regressão da Iara (plano, item 8) — sem enviar nada de verdade:
// banco temporário, Waspeed simulado num servidor local, sem chave de IA.
// Rodar: npm test
import http from 'http';
import os from 'os';
import path from 'path';
import fs from 'fs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iara-teste-'));
process.env.DATABASE_URL = path.join(dir, 'iara.db');
process.env.WASPEED_TOKEN = 'teste';
process.env.RITMO_HUMANO = 'false';
process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || 'teste-sem-uso';
delete process.env.ANTHROPIC_API_KEY;

const enviados: Array<{ phone: string; message: string }> = [];
const audios: Array<{ phone: string; base64: string }> = [];
let falharWaspeed = false;
let falhaAudio = 0; // código HTTP com que o envio de áudio falha
const mock = http.createServer((req, res) => {
  let b = ''; req.on('data', c => (b += c)); req.on('end', () => {
    if (falharWaspeed) { res.writeHead(500); return res.end('{}'); }
    if (/enviar-audio/.test(req.url || '')) {
      if (falhaAudio) { res.writeHead(falhaAudio); return res.end('{}'); }
      audios.push(JSON.parse(b)); res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"success":true}');
    }
    try { enviados.push(JSON.parse(b)); } catch { /* */ }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"success":true}');
  });
});

let ok = 0, falhas = 0;
function confere(nome: string, cond: boolean, det?: unknown) {
  if (cond) { ok++; console.log('  ✓', nome); } else { falhas++; console.log('  ✗', nome, det === undefined ? '' : JSON.stringify(det)); }
}

async function main() {
  await new Promise<void>(r => mock.listen(0, '127.0.0.1', () => r()));
  process.env.WASPEED_API_URL = 'http://127.0.0.1:' + (mock.address() as any).port;
  const db = await import('../src/memory/db');
  await (db as any).initDb();
  db.setSetting('sistema_pausado', '0');
  db.setSetting('modo_calibragem', '0');

  console.log('Descadastro (4.11)');
  const { pedidoDeDescadastro, descadastrar, descadastrado, enviarProativo, consumoHoje, soltarFreio } = await import('../src/vendas/disparo');
  confere('"para de me mandar mensagem" → parar', pedidoDeDescadastro('Para de me mandar mensagem') === 'parar');
  confere('"apaguem meus dados" → exclusão', pedidoDeDescadastro('quero que apaguem meus dados') === 'exclusao');
  confere('"pare de mandar o boleto" não é descadastro', pedidoDeDescadastro('pare de mandar o boleto') === null);
  confere('"vou parar de plantar soja" não é descadastro', pedidoDeDescadastro('vou parar de plantar soja') === null);
  descadastrar('5544911112222', 'parar');
  confere('descadastrado reconhece com ou sem 55', descadastrado('44911112222') && descadastrado('5544911112222'));

  console.log('Regras por número (linhas)');
  const ln = await import('../src/config/linhas');
  confere('contato começa na linha principal', ln.linhaDe('5544933334444') === 'principal');
  confere('principal: mensagem agendada pelo Dr. Wesley sai', (await ln.bloqueioDeLinha('5544933334444', 'retorno_agendado')) === null);
  confere('principal: relacionamento de cliente ativo sai', (await ln.bloqueioDeLinha('5544933334444', 'relacionamento', 'cliente_ativo')) === null);
  const rl = await enviarProativo('5544933334444', 'Oi, e os documentos?', { prioridade: 'lead_ativo', tipo: 'followup' });
  confere('enviarProativo respeita a regra da linha', rl.status === 'linha', rl);
  confere('sem o número da Iara ligado, follow-up de lead fica bloqueado', /não está ligado/.test(String(await ln.bloqueioDeLinha('5544933334444', 'followup'))));
  process.env.WASPEED_TOKEN_IARA = 'TOKEN_IARA_TESTE';
  confere('com o número da Iara: follow-up de lead sai e o contato passa para a linha dela', (await ln.bloqueioDeLinha('5544900002222', 'followup')) === null && ln.linhaDe('5544900002222') === 'iara');
  for (const p of ['5544933334444', '5544955556666', '5544977700000', '5544977710000', '5544977720000']) ln.marcarLinha(p, 'iara');
  confere('contato que escreveu no número da Iara fica na linha dela', ln.linhaDe('5544933334444@c.us') === 'iara');
  confere('iara: follow-up de lead sai', (await ln.bloqueioDeLinha('5544933334444', 'followup')) === null);
  confere('cliente com processo: sai, e sempre pelo número do Dr. Wesley', (await ln.bloqueioDeLinha('5544900002222', 'relacionamento', 'cliente_ativo')) === null && ln.linhaDe('5544900002222') === 'principal');
  confere('prospecção sem o terceiro número: bloqueada', !!(await ln.bloqueioDeLinha('5544900003333', 'prospeccao')));
  process.env.WASPEED_TOKEN_PROSPECCAO = 'TOKEN_PROSP_TESTE';
  confere('prospecção sai pelo terceiro número', (await ln.bloqueioDeLinha('5544900003333', 'prospeccao')) === null && ln.linhaDe('5544900003333') === 'prospeccao' && ln.tokenWaspeed('5544900003333') === 'TOKEN_PROSP_TESTE');
  db.setSetting('regras_linha', '0');
  confere('regras desligadas: tudo volta a sair pela principal', (await ln.bloqueioDeLinha('5544900001111', 'followup')) === null);
  db.setSetting('regras_linha', '1');

  console.log('Follow-up unificado');
  const fu = await import('../src/followup/motor');
  const ts = fu.tipos();
  confere('tipos iniciais criados a partir das telas antigas', ts.length >= 10 && ts.every(t => t.mensagens.length > 0 && t.mensagens.every(m => fu.PERIODOS.some(p => p[0] === m.apos))), ts.length);
  confere('nasce desligado', !fu.geralLigado() && (await fu.rodarFollowups()).status === 'desligado');
  const ct = (o: any) => ({ tel: '5544900001111', nome: 'Teste', etapa: null, etapaDesde: null, criadoEm: null, etiquetas: [], clienteAtivo: false, triagemPendente: false, descadastro: false, produto: null, proximoPrazo: null, fechouRecente: false, naoIncomodar: false, ...o });
  const t01 = ts.find(t => t.id === 'lead01')!, tCli = ts.find(t => t.id === 'cliente_ativo')!, tPos = ts.find(t => t.id === 'posfechamento')!;
  confere('lead verificado em 01 entra no follow-up de novo lead', fu.doPublico(t01, ct({ etapa: '01' })));
  confere('lead aguardando triagem não entra', !fu.doPublico(t01, ct({ etapa: '01', triagemPendente: true })));
  confere('cliente com processo não recebe sequência de lead', !fu.doPublico(t01, ct({ etapa: '01', clienteAtivo: true })));
  confere('cliente marcado entra no follow-up de clientes', fu.doPublico(tCli, ct({ clienteAtivo: true })));
  confere('quem pediu para não receber fica de fora', !fu.doPublico(tCli, ct({ clienteAtivo: true, descadastro: true })));
  confere('pós-fechamento só para quem fechou há pouco', fu.doPublico(tPos, ct({ etapa: '11', fechouRecente: true })) && !fu.doPublico(tPos, ct({ etapa: '11' })));
  const salvos = fu.salvarTipos([{ id: 'x1', nome: 'Meu', ativo: true, etiqueta: 'Tráfego', etiquetasExtras: ['et:05'], grupo: 'todos', mensagens: [{ apos: 10, orientacao: 'b' }, { apos: 2, orientacao: 'a' }, { apos: 7, orientacao: '' }], repetir: true, aoFim: 'et:13', aprovar: false }]);
  confere('salvar ajusta a periodicidade à lista e ordena', salvos[0].mensagens.length === 2 && salvos[0].mensagens[0].apos === 2 && salvos[0].mensagens[1].apos === 7, salvos[0].mensagens);
  confere('etiqueta extra é exigida', fu.doPublico(salvos[0], ct({ etiquetas: ['Tráfego'], etapa: '05' })) && !fu.doPublico(salvos[0], ct({ etiquetas: ['Tráfego'], etapa: '04' })));
  confere('inclusão manual exige tipo existente', !!(fu.incluirManual('5544900001111', 'naoexiste', 't') as any).erro && !!(fu.incluirManual('5544900001111', 'x1', 't') as any).ok && fu.manualDe('5544900001111').manual?.tipo === 'x1');
  fu.retirarManual('5544900001111');
  confere('retirar a inclusão manual', fu.manualDe('5544900001111').manual === null);
  fu.ligarGeral(true);
  const rr = await fu.rodarFollowups();
  confere('ligado e sem público: roda sem erro e não envia', ['nada', 'fora_da_janela', 'teto_diario'].includes(rr.status), rr);
  fu.ligarGeral(false);

  console.log('Pendências com um contato');
  const pe = await import('../src/followup/pendencias');
  confere('pendência exige assunto', !!(pe.criar({ phone: '5544900004444', assunto: 'x' }, 't') as any).erro);
  const p1: any = pe.criar({ phone: '5544900004444', tipo: 'documento', assunto: 'Mandar a matrícula atualizada', comecarEmDias: 0 }, 't');
  confere('cria com o padrão: a cada 2 dias, até 3 vezes, pelo número do Dr. Wesley', p1.ok && pe.listar({ phone: '5544900004444' })[0].cada === 2 && pe.listar({ phone: '5544900004444' })[0].maximo === 3 && pe.listar({ phone: '5544900004444' })[0].linha === 'principal');
  confere('sem resposta ainda: nenhuma instrução extra para a Iara', pe.instrucao('5544900004444') === null);
  const ins = pe.aoReceber('5544900004444', true);
  confere('contato mandou arquivo: pendência pausa e a Iara confirma com ele', pe.listar({ phone: '5544900004444' })[0].status === 'pausada' && /matrícula/.test(String(ins)) && /PERGUNTE/.test(String(ins)));
  pe.acao(p1.id, 'continuar');
  confere('"continuar" volta a lembrar depois do intervalo', pe.listar({ phone: '5544900004444' })[0].status === 'ativa' && pe.listar({ phone: '5544900004444' })[0].proximo > Date.now() + 86400000);
  pe.acao(p1.id, 'resolver');
  confere('"resolvida" encerra', pe.listar({ phone: '5544900004444' }).length === 0);
  const p2: any = pe.criar({ phone: '5544900004444', assunto: 'Confirmar a data da colheita', linha: 'iara', cada: 7, maximo: 20 }, 'Iara', 'sugerida');
  confere('sugestão não lembra ninguém até ser aceita', pe.listar({ phone: '5544900004444' })[0].status === 'sugerida' && pe.listar({ phone: '5544900004444' })[0].maximo === 10 && pe.listar({ phone: '5544900004444' })[0].proximo === null);
  pe.acao(p2.id, 'aceitar');
  confere('aceitar a sugestão ativa a pendência', pe.listar({ phone: '5544900004444' })[0].status === 'ativa');
  pe.acao(p2.id, 'cancelar');
  confere('número escolhido no cartão vale: meu número libera, Iara exige o número dela', (await ln.bloqueioDeLinha('5544900005555', 'followup', null, 'principal')) === null && ln.linhaDe('5544900005555') === 'principal' && (await ln.bloqueioDeLinha('5544900005555', 'followup', null, 'iara')) === null && ln.linhaDe('5544900005555') === 'iara');
  confere('cliente com processo nunca sai pelo número da Iara, mesmo se escolhido', !!(await ln.bloqueioDeLinha('5544900005555', 'relacionamento', 'cliente_ativo', 'iara')));

  console.log('Financeiro (cobrança pela Iara)');
  delete process.env.WASPEED_TOKEN_IARA;
  confere('sem o número da Iara, a cobrança não sai', /não está ligado/.test(String(await ln.bloqueioDeLinha('5544900006161', 'cobranca'))));
  process.env.WASPEED_TOKEN_IARA = 'TOKEN_IARA_TESTE';
  confere('cobrança sai pelo número da Iara, inclusive para cliente', (await ln.bloqueioDeLinha('5544900006161', 'cobranca')) === null && ln.linhaDe('5544900006161') === 'iara');
  const fc = await import('../src/financeiro/cobranca');
  confere('sem CRM configurado, a cobrança fica desligada', (await fc.rodarCobrancas()).status !== 'enviado' && fc.instrucao('5544900006161') === null);

  console.log('Prospecção por lista');
  const pr = await import('../src/followup/prospeccao');
  confere('telefone: aceita formatos comuns e padroniza', pr.normalizarTelefone('(44) 99911-2233') === '554499112233' && pr.normalizarTelefone('11 98888-7777') === '5511988887777' && pr.normalizarTelefone('+55 44 9911-2233') === '554499112233');
  confere('telefone inválido é recusado', pr.normalizarTelefone('12345') === null && pr.normalizarTelefone('') === null && pr.normalizarTelefone('44 3523-0000 ramal') === '554435230000');
  const planilha = [{ Nome: 'Ana', Celular: '(44) 99911-2233', Cidade: 'Mamborê', Cultura: 'soja' }, { Nome: 'Ana de novo', Celular: '44 9911-2233' }, { Nome: 'Sem fone', Celular: 'não tem' }, { Nome: 'Descadastrado', Celular: '44 91111-2222' }, { Nome: 'Beto', Celular: '43 98877-6655', Cidade: 'Londrina' }];
  const an: any = await pr.analisar(planilha);
  confere('limpeza: tira repetido, inválido e quem pediu para sair', an.prontos.length === 2 && an.fora.repetido === 1 && an.fora.invalido === 1 && an.fora.pediuParaSair === 1, an.fora);
  confere('guarda as outras colunas como dados da pessoa', an.prontos[0].dados.Cidade === 'Mamborê' && an.prontos[0].nome === 'Ana');
  confere('planilha sem coluna de telefone é recusada', !!((await pr.analisar([{ Nome: 'x', Email: 'y' }])) as any).erro);
  const im: any = await pr.importar('Lista teste', planilha, 't');
  confere('importa e nasce desligada', im.ok && im.importados === 2 && pr.listas()[0].ativo === false && pr.listas()[0].prontos === 2);
  confere('mesma planilha de novo: ninguém novo', !!((await pr.importar('Repetida', planilha, 't')) as any).erro);
  confere('não liga lista sem modelo de mensagem', !!(pr.salvarLista(im.id, { ativo: true }) as any).erro && !!(pr.salvarLista(im.id, { ativo: true, modelo: 'Olá, falo do escritório.' }) as any).ok);
  delete process.env.WASPEED_TOKEN_PROSPECCAO;
  confere('sem o terceiro número, a prospecção não roda', (await pr.rodarProspeccao()).status === 'sem_numero');
  process.env.WASPEED_TOKEN_PROSPECCAO = 'TOKEN_PROSP_TESTE';
  db.getDb().prepare("UPDATE prosp_contatos SET status = 'enviado', ultimo_envio = unixepoch() WHERE phone = '554499112233'").run();
  pr.aoReceber('5544999112233');
  confere('resposta de quem foi abordado é registrada (com ou sem o 9)', pr.listas()[0].responderam === 1);
  pr.removerLista(im.id);

  console.log('Proteção contra banimento (5.4)');
  const agora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  const naJanela = agora.getHours() >= 8 && agora.getHours() < 21;
  const r0 = await enviarProativo('5544911112222', 'Oi, tudo bem?', { prioridade: 'lead_ativo', tipo: 'teste' });
  confere('não envia a descadastrado', r0.status === 'descadastrado', r0);
  if (naJanela) {
    const r1 = await enviarProativo('5544933334444', 'Oi João, lembra da cédula do Sicredi? Consegue mandar hoje?', { prioridade: 'lead_ativo', tipo: 'teste' });
    confere('envia o primeiro proativo', r1.status === 'enviado' && enviados.length === 1, r1);
    const r2 = await enviarProativo('5544955556666', 'Oi Maria, e o laudo da lavoura?', { prioridade: 'lead_ativo', tipo: 'teste' });
    confere('respeita o intervalo de 3–10 min', r2.status === 'aguardando_intervalo', r2);
    db.setSetting('disparo_proximo_em', '0');
    const r3 = await enviarProativo('5544955556666', 'Oi João, lembra da cédula do Sicredi? Consegue mandar hoje?', { prioridade: 'lead_ativo', tipo: 'teste' });
    confere('bloqueia texto quase idêntico para outro contato no mesmo dia', r3.status === 'duplicado_no_dia', r3);
    const r4 = await enviarProativo('5544955556666', 'Oi! Veja https://exemplo.com', { prioridade: 'lead_ativo', tipo: 'teste', retomada: true });
    confere('sem link na 1ª retomada', r4.status === 'link_na_retomada', r4);
    falharWaspeed = true;
    for (let i = 0; i < 3; i++) { db.setSetting('disparo_proximo_em', '0'); await enviarProativo('55449777' + i + '0000', 'Mensagem diferente número ' + i + ' sobre o seguro da lavoura', { prioridade: 'lead_ativo', tipo: 'teste' }); }
    confere('freio após 3 falhas seguidas do Waspeed', !!consumoHoje().freio);
    falharWaspeed = false; soltarFreio();
    confere('freio pode ser solto', !consumoHoje().freio);
  } else console.log('  (fora de 08h–21h: testes de envio pulados — a janela também é uma regra)');

  console.log('Pausa geral');
  const { sendMessage } = await import('../src/responder/send');
  db.setSetting('sistema_pausado', '1');
  const antes = enviados.length;
  const rp = await sendMessage('5544988887777', 'teste de pausa');
  confere('pausa geral bloqueia envio a cliente', rp.status === 'bloqueado' && enviados.length === antes, rp);
  const ri = await sendMessage('5544988887777', 'aviso interno', { interno: true, assinar: false });
  confere('aviso interno ao Wesley passa mesmo pausado', ri.status === 'enviado', ri);
  db.setSetting('sistema_pausado', '0');

  console.log('Função Vendas: escopo da posição ligada (4.4.1)');
  const v = await import('../src/vendas/vendas');
  v.definirPosicaoVendas('ligada', 'teste');
  v.definirEscopoVendas({ produtos: ['Proagro negado'], numeros: [] });
  confere('produto no escopo → ligada', v.posicaoParaLead('5544900000000', 'Proagro negado') === 'ligada');
  confere('produto fora do escopo → treino', v.posicaoParaLead('5544900000000', 'Seguro de máquinas') === 'treino');
  v.definirEscopoVendas({ produtos: [], numeros: [] });
  confere('sem escopo → vale para todos', v.posicaoParaLead('5544900000000', null) === 'ligada');
  v.definirPosicaoVendas('treino', 'teste');
  confere('Secretária ligada por padrão', v.secretariaLigada());

  console.log('Transcrição e nomes');
  const o = await import('../src/flow/orchestrator');
  confere('corrige Proágua → Proagro', /Proagro/.test(o.corrigirTranscricao('meu proágua foi negado')));
  confere('acha o nome em "meu nome é João"', (o.nomeNaMensagem('Boa tarde, meu nome é João Silva') || '').startsWith('João'));

  console.log('Abertura de lead só para lead novo (07/12)');
  const rec = await import('../src/recepcao');
  const agoraS = Math.floor(Date.now() / 1000);
  const insMsg = (ph: string, role: string, body: string, em = agoraS) => db.getDb().prepare('INSERT INTO messages (phone, role, body, created_at) VALUES (?, ?, ?, ?)').run(ph, role, body, em);
  insMsg('5544970000001', 'client', 'Oi, vi o anúncio');
  confere('lead novo na 1ª mensagem → recebe a abertura', rec.motivoSemAberturaDeLead('5544970000001', { ficha: { etapa: { codigo: '01' } } }) === null);
  rec.marcarAberturaDeLead('5544970000001');
  confere('quem já recebeu a abertura não recebe de novo', !!rec.motivoSemAberturaDeLead('5544970000001'));
  db.getDb().prepare('DELETE FROM messages WHERE phone = ?').run('5544970000001');
  confere('marca vale mesmo depois de apagar as mensagens (limpeza de 90 dias)', !!rec.motivoSemAberturaDeLead('5544970000001'));
  insMsg('5544970000002', 'wesley', 'Bom dia, seu Jorge, recebi os documentos', agoraS - 86400); insMsg('5544970000002', 'client', 'Obrigado doutor');
  confere('já conversou com o Dr. Wesley → sem abertura', !!rec.motivoSemAberturaDeLead('5544970000002'));
  insMsg('5544970000003', 'client', 'Boa tarde, preciso de ajuda', agoraS - 5 * 86400); insMsg('5544970000003', 'client', 'Alguém aí?');
  confere('mensagens antigas do contato (sem resposta) → sem abertura', !!rec.motivoSemAberturaDeLead('5544970000003'));
  insMsg('5544970000004', 'client', 'Oi');
  confere('contato que já existia no sistema → sem abertura', !!rec.motivoSemAberturaDeLead('5544970000004', { sessaoCriadaEm: agoraS - 30 * 86400 }));
  confere('ficha do CRM em etapa avançada → sem abertura', !!rec.motivoSemAberturaDeLead('5544970000004', { ficha: { etapa: { codigo: '05' } } }));
  confere('ficha com ligação registrada → sem abertura', !!rec.motivoSemAberturaDeLead('5544970000004', { ficha: { etapa: { codigo: '01' }, ligacoesENotas: [{ tipo: 'ligacao', autor: 'Wesley' }] } }));
  confere('cliente com processo → sem abertura', !!rec.motivoSemAberturaDeLead('5544970000004', { clienteConhecido: true }));
  insMsg('5544970000005', 'iara', 'Boa tarde, tudo em paz por aí?\nTeve problemas com o Seguro na lavoura ou teria outra dúvida?', agoraS - 3600);
  const novaAb = rec.recepcaoLead('N', 'João', 'Proagro negado');
  confere('abertura escolhida em 22/12, igual para todo lead', novaAb === 'Opa, tudo tranquilo? Aqui é do escritório do Dr. Wesley. Teve Proagro ou Seguro negado? Se preferir, pode mandar um áudio explicando 👍' && rec.recepcaoLeadDeAnuncio('João') === novaAb, novaAb);
  confere('a trava de identificação não mexe na abertura', (await import('../src/responder/identificacao')).garantirIdentificacao('5544970000006', novaAb) === novaAb);
  confere('o filtro de estilo não mexe na abertura', (await import('../src/persona')).aplicarGlossario(novaAb, { lead: true }) === novaAb);
  insMsg('5544970000006', 'iara', novaAb, agoraS - 3600);
  insMsg('5544970000007', 'iara', novaAb, agoraS - 3600);
  confere('quem recebeu a abertura nova não recebe outra', /já recebeu a abertura/.test(String(rec.motivoSemAberturaDeLead('5544970000006'))));
  confere('pergunta de esclarecimento não é confundida com a abertura', !rec.ehAberturaDeLead((await import('../src/vendas/esperaAprovacao')).PERGUNTA_ESCLARECIMENTO));
  confere('migração marca quem já recebeu a abertura (texto novo)', rec.migrarMarcasDeAbertura() >= 1 && !!db.getSetting('abertura_lead:5544970000007'));
  confere('migração marca quem já recebeu a abertura', rec.migrarMarcasDeAbertura() >= 1 && !!db.getSetting('abertura_lead:5544970000005'));

  console.log('Triagem: a Iara lê antes da abertura de lead (08/12)');
  const tl = await import('../src/vendas/triagemLead');
  const coelho = 'Boa tarde, Cuei, tudo bem? Deixa eu te perguntar, como é que está o nosso processo lá? Você tem algum número para passar print da consulta?';
  const vCoelho = await tl.avaliarLeadNovo('5544912300932', coelho, { origemConfirmada: true });
  confere('caso de 08/12 ("Coelho", nosso processo) → não é lead, vai para o Dr. Wesley', !vCoelho.lead && vCoelho.encaminhar, vCoelho);
  confere('depois de marcado, não volta a ser lead nem repete o alerta', !(await tl.avaliarLeadNovo('5544912300932', 'Eu acho que é Alpha Energy', { origemConfirmada: true })).lead);
  confere('"Boa tarde Coelho tudo bem" → outro nome', /outro nome/.test(String(tl.travaDeNaoLead('Boa tarde Coelho tudo bem deixa eu te perguntar'))));
  confere('"Bom dia, João, tudo bem? O Proagro foi negado" → sem trava de nome (fala do assunto)', tl.travaDeNaoLead('Bom dia, João, tudo bem? O Proagro foi negado') === null);
  confere('"Bom dia, Doutor!" não é outro nome', tl.travaDeNaoLead('Bom dia, Doutor! Vi o anúncio') === null);
  confere('"Bom dia Wesley, tudo bem?" não é outro nome', tl.travaDeNaoLead('Bom dia Wesley, tudo bem? Meu seguro negou') === null);
  confere('"Bom dia Gostaria de saber" não é outro nome', tl.travaDeNaoLead('Bom dia Gostaria de saber sobre o Proagro') === null);
  confere('"como está o meu processo" → processo existente', /processo/.test(String(tl.travaDeNaoLead('oi, como está o meu processo?'))));
  confere('classificado como negócio, sem assunto do agro → trava', !!tl.travaDeNaoLead('quero vender placas solares', 'NEGOCIO_PARTICULAR'));
  confere('classificado como processo, mas fala do Proagro → sem trava', tl.travaDeNaoLead('meu proagro foi negado, tenho a apólice aqui', 'PROCESSO_ATIVO') === null);
  const lead1 = await tl.avaliarLeadNovo('5544912300001', 'Vi o anúncio', { origemConfirmada: true });
  confere('"Vi o anúncio" → lead', lead1.lead, lead1);
  const lead2 = await tl.avaliarLeadNovo('5544912300002', 'Boa tarde, o seguro negou minha lavoura de soja por causa da seca', { origemConfirmada: false });
  confere('"o seguro negou minha lavoura" (sem anúncio) → lead', lead2.lead, lead2);
  const lead3 = await tl.avaliarLeadNovo('5544912300003', 'Oi', { origemConfirmada: true });
  confere('"Oi" vindo de anúncio → lead', lead3.lead, lead3);
  const lead4 = await tl.avaliarLeadNovo('5544912300004', 'Oi, quero saber mais https://fb.me/abc', { origemConfirmada: true });
  confere('link de anúncio + "quero saber mais" → lead', lead4.lead, lead4);
  const nl2 = await tl.avaliarLeadNovo('5544912300005', 'Boa tarde, vocês fazem instalação de energia solar?', { origemConfirmada: false });
  confere('assunto fora, sem anúncio → não é lead (segue a recepção comum)', !nl2.lead && !nl2.encaminhar, nl2);
  confere('cadastrado à mão pelo escritório → vale a decisão dele', (await tl.avaliarLeadNovo('5544912300932', coelho, { cadastradoPeloEscritorio: true })).lead);
  const wp = await import('../src/webhook/waspeed');
  confere('aviso genérico do WhatsApp não é anúncio', !wp.dadoDeAnuncio({ type: 'notification_template' }));
  confere('mensagem com ctwaContext é anúncio', wp.dadoDeAnuncio({ ctwaContext: { sourceUrl: 'https://fb.me/x' } }));

  console.log('Conversa já estruturada pula a entrevista (07/12)');
  const { motivoConversaEstruturada, JEITO_DE_FALAR } = await import('../src/vendas/vendas');
  const H = (role: string, body: string) => ({ role, body });
  confere('lead novo respondendo a abertura → faz entrevista', motivoConversaEstruturada('5544970000010', [H('iara', 'Boa tarde, tudo em paz por aí?')], 'Tive sim, o Proagro foi negado', null) === null);
  confere('Dr. Wesley já falou → sem entrevista', !!motivoConversaEstruturada('5544970000011', [H('wesley', 'vou analisar aqui')], 'Tá blz', null));
  confere('mandou documento → sem entrevista', !!motivoConversaEstruturada('5544970000012', [H('client', '[Documento recebido: matricula.pdf]')], 'Está aí o documento', null));
  confere('encaminhou PDF → sem entrevista', !!motivoConversaEstruturada('5544970000013', [], '[Mensagem encaminhada pelo contato, escrita por outra pessoa] julgamento.pdf', null));
  confere('prometeu mandar documento → sem entrevista', !!motivoConversaEstruturada('5544970000014', [H('client', 'Tá blz vou providenciar')], 'Amanhã mando', null));
  confere('Wesley falou fora das 30 últimas mensagens (banco) → sem entrevista', (insMsg('5544970000015', 'wesley', 'Boa tarde', agoraS - 86400), !!motivoConversaEstruturada('5544970000015', [], 'Oi', null)));
  confere('ficha com ligação → sem entrevista', !!motivoConversaEstruturada('5544970000016', [], 'Oi', { ligacoesENotas: [{ tipo: 'ligacao', autor: 'Wesley' }] } as any));
  confere('regra de falar sem se apresentar está no pedido', /sujeito indeterminado/.test(JEITO_DE_FALAR) && /secretária/.test(JEITO_DE_FALAR));

  console.log('Cita o Dr. Wesley → diz que é a secretária (08/12)');
  const vv = await import('../src/vendas/vendas');
  const { aplicarGlossario } = await import('../src/persona');
  confere('cita o Dr. Wesley sem se identificar → falta', vv.faltaSeIdentificar('Vou repassar sua dúvida ao Dr. Wesley e já te retorno.', [H('client', 'oi')]));
  confere('cita o Dr. Wesley e se identifica na mesma mensagem → ok', !vv.faltaSeIdentificar('Aqui é a Iara, secretária do Dr. Wesley. Vou repassar pra ele e já te retorno.', []));
  confere('já se identificou antes na conversa → pode citar sem repetir', !vv.faltaSeIdentificar('Vou confirmar com o Dr. Wesley e te retorno.', [H('iara', 'Bom dia! Aqui é a Iara, secretária do Dr. Wesley.')]));
  confere('não cita o Dr. Wesley → não precisa se identificar', !vv.faltaSeIdentificar('Recebi os documentos, vou olhar aqui.', []));
  confere('lead: identificação no começo não é apagada nem vira negrito', aplicarGlossario('Aqui é a Iara, secretária do Dr. Wesley. Vou repassar pra ele.', { lead: true }) === 'Aqui é a Iara, secretária do Dr. Wesley. Vou repassar pra ele.');
  confere('cliente: comportamento antigo mantido (apresentação repetida é removida)', !/secretária/.test(aplicarGlossario('Aqui é a Iara, secretária do Dr. Wesley. Vou verificar.')));

  console.log('Trava no envio: citar o Dr. Wesley exige dizer que é a secretária (09/12)');
  const idf = await import('../src/responder/identificacao');
  const urg = 'Sua mensagem foi recebida e já estou verificando com o Dr. Wesley. Retorno em breve.';
  confere('texto fixo de urgência ganha a apresentação e "com ele"', idf.garantirIdentificacao('5544970000030', urg) === 'Aqui é a Iara, secretária do Dr. Wesley. Sua mensagem foi recebida e já estou verificando com ele. Retorno em breve.', idf.garantirIdentificacao('5544970000030', urg));
  confere('saudação fica antes da apresentação', idf.garantirIdentificacao('5544970000030', 'Bom dia, Clenio! Vou repassar sua dúvida ao Dr. Wesley.') === 'Bom dia, Clenio! Aqui é a Iara, secretária do Dr. Wesley. Vou repassar sua dúvida a ele.', idf.garantirIdentificacao('5544970000030', 'Bom dia, Clenio! Vou repassar sua dúvida ao Dr. Wesley.'));
  confere('"O Dr. Wesley vai" vira "Ele vai"', /Aqui é a Iara, secretária do Dr\. Wesley\. Ele vai te ligar amanhã\./.test(idf.garantirIdentificacao('5544970000030', 'O Dr. Wesley vai te ligar amanhã.')));
  confere('sem citar o Dr. Wesley → texto intacto', idf.garantirIdentificacao('5544970000030', 'Recebi o áudio, vou olhar aqui.') === 'Recebi o áudio, vou olhar aqui.');
  confere('já tem "secretária" no texto → intacto', idf.garantirIdentificacao('5544970000030', 'Aqui é a Iara, secretária do Dr. Wesley. Vou ver.') === 'Aqui é a Iara, secretária do Dr. Wesley. Vou ver.');
  db.setSetting('sistema_pausado', '0'); db.setSetting('modo_calibragem', '0');
  db.setSetting('lead_sem_cabecalho:5544970000031', '1');
  const nAntes = enviados.length;
  const e1 = await sendMessage('5544970000031', urg);
  const saiu1 = String(enviados[enviados.length - 1]?.message || '');
  confere('lead sem cabeçalho: envio sai com a apresentação', e1.status === 'enviado' && enviados.length === nAntes + 1 && saiu1.startsWith('Aqui é a Iara, secretária do Dr. Wesley.'), saiu1);
  const e2 = await sendMessage('5544970000031', 'Vou confirmar com o Dr. Wesley e te retorno.');
  const saiu2 = String(enviados[enviados.length - 1]?.message || '');
  confere('depois de se identificar, não repete a apresentação', e2.status === 'enviado' && saiu2 === 'Vou confirmar com o Dr. Wesley e te retorno.', saiu2);
  const e3 = await sendMessage('5544970000032', 'Vou confirmar com o Dr. Wesley.');
  const saiu3 = String(enviados[enviados.length - 1]?.message || '');
  confere('cliente com cabeçalho "Iara - Secretária": texto não muda', e3.status === 'enviado' && saiu3.includes('Iara - Secretária') && !saiu3.includes('Aqui é a Iara'), saiu3);
  const e4 = await sendMessage('5544970000031', 'Oi, aqui é o Wesley', { assinar: false, interno: true });
  confere('mensagem do próprio Wesley pelo painel não é alterada', String(enviados[enviados.length - 1]?.message || '') === 'Oi, aqui é o Wesley', e4);

  console.log('Liga e desliga: aprovar com o Atendimento Pausado (09/12)');
  {
    const express = (await import('express')).default;
    const { commandRouter } = await import('../src/commands/router');
    const app = express(); app.use(express.json()); app.use('/command', commandRouter);
    const srv = await new Promise<http.Server>(r => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
    const base = 'http://127.0.0.1:' + (srv.address() as any).port;
    const post = async (u: string, b: any) => { const r = await fetch(base + u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); return { st: r.status, j: await r.json() as any }; };
    const tel = '5544970000040';
    db.setSetting('sistema_pausado', '1'); db.setSetting('modo_calibragem', '0');
    const idA = Number(db.savePendingApproval(tel, 'Rascunho de teste aprovado na pausa', '{}'));
    const n0 = enviados.length;
    const a1 = await post('/command/approve/' + idA, { phone: tel, draft: 'Rascunho de teste aprovado na pausa' });
    const aindaNaFila = (db.getPendingApprovals() as any[]).some(a => a.id === idA);
    confere('pausado: aprovar avisa (podeForcar) e o rascunho continua na fila', a1.st === 409 && a1.j.podeForcar === true && aindaNaFila && enviados.length === n0, a1);
    const a2 = await post('/command/approve/' + idA, { phone: tel, draft: 'Rascunho de teste aprovado na pausa', forcar: true });
    const saiuA = String(enviados[enviados.length - 1]?.message || '');
    confere('pausado + confirmado: o rascunho sai e deixa a fila', a2.j.ok === true && enviados.length === n0 + 1 && saiuA.includes('Rascunho de teste aprovado na pausa') && !(db.getPendingApprovals() as any[]).some(a => a.id === idA), { a2, saiuA });
    // Envio perdido: "reenviar mesmo assim" com a pausa ligada sai de fato
    db.registrarEnvioFalho(tel, 'Envio perdido de teste', 'teste', 'HTTP 400');
    const perdido = db.getDb().prepare("SELECT id FROM envios_fila WHERE corpo = 'Envio perdido de teste'").get() as any;
    const r1 = await post('/command/envios-perdidos/' + perdido.id + '/reenviar', {});
    const n1 = enviados.length;
    const r2 = await post('/command/envios-perdidos/' + perdido.id + '/reenviar', { forcar: true });
    confere('envio perdido: avisa na pausa e, confirmado, reenvia', r1.st === 409 && r1.j.podeForcar === true && r2.j.ok === true && enviados.length === n1 + 1, { r1, r2 });
    db.setSetting('sistema_pausado', '0');
    const idB = Number(db.savePendingApproval(tel, 'Rascunho normal', '{}'));
    const a3 = await post('/command/approve/' + idB, { phone: tel, draft: 'Rascunho normal' });
    confere('Normal: aprovar envia sem pergunta', a3.j.ok === true && String(enviados[enviados.length - 1]?.message || '').includes('Rascunho normal'), a3);
    // Mesmo texto de novo em seguida: duplicado não sai, e o rascunho não some
    const idC = Number(db.savePendingApproval(tel, 'Rascunho normal', '{}'));
    const a4 = await post('/command/approve/' + idC, { phone: tel, draft: 'Rascunho normal' });
    confere('não saiu (duplicado): avisa e o rascunho continua na fila', a4.st === 502 && (db.getPendingApprovals() as any[]).some(a => a.id === idC), a4);
    // Regra de 09/12: aprovar um rascunho tira da fila os outros, mais antigos, do mesmo contato
    db.getDb().prepare('DELETE FROM pending_approvals WHERE phone = ?').run(tel);
    const v1 = Number(db.savePendingApproval(tel, 'Rascunho antigo A', '{"funcao":"vendas","modo":"treino"}'));
    const v2 = Number(db.savePendingApproval(tel, 'Rascunho novo B', '{"funcao":"vendas","modo":"treino"}'));
    const a5 = await post('/command/approve/' + v2, { phone: tel, draft: 'Rascunho novo B' });
    const fila5 = (db.getPendingApprovals() as any[]).filter(a => a.phone === tel);
    confere('aprovar um rascunho tira da fila os outros do mesmo contato', a5.j.ok === true && !fila5.length, { a5, fila5, v1 });
    srv.close();
  }

  console.log('Fila de aprovação: só o que ainda não foi respondido (09/12)');
  {
    const tel = '5544970000041', outro = '5544970000042';
    const ctx = (modo: string) => JSON.stringify({ funcao: 'vendas', modo });
    const r1 = Number(db.savePendingApproval(tel, 'Recebi as duas imagens', ctx('treino')));
    const fu = Number(db.savePendingApproval(tel, 'Follow-up de teste', ctx('follow-up')));
    const sens = Number(db.savePendingApproval(tel, 'Sobre os honorários…', JSON.stringify({ funcao: 'vendas', modo: 'ligada', revisao: { sensivel: 'honorários' } })));
    const r2 = Number(db.savePendingApproval(tel, 'Recebi mais essas duas imagens', ctx('treino')));
    const r3 = Number(db.savePendingApproval(outro, 'Rascunho de outro contato', ctx('treino')));
    const subst = db.substituirRascunhosDeVendas(tel, r2);
    const ids = () => (db.getPendingApprovals() as any[]).map(a => Number(a.id));
    confere('rascunho novo de Vendas substitui o anterior do mesmo contato (follow-up, assunto sensível e outro contato ficam)',
      subst.length === 1 && subst[0] === r1 && ids().includes(r2) && ids().includes(fu) && ids().includes(sens) && ids().includes(r3), { subst, ids: ids() });
    db.saveMessage(tel, 'wesley', 'Respondi eu mesmo');
    confere('o Dr. Wesley respondeu: rascunhos do contato saem da fila', !ids().includes(r2) && !ids().includes(fu) && !ids().includes(sens) && ids().includes(r3), ids());
    const r4 = Number(db.savePendingApproval(outro, 'Outro rascunho', ctx('treino')));
    db.saveMessage(outro, 'iara', 'Aviso automático de prazo');
    confere('mensagem automática da Iara (aviso) não tira rascunho da fila', ids().includes(r3) && ids().includes(r4), ids());
    db.getDb().prepare('DELETE FROM pending_approvals WHERE phone = ?').run(outro);
  }

  console.log('Arquivos do cliente: uma resposta pelo lote, lidos pelo conteúdo (10/12)');
  {
    const tel = '5549900001124';
    const { textoDoAnexo, podeLer } = await import('../src/flow/leitorDeArquivo');
    const laudo = textoDoAnexo('imagem_2026-12-10_19h50.jpg', 'Laudo final da BB Seguros (cebola, granizo), prejuízo 8,88%');
    confere('anexo lido leva o nome e o que ele é', laudo === '[Documento recebido: imagem_2026-12-10_19h50.jpg — conteúdo: Laudo final da BB Seguros (cebola, granizo), prejuízo 8,88%]', laudo);
    const fwd = textoDoAnexo('pdf seguro.pdf', 'Apólice do BB', '[Mensagem encaminhada pelo contato, escrita por outra pessoa] pdf seguro.pdf');
    confere('PDF encaminhado com legenda mantém a marca de documento recebido', /\n\[Documento recebido: pdf seguro\.pdf — conteúdo: Apólice do BB\]$/.test(fwd), fwd);
    confere('lê foto e PDF, não lê vídeo', podeLer('image', 'image/jpeg') === 'imagem' && podeLer('document', 'application/pdf') === 'pdf' && podeLer('video', 'video/mp4') === null);
    const { compactarArquivos } = await import('../src/vendas/vendas');
    const hist = [{ role: 'iara', body: 'Se tiver a apólice, pode mandar?' }]
      .concat(Array.from({ length: 12 }, () => ({ role: 'client', body: textoDoAnexo('imagem.jpg', 'Foto da lavoura com dano de granizo') })))
      .concat([{ role: 'client', body: laudo }, { role: 'client', body: 'Ela não cresceu.' }]);
    const c = compactarArquivos(hist);
    confere('sequência de arquivos vira uma linha e o pedido anterior da Iara continua visível', c.length === 3 && c[0].role === 'iara' && /13 arquivos recebidos: Foto da lavoura com dano de granizo; Laudo final/.test(c[1].body), c);
    // Janela: lead espera 6 s; arquivo estende para 90 s; texto depois não encurta
    db.acumularNaJanela(tel, 'Paga 13600 de seguro', 'Teste', 0.1);
    const mins = () => Number((db.getDb().prepare('SELECT minutos_espera FROM janelas_resposta WHERE phone = ?').get(tel) as any)?.minutos_espera);
    confere('lead com texto: 6 s', Math.abs(mins() - 0.1) < 0.001, mins());
    db.acumularNaJanela(tel, laudo, 'Teste', 0.1, 1.5);
    db.acumularNaJanela(tel, 'Ela não cresceu.', 'Teste', 0.1);
    confere('chegou arquivo: espera 90 s e texto seguinte não encurta', Math.abs(mins() - 1.5) < 0.001, mins());
    db.removerJanela(tel);
    confere('sem mensagem nova durante a redação: responde normalmente', db.devolverParaJanela(tel, 'bloco anterior') === false);
    db.acumularNaJanela(tel, 'Ela não cresceu.', 'Teste', 0.1);
    confere('mensagem nova durante a redação: bloco anterior volta para a janela, à frente', db.devolverParaJanela(tel, 'bloco anterior') === true
      && (db.getDb().prepare('SELECT textos FROM janelas_resposta WHERE phone = ?').get(tel) as any).textos === 'bloco anterior\nEla não cresceu.');
    db.removerJanela(tel);
  }

  console.log('Histórico menor nas respostas (11/12)');
  {
    const { formatarHistorico } = await import('../src/responder/historico');
    const longo = 'x'.repeat(500);
    const hist = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'iara' : 'client', body: `msg ${i} ` + longo }));
    const t = formatarHistorico(hist);
    const linhas = t.split('\n');
    confere('30 mensagens: 15 antigas encurtadas e 15 completas', /Resumo das 15 mensagens anteriores/.test(t) && linhas.filter(l => l.length > 400).length === 15 && linhas.filter(l => /…$/.test(l)).length === 15, linhas.length);
    confere('a mais recente vai inteira', t.endsWith('Iara: msg 29 ' + longo));
    const curto = formatarHistorico([{ role: 'client', body: 'Oi' }, { role: 'wesley', body: 'Bom dia' }]);
    confere('conversa curta não ganha cabeçalho de resumo', curto === 'Cliente: Oi\nDr. Wesley: Bom dia', curto);
  }

  console.log('Expressões de espanto: sem repetir "barbaridade" (11/12)');
  {
    const { ajustarEspanto, blocoEspanto, espantosEm } = await import('../src/responder/expressoes');
    // A conversa do print de 11/12
    const h = [
      { role: 'client', body: 'Seguro. Paguei o fiscal veio e fez a coleta e me falou que daria 29 por hec. Porém colhi 15 e aí me lasquei' },
      { role: 'client', body: 'Mas já faz 3 anos isso' },
      { role: 'iara', body: 'Barbaridade, 29 prometido e colheu 15, imagino a revolta. O que o senhor plantou nessa lavoura, foi soja?' },
      { role: 'client', body: 'Soja' },
      { role: 'iara', body: 'Soja, certo. E esse seguro foi feito por qual banco ou empresa?' },
      { role: 'client', body: 'Particular. Agrobrasil' },
    ];
    const r = ajustarEspanto('Barbaridade, seguro particular e ainda pagou menos do que prometeram. Foi em qual safra, mais ou menos?', h);
    confere('"Barbaridade" repetida sai da 3ª mensagem', r.mensagem === 'Seguro particular e ainda pagou menos do que prometeram. Foi em qual safra, mais ou menos?' && r.tirou[0] === 'barbaridade', r);
    const nova = ajustarEspanto('Que coisa absurda, seguro particular e ainda pagou menos. Foi em qual safra?', h, 'Particular. Agrobrasil, e pagaram só metade');
    confere('expressão nova (não usada) passa quando ele conta injustiça', nova.tirou.length === 0 && nova.mensagem.startsWith('Que coisa absurda'), nova);
    const seguida = ajustarEspanto('Meu Deus, como pode fazerem isso? E foi em qual safra?', h.concat([{ role: 'iara', body: 'Nossa, que coisa de doido o que fizeram. Qual seguradora?' }, { role: 'client', body: 'Agrobrasil' }]));
    confere('logo depois de outra mensagem com espanto, a exclamação inteira sai', seguida.mensagem === 'E foi em qual safra?', seguida);
    const meio = ajustarEspanto('Foi em qual safra? Barbaridade isso.', h);
    confere('expressão no meio não é cortada às cegas', meio.tirou.length === 0, meio);
    confere('"que absurdo" e "que coisa absurda" contam como a mesma', espantosEm('Que absurdo o que fizeram contigo')[0] === 'absurdo' && espantosEm('que coisa absurda')[0] === 'absurdo');
    const b = blocoEspanto(h, 'Agrobrasil, e negaram o resto');
    confere('prompt avisa o que já foi usado e o que está livre', /NÃO use de novo.*Barbaridade/.test(b) && /Que coisa absurda/.test(b) && !/Se couber uma, escolha uma destas[^\n]*Barbaridade/.test(b), b);
    confere('sem espanto no histórico, nada muda', ajustarEspanto('Barbaridade, que situação. Qual banco?', [{ role: 'client', body: 'O banco tomou minha terra no leilão' }]).tirou.length === 0);
    const leo = ajustarEspanto('Que coisa absurda. E foi dívida em qual banco?', [{ role: 'client', body: 'Na verdade eu paguei todos os meus contratos' }]);
    confere('caso Leonir (14/12): sem injustiça na fala dele, o espanto sai', leo.mensagem === 'E foi dívida em qual banco?', leo);
    confere('prompt proíbe espanto quando ele não contou injustiça', /NÃO use nenhuma expressão de espanto/.test(blocoEspanto([], 'Planto soja')));
    const duas = [{ role: 'client', body: 'negaram' }, { role: 'iara', body: 'Barbaridade. Qual seguradora?' }, { role: 'client', body: 'cancelaram' }, { role: 'iara', body: 'Meu Deus, como pode fazerem isso? Qual safra?' }, { role: 'client', body: 'soja' }, { role: 'iara', body: 'E de que ano?' }, { role: 'client', body: 'e ainda pagaram só metade' }];
    confere('no máximo 2 espantos na conversa', ajustarEspanto('Nossa, que coisa ein. Tem a apólice aí?', duas).tirou.length === 1);
  }

  console.log('Follow-up do lead de anúncio que não respondeu (12/12)');
  {
    const fa = await import('../src/followup/anuncio');
    const sp = (iso: string) => Date.parse(iso + '-03:00');
    const fmt = (ms: number) => new Date(ms - 3 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
    // Clique numa quinta às 10h: 12h; sexta 09h; domingo 10h; terça 10h; quinta 10h
    const c1 = sp('2026-12-10T10:00:00');
    const h: string[] = []; let ant: number | null = null;
    for (let i = 0; i < 5; i++) { ant = fa.horarioDoToque(i, c1, ant); h.push(fmt(ant)); }
    confere('clique às 10h: +2h, manhã seguinte, 3º, 5º e 7º dia (inclui fim de semana)', h.join('|') === '2026-12-10 12:00|2026-12-11 09:00|2026-12-13 10:00|2026-12-15 10:00|2026-12-17 10:00', h);
    // Clique às 19h (regra de 14/12): o 1º sai no mesmo dia, às 19h45; o 2º respeita as 20 h de intervalo
    const c2 = sp('2026-12-10T19:00:00');
    const t0 = fa.horarioDoToque(0, c2, null), t1 = fa.horarioDoToque(1, c2, t0);
    confere('clique às 19h: 1º às 19h45 do mesmo dia, 2º 20 h depois', fmt(t0) === '2026-12-10 19:45' && fmt(t1) === '2026-12-11 15:45', [fmt(t0), fmt(t1)]);
    confere('clique às 18h20: 1º às 19h45 do mesmo dia', fmt(fa.horarioDoToque(0, sp('2026-12-10T18:20:00'), null)) === '2026-12-10 19:45');
    confere('clique às 19h40: 1º 10 min depois, 19h50', fmt(fa.horarioDoToque(0, sp('2026-12-10T19:40:00'), null)) === '2026-12-10 19:50');
    confere('clique às 19h55: 1º às 08h do dia seguinte', fmt(fa.horarioDoToque(0, sp('2026-12-10T19:55:00'), null)) === '2026-12-11 08:00');
    const c3 = sp('2026-12-10T23:30:00');
    confere('clique de madrugada: 3º dia no horário mais tarde permitido (19h)', fmt(fa.horarioDoToque(2, c3, sp('2026-12-12T09:00:00'))) === '2026-12-13 19:00');
    confere('nunca dois toques com menos de 20 h', fa.horarioDoToque(2, c1, sp('2026-12-13T08:00:00')) >= sp('2026-12-14T04:00:00'));
    confere('janela 08h–20h', fmt(fa.dentroDaJanela(sp('2026-12-10T06:10:00'))) === '2026-12-10 08:00' && fmt(fa.dentroDaJanela(sp('2026-12-10T20:00:00'))) === '2026-12-11 08:00');
    const s = (iso: string) => Math.floor(sp(iso) / 1000);
    const base = [{ role: 'client', body: 'Olá! Vi o anúncio do Proagro', created_at: s('2026-12-10T10:00:05') },
      { role: 'iara', body: 'Bom dia, tudo em paz por aí?\nTeve problemas com o Proagro na lavoura ou teria outra dúvida?', created_at: s('2026-12-10T10:02:00') }];
    const baseNova = [base[0], { ...base[1], body: (await import('../src/recepcao')).ABERTURA_LEAD }];
    confere('abertura nova: sem resposta segue, resposta desarma', fa.motivoParaParar(baseNova, c1) === null
      && fa.motivoParaParar([...baseNova, { role: 'client', body: 'sim', created_at: s('2026-12-10T15:00:00') }], c1)?.status === 'respondeu');
    confere('sem resposta depois da abertura: segue', fa.motivoParaParar(base, c1) === null);
    confere('mensagens do próprio clique não desarmam', fa.motivoParaParar([{ role: 'client', body: 'oi', created_at: s('2026-12-10T10:00:20') }, ...base], c1) === null);
    confere('qualquer resposta desarma', fa.motivoParaParar([...base, { role: 'client', body: 'ok', created_at: s('2026-12-10T15:00:00') }], c1)?.status === 'respondeu');
    confere('Dr. Wesley escreveu: desarma', fa.motivoParaParar([...base, { role: 'wesley', body: 'Bom dia', created_at: s('2026-12-10T11:00:00') }], c1)?.status === 'wesley');
    confere('produtor só pelo que ele escreveu', fa.pareceProdutor(['planto soja, perdi a safra']) && !fa.pareceProdutor(['Olá! Vi o anúncio do Proagro negado']));
    confere('textos fixos do Dr. Wesley', fa.TEXTOS_ANUNCIO.length === 5 && fa.TEXTOS_ANUNCIO[0] === 'Conseguiu ver minha mensagem??' && /Facebook cobrou de mim/.test(fa.TEXTOS_ANUNCIO[3]));

    // Rodada de ponta a ponta (sem CRM): arma, manda o 1º toque e desarma quando ele responde
    db.setSetting('funcao_vendas', 'ligada'); db.setSetting('disparo_proximo_em', '0');
    const tel = '5544999990001', agora = Date.now(), seg = Math.floor(agora / 1000);
    fa.armarAnuncio(tel, agora - 3 * 3600000);
    const d = db.getDb();
    d.prepare('INSERT INTO messages (phone, role, body, created_at) VALUES (?, ?, ?, ?)').run(tel, 'client', 'Olá, vi o anúncio', seg - 3 * 3600 + 5);
    d.prepare('INSERT INTO messages (phone, role, body, created_at) VALUES (?, ?, ?, ?)').run(tel, 'iara', 'Boa tarde, tudo em paz por aí?', seg - 3 * 3600 + 60);
    const hSP = new Date(agora - 3 * 3600000).getUTCHours();
    const antes = enviados.length;
    const r1 = await fa.rodarFollowupAnuncio(agora);
    if (hSP >= 8 && hSP < 20) confere('1º toque sai pela rodada', r1.status === 'enviado' && r1.toque === 1 && enviados.slice(antes).some(e => e.message === 'Opa! Aqui é o Wesley. Conseguiu ver minha mensagem??'), enviados.slice(antes));
    else confere('fora da janela (20h–08h): nada sai', r1.status === 'nada' && enviados.length === antes, r1);
    d.prepare('INSERT INTO messages (phone, role, body, created_at) VALUES (?, ?, ?, ?)').run(tel, 'client', 'sou produtor sim', seg);
    await fa.rodarFollowupAnuncio(agora + 60000);
    const st = d.prepare('SELECT status FROM fu_anuncio WHERE phone = ?').get(tel) as any;
    confere('resposta desarma a sequência', st?.status === 'respondeu', st);
    // Limite por dia e frases editáveis (12/12)
    confere('padrão: 30 por dia e as frases originais', fa.configAnuncio().limiteDia === 30 && fa.configAnuncio().textos[0] === 'Conseguiu ver minha mensagem??');
    confere('não salva com mensagem vazia', 'erro' in (fa.salvarConfigAnuncio({ textos: ['a', '', 'c', 'd', 'e'] }) as any));
    fa.salvarConfigAnuncio({ textos: ['Oi, viu?', 'Bom dia! Planta?', 'c', 'd', 'e'], limiteDia: 0 });
    const tel2 = '5544999990002';
    fa.armarAnuncio(tel2, agora - 3 * 3600000);
    d.prepare('INSERT INTO messages (phone, role, body, created_at) VALUES (?, ?, ?, ?)').run(tel2, 'iara', (await import('../src/recepcao')).ABERTURA_LEAD, seg - 3 * 3600 + 60);
    const r2 = await fa.rodarFollowupAnuncio(agora);
    if (hSP >= 8 && hSP < 20) confere('limite do dia atingido: nada sai', r2.status === 'teto_diario', r2);
    fa.salvarConfigAnuncio({ limiteDia: 10, naoEnviar: [tel2] });
    await fa.rodarFollowupAnuncio(agora);
    if (hSP >= 8 && hSP < 20) confere('contato na lista "não enviar" sai da sequência', (d.prepare('SELECT status FROM fu_anuncio WHERE phone = ?').get(tel2) as any)?.status === 'excluido');
    db.setSetting('fu_anuncio_limite_30', ''); fa.salvarConfigAnuncio({ limiteDia: 10 });
    confere('teto antigo de 10 passa a 30 uma vez; depois vale a escolha da tela', fa.migrarLimiteDoAnuncio() && fa.configAnuncio().limiteDia === 30
      && (fa.salvarConfigAnuncio({ limiteDia: 10 }), !fa.migrarLimiteDoAnuncio()) && fa.configAnuncio().limiteDia === 10);
    db.setSetting('fu_anuncio_config', '');
    // "Aqui é o Wesley" + nome do contato (23/12)
    const ab = await import('../src/followup/abertura');
    confere('com nome', ab.comAberturaDoWesley('Conseguiu ver minha mensagem??', 'João') === 'Opa, João! Aqui é o Wesley. Conseguiu ver minha mensagem??');
    confere('aproveita o cumprimento do texto', ab.comAberturaDoWesley(fa.TEXTOS_ANUNCIO[1], 'João').startsWith('Bom dia, João! Aqui é o Wesley. Só pra eu entender'));
    confere('cumprimento que já traz o nome não duplica', ab.comAberturaDoWesley('Oi, João! viu?', 'João') === 'Opa, João! Aqui é o Wesley. Viu?');
    confere('"Opa" do texto não duplica', ab.comAberturaDoWesley('Opa, tudo certo?', 'João') === 'Opa, João! Aqui é o Wesley. Tudo certo?');
    confere('sem nome e sem repetir a apresentação', ab.comAberturaDoWesley('viu?', '') === 'Opa! Aqui é o Wesley. Viu?' && ab.comAberturaDoWesley('Aqui é o Wesley. Viu?', 'João') === 'Aqui é o Wesley. Viu?');
    confere('nome seguro', ab.primeiroNomeSeguro('JOSÉ da Silva') === 'José' && ab.primeiroNomeSeguro('🌾 Nenê') === 'Nenê');
    for (const n of ['5544999990001', 'Fazenda Santa Rita', 'Agropecuária Silva', 'Dr. Wesley Veiga', 'Lead Proagro', 'JB', '', null]) confere(`"${n}" não vira nome`, ab.primeiroNomeSeguro(n) === '');
    const { garantirIdentificacao } = await import('../src/responder/identificacao');
    confere('não vira "Aqui é a Iara"', garantirIdentificacao('5544999990055', 'Oi! Aqui é o Wesley. O Dr. Wesley Veiga') === 'Oi! Aqui é o Wesley. O Dr. Wesley Veiga');
    const nCab = enviados.length;
    await (await import('../src/responder/send')).sendMessage('5544999990056', 'Oi, Ana! Aqui é o Wesley. Conseguiu ver?', { rotulo: 'rascunho aprovado', contexto: 'literal' });
    confere('sai sem o cabeçalho "Iara - Secretária"', enviados.slice(nCab).map(e => e.message).join() === 'Oi, Ana! Aqui é o Wesley. Conseguiu ver?', enviados.slice(nCab));
    const mt = await import('../src/followup/motor');
    const lead01 = { id: 'l', etiqueta: 'et:01', grupo: 'verificados', mensagens: [] } as any, cli = { id: 'c', etiqueta: 'Clientes Processos ativos', grupo: 'todos', mensagens: [] } as any;
    const tokenIara = process.env.WASPEED_TOKEN_IARA; delete process.env.WASPEED_TOKEN_IARA;
    confere('follow-up de lead sai pelo número dele, como Wesley; cliente continua com a Iara', mt.linhaDoTipo({ ...lead01, linha: 'iara' }) === 'principal' && mt.falaComoWesley(lead01) && !mt.falaComoWesley(cli));
    process.env.WASPEED_TOKEN_IARA = 'x';
    confere('número da Iara ligado e escolhido no cartão: sai por ela, sem falar como Wesley', mt.linhaDoTipo({ ...lead01, linha: 'iara' }) === 'iara' && !mt.falaComoWesley({ ...lead01, linha: 'iara' }));
    if (tokenIara === undefined) delete process.env.WASPEED_TOKEN_IARA; else process.env.WASPEED_TOKEN_IARA = tokenIara;
    const dsp = await import('../src/vendas/disparo');
    const travar = (min: number) => db.setSetting('disparo_freio', JSON.stringify({ em: Date.now() - min * 60000, motivo: 'x' }));
    travar(5); confere('freio recente não se solta sozinho', !dsp.soltarFreioSeVoltou() && !!dsp.consumoHoje().freio);
    travar(20); confere('WhatsApp de volta: freio se solta', dsp.soltarFreioSeVoltou() && !dsp.consumoHoje().freio);
    for (let i = 0; i < 2; i++) { travar(20); dsp.soltarFreioSeVoltou(); }
    travar(20); confere('no máximo 3 vezes por dia', !dsp.soltarFreioSeVoltou() && !!dsp.consumoHoje().freio);
    dsp.soltarFreio();
    db.setSetting('funcao_vendas', 'treino');
  }

  console.log('Cumprimento sozinho: chegada ou despedida pelas 15 mensagens anteriores (13/12)');
  {
    const sd = await import('../src/flow/saudacao');
    for (const c of ['Boa tarde', 'boa noite!', 'Bom dia, tudo bem?', 'Oi', 'Olá', 'Bom dia Dr.']) confere(`"${c}" é só cumprimento`, sd.ehSoCumprimento(c));
    for (const c of ['ok obrigado', 'Boa tarde, quero saber do Proagro', 'Valeu']) confere(`"${c}" não é só cumprimento`, !sd.ehSoCumprimento(c));
    const agora = Math.floor(Date.now() / 1000);
    confere('sem conversa antes = chegada', sd.saudacaoPelaRegra([], agora) === 'inicial');
    confere('conversa parada há 5 h = chegada', sd.saudacaoPelaRegra([{ role: 'iara', body: 'Até mais!', created_at: agora - 5 * 3600 }], agora) === 'inicial');
    confere('conversa de agora há pouco = depende do contexto (IA)', sd.saudacaoPelaRegra([{ role: 'iara', body: 'Boa noite, até amanhã', created_at: agora - 60 }], agora) === null);
    const hist = [{ role: 'iara', body: 'a', created_at: 1 }, { role: 'client', body: 'b', created_at: 2 }, { role: 'client', body: 'Boa tarde', created_at: 3 }];
    const ant = sd.mensagensAnteriores(hist, 'Boa tarde');
    confere('o bloco que acabou de chegar não entra nas anteriores', ant.length === 2 && ant[1].body === 'b', ant);
    confere('no máximo 15 anteriores', sd.mensagensAnteriores(Array.from({ length: 30 }, (_, i) => ({ role: 'iara', body: 'x' + i, created_at: i })), 'Oi').length === 15);
    const telNovo = '5555900001111';
    confere('lead novo que manda só "Boa tarde" = chegada (sem IA)', (await sd.saudacaoInicialOuFinal(telNovo, 'Boa tarde')) === 'inicial');
  }

  console.log('Entrevista de lavoura, safra e ano nunca pulada (caso Mauro, 13/12)');
  {
    const vd = await import('../src/vendas/vendas');
    const f1 = vd.dadosEssenciaisQueFaltam('proagro_negado', 'Fui enganado. Alegaram que os mapas não tavam certo', null);
    confere('Mauro: faltam lavoura, safra e ano', f1.length === 3, f1);
    const f2 = vd.dadosEssenciaisQueFaltam('proagro_negado', 'Plantei soja na safra 23/24', null);
    confere('soja na safra 23/24: nada falta', f2.length === 0, f2);
    confere('revisão de cédula não exige lavoura e safra', vd.dadosEssenciaisQueFaltam('revisao_de_cedulas_rurais', 'quero revisar', null).length === 0);
    confere('pedir documento sem perguntar lavoura/safra = pulou a entrevista', vd.pulouEssenciais('Que coisa absurda. O senhor tem o laudo aí?', f1));
    confere('dado na ficha do CRM (nota da equipe) conta como já sabido', vd.dadosEssenciaisQueFaltam('proagro_negado', 'Fui enganado', { ligacoesENotas: [{ em: 0, tipo: 'nota', titulo: 'Ligação', detalhe: 'Plantou soja na safra 22/23', autor: 'Wesley' }] } as any).length === 0);
    confere('pergunta do escritório ("soja ou milho?") não conta como resposta', vd.dadosEssenciaisQueFaltam('proagro_negado', 'Não sei', null).length === 3);
    confere('o que a Iara identificou pelo contexto sai da lista', vd.combinarEssenciais(f1, { lavoura: 'milho', safra: 'safrinha', ano: null }).join() === 'de que ano');
    confere('sem o campo da Iara, fica a leitura automática', vd.combinarEssenciais(f1, undefined).length === 3);
    confere('contato novo: não usa a ficha', !vd.contatoComHistorico('5555900003333', [{ role: 'iara', body: 'Boa tarde, tudo em paz por aí?' }]));
    confere('Dr. Wesley já falou: usa a ficha', vd.contatoComHistorico('5555900003333', [{ role: 'wesley', body: 'oi' }]));
    confere('marcar ligação sem perguntar lavoura/safra = pulou', vd.pulouEssenciais('Pelo que contou vale a gente conversar. Qual o melhor dia e horário pra te ligar?', f1));
    confere('resposta sem pedido (lead sem tempo) não é travada', !vd.pulouEssenciais('Entendo a correria, fica tranquilo. Pode me chamar a qualquer hora.', f1));
    confere('caso Helio: pergunta + oferta de serviços juntas é travada', vd.juntouPerguntaComEncerramento('Que bom que deu tudo certo com o seguro, então. Só pra eu saber, o senhor planta o quê lá, soja, milho? Se um dia aparecer qualquer problema com banco, seguro ou Proagro, pode me chamar aqui, até fora do horário.'));
    confere('só a pergunta curta não é travada', !vd.juntouPerguntaComEncerramento('Que bom, então. E o senhor planta o quê lá, soja, milho?'));
    confere('só o encerramento não é travado', !vd.juntouPerguntaComEncerramento('Conta com a gente pra qualquer dúvida. Salva esse número, sem nenhum custo.'));
    confere('perguntar a lavoura = não pulou', !vd.pulouEssenciais('Que coisa absurda. E foi em qual lavoura, soja ou milho?', f1));
  }

  console.log('Frase de espera enquanto o rascunho aguarda aprovação (13/12)');
  {
    const esp = await import('../src/vendas/esperaAprovacao');
    confere('pediu áudio ou ligação = contato', esp.tipoDeEspera('Manda um áudio falado ou me liga, por favor', 'Iara sem certeza', true) === 'contato');
    confere('mandou documento = documento', esp.tipoDeEspera('[Documento recebido: laudo.pdf]', 'Iara sem certeza', false) === 'documento');
    confere('áudio confuso = confuso', esp.tipoDeEspera('Quando eu fiz, fiz no escritório', 'Iara sem certeza: Relato confuso e transcrito de áudio', true) === 'confuso');
    confere('resto = geral', esp.tipoDeEspera('Fui enganado', 'Iara sem certeza: cobra andamento', false) === 'geral');
    const tel = '5555900002222';
    const fr1 = esp.fraseDeEspera(tel, 'geral', false); esp.registrarEspera(tel, fr1);
    confere('frase de espera é um texto do Dr. Wesley', esp.FRASES_ESPERA.geral.includes(fr1));
    confere('não repete a última frase usada', esp.fraseDeEspera(tel, 'geral', false) !== fr1);
    confere('"Recebi seu áudio" só quando veio áudio', !esp.fraseDeEspera(tel, 'confuso', false).startsWith('Recebi seu áudio'));
    const telF = '5555900004444';
    db.savePendingApproval(telF, 'toque', JSON.stringify({ funcao: 'vendas', modo: 'follow-up', regra: 'Follow-up 1' }));
    confere('toque de follow-up na fila não conta como resposta pendente', !db.temRespostaNaFila(telF));
    db.savePendingApproval(telF, 'resposta', JSON.stringify({ funcao: 'vendas', modo: 'ligada', regra: 'POP' }));
    confere('resposta na fila: follow-up não sai por cima', db.temRespostaNaFila(telF) && db.temRespostaNaFila('555500004444'));
    const telI = '5555900006666';
    confere('caso Leonir: "que coisa absurda" não sai para quem não contou injustiça', !esp.fraseDeEspera(telI, 'confuso', false, 'Na verdade eu paguei todos os meus contratos').includes('absurda'));
    confere('relato de injustiça pode receber "que coisa absurda"', esp.fraseDeEspera(telI, 'confuso', false, 'O seguro negaram e eu perdi tudo').includes('absurda'));
    confere('esclarecimento: texto do Dr. Wesley', esp.PERGUNTA_ESCLARECIMENTO.includes('Mas só pra eu entender direito: foi caso de Proagro ou Seguro negado, ou, caso de dívida no banco, ou, caso de juros altos?'));
    const telE = '5555900007777';
    confere('esclarecimento pode na 1ª dúvida', esp.podeEsclarecer(telE, [{ role: 'client', body: 'paguei tudo' }]));
    confere('esclarecimento não repete se já foi perguntado', !esp.podeEsclarecer(telE, [{ role: 'assistant', body: esp.PERGUNTA_ESCLARECIMENTO }]));
    esp.registrarEsclarecimento(telE);
    confere('esclarecimento uma vez por conversa', !esp.podeEsclarecer(telE, []));
    // Caso 45 9801-4989 (14/12): quem diz que não é produtor não recebe a pergunta de esclarecimento
    confere('não produtor: "não não mexo com lavoura"', esp.disseQueNaoEhProdutor('Boa tarde não não mexo com lavoura'));
    confere('não produtor: "não sou agricultor"', esp.disseQueNaoEhProdutor('nao sou agricultor'));
    confere('"não tenho seguro na lavoura" não é barrado', !esp.disseQueNaoEhProdutor('não tenho seguro na lavoura'));
    confere('não produtor: "a gente não trabalha com roça"', esp.disseQueNaoEhProdutor('a gente não trabalha com roça'));
    confere('falando pelo pai não conta como não produtor', !esp.disseQueNaoEhProdutor('não mexo com lavoura, mas meu pai sim'));
    confere('quem teve problema na lavoura não é barrado', !esp.disseQueNaoEhProdutor('o proagro não pagou a lavoura de soja'));
    confere('"paguei tudo" não é barrado', !esp.disseQueNaoEhProdutor('paguei tudo'));
    confere('no máximo uma a cada 3 h', !esp.podeMandarEspera(tel) && esp.podeMandarEspera(tel, Date.now() + 3 * 3600 * 1000 + 1));
  }

  console.log('Caso que exige o Dr. Wesley (14/12, caso Leonir)');
  {
    const enc = await import('../src/vendas/encaminhar');
    confere('frase do Dr. Wesley (com a correção aprovada)', enc.FRASE_EXIGE_WESLEY === 'Entendi. Bem, essa situação exige que seja realmente o Dr. Wesley pra responder, então vou pedir pra ele entrar em contato. Combinado?');
    confere('pergunta da cidade em mensagem separada', enc.perguntaCidade('M') === 'Mas aproveitando, o senhor é de qual cidade?' && enc.perguntaCidade('F').includes('a senhora'));
    const telW = '5555900008888';
    confere('ainda não encaminhado', !enc.jaEncaminhou(telW, [{ role: 'client', body: 'paguei tudo' }]));
    confere('frase no histórico = já encaminhado', enc.jaEncaminhou(telW, [{ role: 'iara', body: 'Boa noite! ' + enc.FRASE_EXIGE_WESLEY }]));
    enc.registrarEncaminhamento(telW);
    confere('uma vez por conversa', enc.jaEncaminhou(telW, []));
    confere('depois do encaminhamento a entrevista segue as ★ e sem marcar ligação', /★ do ROTEIRO DO PRODUTO/.test(enc.BLOCO_JA_ENCAMINHADO) && /não pergunte dia e horário/i.test(enc.BLOCO_JA_ENCAMINHADO) && /OFERTA DE OUTROS SERVIÇOS/.test(enc.BLOCO_JA_ENCAMINHADO));
  }

  console.log('POP da entrevista (revisão do Dr. Wesley, 14/12)');
  {
    const vd = await import('../src/vendas/vendas');
    confere('dívida no banco vira roteiro de dívida', vd.produtoPelaConversa('Tô devendo no Sicredi, não consigo pagar a parcela do trator') === 'revisao_de_cedulas_rurais');
    confere('"cooperativa" e "prorrogação" também', vd.produtoPelaConversa('tenho uma dívida na cooperativa, queria a prorrogação') === 'revisao_de_cedulas_rurais');
    confere('ficha "demorando", mas ele diz que negaram = Proagro negado', vd.produtoPelaConversa('o banco negou meu proagro') === 'proagro_negado');
    confere('Proagro sem resposta = demorando', vd.produtoPelaConversa('meu proagro tá parado, sem resposta até agora') === 'proagro_demorando');
    confere('anúncio de seguro, mas o banco negou o Proagro = Proagro', vd.produtoPelaConversa('não foi seguro não, foi o proagro que o banco negou') !== 'seguro_agricola_de_lavoura');
    confere('seguro da máquina = seguro de máquinas', vd.produtoPelaConversa('o seguro do trator não pagou') === 'seguro_de_maquinas');
    confere('só cumprimento não muda o produto', vd.produtoPelaConversa('Boa tarde') === null);
    const pergs = ['★ O que plantou?', '★ Em qual banco?', 'Quanto foi o financiamento?'];
    const r1 = vd.blocoRoteiro(pergs, {}, false);
    confere('roteiro marca as ★', /1\. ★ O que plantou\?/.test(r1) && /3\. Quanto foi/.test(r1) && !/3\. ★/.test(r1));
    const r2 = vd.blocoRoteiro(pergs, { '1': { resposta: 'soja' } }, true);
    confere('conversa estruturada mostra só as ★ que faltam', /Em qual banco/.test(r2) && !/O que plantou/.test(r2) && !/Quanto foi/.test(r2));
    confere('conversa estruturada sem ★ faltando = sem roteiro', vd.blocoRoteiro(pergs, { '1': { resposta: 'soja' }, '2': { resposta: 'BB' } }, true) === '');
    confere('roteiro sem ★ (ainda não editado no CRM) trata todas como obrigatórias', /1\. O que plantou/.test(vd.blocoRoteiro(['O que plantou?'], {}, false)));
    const remap = vd.respostasPorPergunta(['★ Já está vencida?', '★ Com qual banco?'], { '1': { pergunta: 'Qual banco?', resposta: 'Sicredi' }, '2': { pergunta: 'Com qual banco?', resposta: 'BB' } });
    confere('resposta antiga vai pela pergunta, não pelo número', !remap['1'] && remap['2']?.resposta === 'BB');
    const falt = vd.estrelasQueFaltam(pergs, {}, [2, 3, 9]);
    confere('★ que faltam: só ★ válidas', falt.length === 1 && falt[0] === 'Em qual banco?');
    confere('★ respondida na ficha não conta', vd.estrelasQueFaltam(pergs, { '2': { resposta: 'BB' } }, [2]).length === 0);
    confere('pedir documento faltando ★ = vai para aprovação', vd.pulouEstrelas('Me manda a foto do contrato?', falt));
    confere('perguntar a ★ = sai normal', !vd.pulouEstrelas('E foi em qual banco o financiamento?', falt));
    confere('sem ★ faltando, pedir documento sai normal', !vd.pulouEstrelas('Me manda a foto do contrato?', []));
    const b = vd.blocoOferta('05', false);
    confere('oferta nas etapas do Dr. Wesley', ['02', '04', '05', '06', '09', '11', '12'].every(c => b.includes(c + ' ')) && /Não esquece de mim quando precisar/.test(b));
    confere('oferta já feita na etapa = não repete', /JÁ OFERECIDO nesta etapa/.test(vd.blocoOferta('05', true)));
    const telO = '5555900007777';
    confere('oferta no histórico recente = já feita', vd.ofertaFeitaNaEtapa(telO, [{ role: 'iara', body: 'Aproveitando, fazemos também aposentadoria rural. Não esquece de mim quando precisar.' }], null) && vd.ofertaFeitaNaEtapa(telO, [{ role: 'iara', body: 'Não esquece de mim quando precisar.' }], 3));
    confere('sem oferta = ainda não feita', !vd.ofertaFeitaNaEtapa(telO, [{ role: 'iara', body: 'E foi em qual safra?' }], 0));
    confere('oferta junto com pergunta da entrevista continua travada', vd.juntouPerguntaComEncerramento('Fazemos também revisão de juros, conta com a gente. E o senhor planta o quê?'));
  }

  console.log('Leitura do caso antes de responder (15/12: Leandro, 19 99962-0759, Marcio, Camaquã)');
  {
    const ctx = await import('../src/responder/contexto');
    const vd = await import('../src/vendas/vendas');
    // Trava de safra: "26/26" (Marcio) e "23/24" contam; ano sozinho não é safra
    const falta = (t: string) => vd.dadosEssenciaisQueFaltam('proagro_negado', t, null);
    confere('safra "26/26" reconhecida (Marcio)', !falta('Custei na cultura de trigo. 26/26').includes('qual safra'));
    confere('safra "23/24" reconhecida', !falta('soja 23/24 em 2024').includes('qual safra'));
    confere('"safra de verão" reconhecida', !falta('soja da safra de verão de 2024').includes('qual safra'));
    // Quem conduz: o Dr. Wesley falou por último antes da resposta do Leandro
    const leandro = [
      { role: 'wesley', body: 'pedi pra ele já' }, { role: 'wesley', body: 'mas até agora não me respondeu' },
      { role: 'wesley', body: 'Bom diaa' }, { role: 'wesley', body: '[áudio do Dr. Wesley] O gerente te mandou alguma coisa?' },
      { role: 'client', body: 'Bom dia, doutor, tudo bem? Não, pois sim, mas eu também pedi aquele mesmo dia que você pediu, e ele' },
    ];
    const q = ctx.quadroDaConversa(leandro);
    confere('Leandro: conversa conduzida pelo Dr. Wesley', q.conduz === 'wesley' && /gerente/.test(q.respondendoA || ''));
    confere('Leandro: o pedido à IA diz a que ele está respondendo', /próprio Dr\. Wesley/.test(ctx.blocoQuemConduz(leandro)) && /Bom diaa/.test(ctx.blocoQuemConduz(leandro)));
    confere('sem fala do escritório, sem bloco', ctx.blocoQuemConduz([{ role: 'client', body: 'oi' }]) === '');
    // Ritmo de robô, com mensagens reais dos registros
    const cama = [{ role: 'iara', body: 'E foi em qual safra?' }, { role: 'client', body: 'Safra 2023/2024 em Camaquã' }];
    confere('"Anotado, safra 2023/2024 em Camaquã." = eco', ctx.ritmoDeRobo('Anotado, safra 2023/2024 em Camaquã. Só pra completar: o financiamento da lavoura foi por qual banco?', cama).length > 0);
    const cama2 = cama.concat([{ role: 'iara', body: 'Anotado, safra 2023/2024 em Camaquã. Só pra completar: o financiamento foi por qual banco?' }, { role: 'client', body: 'Caixa' }]);
    confere('"Caixa, anotado." depois de outro "anotado" = robô', ctx.ritmoDeRobo('Caixa, anotado. E essa negativa foi só a carta de ciência de 26/06/2024?', cama2).length > 0);
    confere('"Beleza, 2 de agosto de 2026, anotado." = eco', ctx.ritmoDeRobo('Beleza, 2 de agosto de 2026, anotado. E a cebola era plantio de muda ou de semente?', [{ role: 'client', body: 'foi 2 de agosto de 2026' }]).length > 0);
    confere('"Certo, Mauro, milho do plantio de dezembro de 2025." = eco', ctx.ritmoDeRobo('Certo, Mauro, milho do plantio de dezembro de 2025. Obrigado.', [{ role: 'client', body: 'milho plantio de dezembro de 2025' }]).length > 0);
    confere('direto à pergunta = natural', ctx.ritmoDeRobo('E o financiamento dessa lavoura foi por qual banco?', cama).length === 0);
    confere('reação curta sem devolver o dado = natural', ctx.ritmoDeRobo('Constantina, boa terra de trigo. E o banco negou o Proagro quando, mais ou menos?', [{ role: 'client', body: 'Constantina/RS' }]).length === 0);
    confere('"Entendi" depois de outra mensagem que abriu com "Entendi" = robô', ctx.ritmoDeRobo('Entendi. E isso foi em qual banco?', [{ role: 'iara', body: 'Entendi, Marcio, foi no trigo. E o problema foi com a seguradora?' }, { role: 'client', body: 'Cresol' }]).length > 0);
    confere('uma confirmação de vez em quando passa', ctx.ritmoDeRobo('Entendi. E isso foi em qual banco?', [{ role: 'iara', body: 'E qual era a lavoura?' }, { role: 'client', body: 'soja' }]).length === 0);
    // Esclarecimento: quem contou o caso não recebe a lista pronta
    confere('só a frase do anúncio = não contou nada', !ctx.contatoContouAlgo(['Olá! Vi o anúncio sobre Proagro negado ou atrasado e quero entender o caso.']));
    confere('áudio do carro = contou (19 99962-0759)', ctx.contatoContouAlgo(['Olá! Vi o anúncio sobre Proagro negado ou atrasado e quero entender o caso.', 'Eu emprestei meu nome, doutor, no banco Banespa, no banco Bradesco, para um rapaz tirar um automóvel']));
    // Registro do que foi escrito lendo a conversa (com cumprimento e apresentação na frente)
    ctx.registrarEscritoPeloContexto('5551998475482', 'Tranquilo, então vamos cobrar o gerente de novo por aqui.');
    confere('texto escrito pela IA não passa de novo pela leitura', ctx.foiEscritoPeloContexto('555198475482', 'Bom dia, Leandro! Tranquilo, então vamos cobrar o gerente de novo por aqui.'));
    confere('frase pronta passa pela leitura', !ctx.foiEscritoPeloContexto('555198475482', 'Opa, estamos aqui pra isso. Vou dar uma olhada com calma no que você mandou e te retorno. Combinado?'));
    confere('JSON com texto depois é lido (revisor indisponível)', ctx.extrairJson('{"ok": true, "problemas": []}\nObservação: {nada}')?.ok === true);
    // Mensagem que chega enquanto a Iara envia não é dada como "conversa do Wesley"
    const telR = '5519999620759';
    db.saveMessage(telR, 'client', 'Eu emprestei meu nome no Bradesco');
    db.saveMessage(telR, 'client', 'ele foi preso e o carro também não');
    db.saveMessage(telR, 'iara', 'Opa, acho que não peguei bem o que aconteceu.');
    confere('Iara falou por último ≠ conversa do Dr. Wesley', !(db as any).wesleyFalouPorUltimo(telR));
    db.saveMessage(telR, 'wesley', 'Boa tarde, me conta melhor');
    confere('Dr. Wesley falou por último = conversa dele', (db as any).wesleyFalouPorUltimo(telR));
    // Porta única: sem IA disponível, a frase pronta sai como está (único caso em que vale) e nada quebra
    const send = await import('../src/responder/send');
    db.saveMessage(telR, 'client', 'Te mando o laudo agora'); // cliente por último (com ele por último, o porteiro de 17/12 barra)
    const antes = enviados.length;
    const r = await send.sendMessage(telR, 'Recebi aqui, já retorno.', { rotulo: 'teste' });
    // Caso 46 9983-4399 (16/12): pergunta obrigatória que falta vira a mensagem, em vez de ir para a fila
    confere('próxima ★ no jeito de WhatsApp', vd.perguntaQueFalta(['Em qual safra, de que ano?', 'Em qual cidade fica a lavoura?'], []) === 'E em qual safra, de que ano?');
    confere('★ com observação entre parênteses sai sem ela', vd.perguntaQueFalta(['Chegou algum aviso do cartório? (se sim, é urgente: POP de Leilão)'], []) === 'E chegou algum aviso do cartório?');
    confere('sem ★, dado essencial: lavoura primeiro', vd.perguntaQueFalta([], ['a lavoura (o que plantou)', 'qual safra']) === 'E era lavoura de quê, soja ou milho?');
    confere('pergunta do roteiro não é pedido de documento', !vd.pulouEstrelas('E em qual safra, de que ano?', ['Em qual safra, de que ano?']));
    confere('nada faltando, nenhuma pergunta', vd.perguntaQueFalta([], []) === null);
    confere('leitura do caso indisponível: texto pronto mantido e enviado', (r.status === 'enviado' || r.status === 'na_fila') && enviados.length === antes + 1 && r.texto === 'Recebi aqui, já retorno.', r);
  }

  console.log('\n— memória do contato (regra absoluta de 16/12, caso Leandro 51 9847-5482) —');
  {
    const mc = await import('../src/memory/memoriaContato');
    const vd = await import('../src/vendas/vendas');
    const cx = await import('../src/responder/contexto');
    // Texto como o CRM monta a ficha do caso (montarTexto): campos em maiúsculas separados por linha em branco
    const memLeandro = 'RESUMO DO CASO\nLeandro Rosinski, produtor de soja. Proagro da safra 2024 negado pelo Banrisul: alegaram área mapeada que ele não conseguiu plantar. Tem todas as notas de insumos.\n\nDOCUMENTOS ENVIADOS\n• 10/12/2026 — mensagens do Proagro encaminhadas\n\nCOMBINADOS E ACORDOS\n• 10/12/2026 — Dr. Wesley pede os documentos ao gerente do Banrisul\n\nO QUE FALTA?\n☐ documentos do Proagro do banco — pedido em 10/12/2026';
    confere('resumo da memória isola o campo resumo', /Banrisul/.test(mc.resumoDaMemoria(memLeandro)) && !/gerente/.test(mc.resumoDaMemoria(memLeandro)));
    confere('Leandro: safra 2024 na memória, pergunta da safra NÃO sai', vd.tirarJaSabidas(['Em qual safra, de que ano?', 'O banco disse por que não ia pagar? O que ele disse?'], memLeandro).every(p => !/safra/i.test(p)));
    confere('Leandro: banco já sabido, pergunta do banco não sai', vd.tirarJaSabidas(['Em qual banco fez o financiamento?'], memLeandro).length === 0);
    confere('Leandro: lavoura já sabida', vd.tirarJaSabidas(['O que plantou?'], memLeandro).length === 0);
    confere('o que a memória não sabe continua sendo perguntado (cidade)', vd.tirarJaSabidas(['Em qual cidade fica a lavoura?'], memLeandro).length === 1);
    confere('data de documento não conta como ano do caso', vd.tirarJaSabidas(['Em qual safra, de que ano?'], 'RESUMO DO CASO\nProdutor com seguro negado.\n\nDOCUMENTOS ENVIADOS\n• 10/12/2026 — apólice').length === 1);
    confere('sem memória, nada muda', vd.tirarJaSabidas(['Em qual safra, de que ano?'], null).length === 1);
    confere('dados essenciais: memória conta como dito', vd.dadosEssenciaisQueFaltam('proagro', 'boa tarde', null, memLeandro).length === 0, vd.dadosEssenciaisQueFaltam('proagro', 'boa tarde', null, memLeandro));
    confere('dados essenciais: sem memória, falta tudo', vd.dadosEssenciaisQueFaltam('proagro', 'boa tarde', null, null).length === 3);
    confere('Leandro 16/12: "queria ver como mando" é pergunta dele', cx.clientePerguntou('Boa tarde, tudo bem? O Banrisul já me deu os papéis lá que foram pedidos, tá? Só que eu queria ver como eu mando'));
    confere('resposta curta não é pergunta', !cx.clientePerguntou('2024') && !cx.clientePerguntou('Soja'));
    confere('"Cópia de apólice de seguro?" é pergunta', cx.clientePerguntou('Cópia de apólice de seguro?'));
    // Quando esperar o CRM atualizar a memória
    confere('conversa curta sem memória: a leitura de 30 cobre, não espera', mc.decidir(null, 12, 12).acao === 'sem_memoria');
    confere('conversa longa sem memória: espera a memória antes de responder', mc.decidir(null, 80, 80).acao === 'esperar');
    const rc = { texto: memLeandro, em: 1, ultimaMsg: 1 };
    confere('memória em dia: usa', mc.decidir(rc, 80, 3).acao === 'usar');
    confere('memória um pouco atrasada: usa e atualiza depois', mc.decidir(rc, 80, 10).acao === 'atualizar_depois');
    confere('memória muito atrasada (fora da leitura de 30): espera', mc.decidir(rc, 80, 28).acao === 'esperar');
    confere('bloco da memória vai ao pedido da Iara', /JÁ É SABIDO/.test(mc.BLOCO_MEMORIA(memLeandro)) && mc.BLOCO_MEMORIA(null) === '');
    const enc = await import('../src/vendas/encaminhar');
    confere('Arnoldo 16/12: "Tudo bem, doutor?" é falar com o Dr. Wesley', enc.falandoComWesley('Boa tarde, boa tarde. Tudo bem, doutor? É, agora estamos no fim do ano, tá tudo meio parado.'));
    confere('quem falou por último foi o Dr. Wesley: conversa é com ele', enc.falandoComWesley('o raul meu amigo boa tarde', [{ role: 'iara', body: 'oi' }, { role: 'wesley', body: 'opa, beleza' }, { role: 'client', body: 'x' }]));
    confere('lead falando com a Iara não conta', !enc.falandoComWesley('Tive o Proagro negado na soja', [{ role: 'iara', body: 'Teve problema com o Proagro?' }]));
    confere('citar o doutor não é falar com ele', !enc.falandoComWesley('o doutor vai me ligar quando?', [{ role: 'iara', body: 'oi' }]));
    confere('Evandro 16/12: aposentadoria/empréstimo não é imprescindível', !enc.encaminharImprescindivel('Aposentadoria rural') && !enc.encaminharImprescindivel(null));
    confere('Proagro negado continua imprescindível', enc.encaminharImprescindivel('Proagro negado') && enc.encaminharImprescindivel('Seguro agrícola de lavoura'));
    // Cliente esperando o Dr. Wesley (16/12, 1 hora)
    const ew = await import('../src/cron/esperandoWesley');
    const dbm = await import('../src/memory/db');
    const agora = Math.floor(Date.now() / 1000);
    const ins = (ph: string, role: string, body: string, t: number) => dbm.getDb().prepare('INSERT INTO messages (phone, role, body, created_at) VALUES (?, ?, ?, ?)').run(ph, role, body, t);
    ins('5549911220700', 'wesley', 'opa, beleza', agora - 3 * 3600); ins('5549911220700', 'client', 'Tudo bem, doutor? Como mando os papéis?', agora - 70 * 60);
    ins('5549911220701', 'wesley', 'opa', agora - 3 * 3600); ins('5549911220701', 'client', 'e aí doutor?', agora - 20 * 60);
    ins('5549911220702', 'iara', 'Teve problema com o Proagro?', agora - 3 * 3600); ins('5549911220702', 'client', 'sim', agora - 70 * 60);
    ins('5549911220703', 'wesley', 'opa', agora - 3 * 3600); ins('5549911220703', 'client', 'oi doutor', agora - 80 * 60); ins('5549911220703', 'wesley', 'fala', agora - 60 * 60);
    const esp = ew.conversasEsperandoWesley(agora, 60).map(x => x.phone);
    confere('1 h sem resposta numa conversa do Dr. Wesley: entra', esp.includes('5549911220700'), esp);
    confere('20 min sem resposta: ainda não', !esp.includes('5549911220701'));
    confere('conversa da Iara sem resposta há 1 h (texto segurado, fila, falha): também entra', esp.includes('5549911220702'));
    ins('120363000000000001@g.us', 'client', 'bom dia grupo', agora - 90 * 60);
    confere('grupo: não entra', !ew.conversasEsperandoWesley(agora, 60).some(x => x.phone.endsWith('@g.us')));
    confere('Dr. Wesley escreveu 2 h antes, mas a Iara respondeu por último: ele ainda conduz', ew.wesleyConduz([{ role: 'wesley' }, { role: 'iara' }, { role: 'client' }], agora - 3 * 3600, agora - 70 * 60));
    confere('só a Iara na conversa: ela conduz', !ew.wesleyConduz([{ role: 'iara' }, { role: 'client' }], null, agora - 70 * 60));
    const nr = await import('../src/cron/naorespondidos');
    for (const t of ['ok', 'Blz', 'beleza', 'Fechou!', 'combinado', 'Beleza, obrigado doutor 👍', 'ok obrigada', 'tá bom', 'Valeu Dr', 'show', '👍🙏', 'muito obrigado pela atenção', 'fechado então', 'Amém, Deus abençoe'])
      confere(`"${t}" é encerramento: nada sai`, nr.soEncerramento(t));
    for (const t of ['sim', 'ok, mas e o meu Proagro?', 'beleza, mando amanhã os papéis', 'blz doutor, quanto custa?', 'não'])
      confere(`"${t}" não é encerramento`, !nr.soEncerramento(t));
    confere('sem ficha: usa os resumos diários', ew.blocoDoContato(null, null, '- 15/12: falou do Proagro').includes('RESUMOS DIÁRIOS'));
    confere('com ficha e memória: lê a ficha e a memória', (() => { const b = ew.blocoDoContato('Etapa: Agendado', 'RESUMO DO CASO: soja 2024', '- 15/12: x'); return b.includes('FICHA DO CRM') && b.includes('soja 2024') && !b.includes('RESUMOS DIÁRIOS'); })());
    confere('o Dr. Wesley já respondeu: não entra', !esp.includes('5549911220703'));
    confere('quem respondeu por último foi o Dr. Wesley', ew.conversaDoWesley([{ role: 'iara' }, { role: 'wesley' }, { role: 'client' }]) && !ew.conversaDoWesley([{ role: 'wesley' }, { role: 'iara' }, { role: 'client' }]));
  }

  console.log('\n— ausência/férias não vai a lead (pedido de 16/12) —');
  {
    const al = await import('../src/flow/ausenciaLead');
    const agora = Math.floor(Date.now() / 1000);
    const ficha = (codigo: string | null, etiquetas: string[] = []) => ({ tel: '', nome: '', etapa: codigo ? { codigo, nome: codigo, dias: 1, atrasado: false } : null,
      proximo: { passo: null, responsavel: null, prazo: null }, origem: null, produto: null, etiquetas, resultado: null, ligacoesENotas: [], sugestoesPendentes: [] }) as any;
    const antigo = '5544970001111';
    db.getDb().prepare('INSERT INTO messages (phone, role, body, created_at) VALUES (?, ?, ?, ?)').run(antigo, 'client', 'oi', agora - 60 * 86400);
    for (const [cod, nome] of [['01', 'Novo Lead'], ['03', 'Agendado'], ['04', 'Agendar/Ligar/Reunir'], ['05', 'Aguard. Docs'], ['06', 'Em análise'], ['07', 'Analisado - fechar'], ['09', 'Decidindo']]) {
      confere(`etapa ${cod} ${nome}: sem ausência`, !!al.motivoSemAusencia(antigo, ficha(cod)));
      confere(`só a etiqueta "${cod} ${nome}" (ficha sem etapa): sem ausência`, !!al.motivoSemAusencia(antigo, ficha(null, [`${cod} ${nome}`])));
    }
    confere('cliente 11 Fechado: recebe a ausência', al.motivoSemAusencia(antigo, ficha('11')) === null);
    confere('cliente de processo ativo: recebe a ausência', al.motivoSemAusencia(antigo, ficha(null, ['Clientes Processos ativos'])) === null);
    confere('contato antigo sem ficha: recebe a ausência', al.motivoSemAusencia(antigo, null) === null);
    confere('contato novo sem ficha (lead novo): sem ausência', al.motivoSemAusencia('5544970002222', null) === 'lead novo');
  }

  console.log('\n— ausência em três tipos (30/12) —');
  {
    const a = await import('../src/ausencia/ausencia');
    const al = await import('../src/flow/ausenciaLead');
    const em = (d: string) => Date.parse(d + ':00-03:00');
    const antes = { n: db.getSetting('ausencias'), v: db.getSetting('ausencia_msg') };
    db.setSetting('ausencias', null); db.setSetting('ausencia_msg', null);
    const quarta10 = em('2026-12-30T10:00'), quarta22 = em('2026-12-30T21:30'), domingo = em('2027-01-03T10:00');
    confere('sem mexer em nada: nenhum aviso no expediente', a.avisoEmVigor(quarta10) === null);
    confere('sem mexer em nada: fora do horário como antes, com o horário no texto', a.avisoEmVigor(quarta22)?.tipo === 'horario' && a.avisoEmVigor(domingo)!.texto.includes('segunda a sexta, das 8h às 21h'));
    db.setSetting('ausencia_msg', 'Estou de férias até dia 10.');
    confere('férias ligadas pelo botão antigo continuam valendo, com o mesmo texto', a.avisoEmVigor(quarta10)?.texto === 'Estou de férias até dia 10.');
    a.salvarAusencia('ferias', { ativa: true, motivo: 'em recesso', texto: 'Estamos {motivo}, volta {volta}.', de: '2027-01-02', volta: '2027-01-11' });
    confere('férias: antes do início só programada', a.situacao('ferias', undefined, quarta10) === 'programada' && a.avisoEmVigor(quarta10) === null);
    confere('férias: motivo e data de volta no texto', a.avisoEmVigor(domingo)?.texto === 'Estamos em recesso, volta na segunda-feira, dia 11/01.');
    confere('férias: terminam sozinhas na data da volta', a.situacao('ferias', undefined, em('2027-01-11T00:01')) === 'terminou' && a.avisoEmVigor(em('2027-01-11T10:00')) === null);
    a.salvarAusencia('temporaria', { ativa: true, motivo: 'em audiência', texto: 'Está {motivo}, volta {volta}.', ate: '2027-01-04T15:30' });
    confere('temporária vem antes das férias', a.avisoEmVigor(em('2027-01-04T10:00'))?.texto === 'Está em audiência, volta hoje às 15h30.');
    confere('temporária termina na hora e as férias voltam a valer', a.avisoEmVigor(em('2027-01-04T15:30'))?.tipo === 'ferias');
    confere('salvar um tipo não mexe na chave do outro', a.configAusencias().ferias.ativa);
    a.salvarAusencia('temporaria', { ate: '' });
    confere('sem hora de volta: "assim que possível" e alerta na tela', a.avisoEmVigor(quarta10)!.texto.endsWith('volta assim que possível.') && a.alertasAusencia(a.configAusencias(), { secretaria: true, pausado: false }).length === 1);
    a.salvarAusencia('temporaria', { ativa: false }); a.salvarAusencia('ferias', { ativa: false });
    a.salvarAusencia('horario', { inicio: '09:00', fim: '12:30', dias: [1, 3, 5] });
    confere('horário mudado na tela vale na conta e no texto', a.avisoEmVigor(em('2026-12-30T13:00'))!.texto.includes('segunda, quarta e sexta, das 9h às 12h30') && a.avisoEmVigor(quarta10) === null);
    a.salvarAusencia('horario', { ativa: false });
    confere('fora do horário desligado: nenhum aviso', a.avisoEmVigor(domingo) === null);
    confere('volta no aviso não vira compromisso na Agenda, nem com cabeçalho', a.ehAvisoDeAusencia('*Iara - Secretária*\nEstá em audiência, volta hoje às 15h30.') && !a.ehAvisoDeAusencia('Reunião amanhã às 15h30'));
    confere('contato novo que não é lead recebe a ausência; lead novo não', (() => { db.setSetting('contato_geral:5544970003333', '1'); return al.motivoSemAusencia('5544970003333', null) === null && al.motivoSemAusencia('5544970004444', null) === 'lead novo'; })());
    a.salvarAusencia('temporaria', { ativa: true });
    await a.avisarContato('5544970005555', { texto: 'x' }, null, em('2026-12-30T23:00'));
    confere('de madrugada o aviso fica guardado, não sai', db.getAusenciasPendentes().some((p: any) => (p.phone ?? p) === '5544970005555'));
    a.limparPendencia('5544970005555');
    const u = await import('../src/aviso/urgencia');
    for (const t of ['É urgente doutor', 'chegou um mandado de busca aqui', 'meu filho foi preso', 'socorro']) confere(`"${t}" avisa o Dr. Wesley`, u.ehUrgente(t));
    for (const t of ['não é urgente', 'sem urgência', 'Urgente não é, mas eu gostaria que ele estivesse ciente', 'a tutela de urgência foi negada?', 'minha empresa fechou', 'fui mandado embora']) confere(`"${t}" não é urgência`, !u.ehUrgente(t));
    confere('aviso de urgência leva nome, telefone e a mensagem', (t => t.includes('João (5544970005555)') && t.includes('É urgente') && t.includes('wa.me/5544970005555'))(u.textoDoAviso('5544970005555', 'João', 'É urgente')));
    confere('mensagem dele mesmo não gera aviso', !(await u.avisarUrgencia('5544999110862', 'W', 'urgente', null)));
    // Caso real de 30/12 (45 99998-4068)
    const real = 'Aqui é a *Iara*, *secretária* do Dr. Wesley. Pelo que o senhor ou a senhora contou, o contato foi um clique por engano mesmo, sem problema nenhum. Sobre aposentadoria, o escritório atende sim, inclusive de trabalhador rural. Se quiser, me conta a situação por aqui e eu passo ao Dr. Wesley, que está de recesso e férias coletivas e retorna em 18 de janeiro.';
    a.salvarAusencia('ferias', { ativa: true, de: '', volta: '' });
    const paraLead = await a.textoParaContato('5544970006666', real);
    confere('lead: o recesso sai do texto e o resto fica', paraLead.endsWith('me conta a situação por aqui e eu passo ao Dr. Wesley.') && !a.falaDeAusencia(paraLead));
    confere('lead: texto que só fala de ausência não sai', (await a.textoParaContato('5544970006666', 'O Dr. Wesley está em recesso e retorna no dia 18/01.')) === '');
    confere('lead: texto sem ausência não muda', (await a.textoParaContato('5544970006666', 'O senhor plantou soja? O laudo volta em quantos dias?')) === 'O senhor plantou soja? O laudo volta em quantos dias?');
    db.getDb().prepare('INSERT INTO messages (phone, role, body, created_at) VALUES (?, ?, ?, ?)').run('5544970007777', 'client', 'oi', Math.floor(Date.now() / 1000) - 60 * 86400);
    confere('cliente antigo: continua sabendo do recesso', (await a.textoParaContato('5544970007777', real)) === real);
    a.salvarAusencia('temporaria', { ativa: false }); a.salvarAusencia('ferias', { ativa: false });
    confere('sem ausência ligada: nada é tirado', (await a.textoParaContato('5544970006666', real)) === real);
    db.setSetting('ausencias', antes.n); db.setSetting('ausencia_msg', antes.v);
  }

  console.log('\n— auditoria de 17/12: resposta de 1 h, envio em massa, áudio, recesso —');
  {
    const ew = await import('../src/cron/esperandoWesley');
    const dbm = await import('../src/memory/db');
    const agora = Math.floor(Date.now() / 1000);
    const ins = (ph: string, role: string, body: string, t: number) => Number(dbm.getDb().prepare('INSERT INTO messages (phone, role, body, created_at) VALUES (?, ?, ?, ?)').run(ph, role, body, t).lastInsertRowid);
    ins('5553998915470', 'wesley', 'vou ver', agora - 30 * 3600); ins('5553998915470', 'client', 'obrigado, aguardo', agora - 22 * 3600);
    ins('5544998923230', 'client', 'Doutor, e o processo?', agora - 13 * 3600);
    ins('5521977075900', 'client', 'Doutor, e o processo?', agora - 5 * 3600);
    const esp = ew.conversasEsperandoWesley(agora, 60).map(x => x.phone);
    confere('mensagem de 22 h atrás (53 9989-1547, 16/12): não entra', !esp.includes('5553998915470'));
    confere('mensagem de 13 h atrás: não entra', !esp.includes('5544998923230'));
    confere('mensagem de 5 h atrás: entra', esp.includes('5521977075900'));
    { // 17/12 08h05 (Brasília): entra a mensagem de 16/12 19h10; não a de 16/12 18h50
      const as8 = Math.floor(Date.parse('2026-12-17T08:05:00-03:00') / 1000);
      confere('às 8h entra a mensagem das 19h10 da véspera', ew.inicioDoAlcance(as8) <= Math.floor(Date.parse('2026-12-16T19:10:00-03:00') / 1000));
      confere('às 8h não entra a das 18h50 da véspera', ew.inicioDoAlcance(as8) > Math.floor(Date.parse('2026-12-16T18:50:00-03:00') / 1000));
      const as15 = Math.floor(Date.parse('2026-12-17T15:00:00-03:00') / 1000);
      confere('às 15h valem as últimas 12 h', ew.inicioDoAlcance(as15) === as15 - 12 * 3600);
    }
    // Envio em massa: o mesmo áudio a 3 contatos em 3 h
    const chave = 'audio:abc123';
    const tels = ['5544900000001', '5544900000002', '5544900000003'];
    const ids: number[] = [];
    for (const t of tels) {
      const massa = dbm.seraEnvioEmMassa(chave, t);
      const id = dbm.saveMessage(t, 'wesley', (massa ? dbm.MARCA_MASSA : '') + '[Áudio do Dr. Wesley] Boa tarde, recesso do escritório de 20/12 a 06/01');
      dbm.registrarEnvioWesley(chave, t, id); ids.push(id);
    }
    const corpos = ids.map(id => (dbm.getDb().prepare('SELECT body FROM messages WHERE id = ?').get(id) as any).body as string);
    confere('envio em massa: as 3 cópias ficam marcadas', corpos.every(b => dbm.ehEnvioEmMassa(b)), corpos);
    confere('envio em massa: não é "Wesley atendendo"', !dbm.houveRespostaDeWesley(90, tels[0]) && !dbm.wesleyFoiOUltimoAResponder(tels[1]));
    confere('o mesmo áudio a 2 contatos ainda não é envio em massa', !dbm.seraEnvioEmMassa('audio:outro', '5544900000009'));
    confere('áudio dele de verdade a um contato: continua "Wesley atendendo"', (() => { dbm.saveMessage('5544900000010', 'wesley', '[Áudio do Dr. Wesley] seu caso eu olho amanhã'); return dbm.houveRespostaDeWesley(90, '5544900000010'); })());
    confere('texto curto ("Bom dia") não é envio em massa', dbm.chaveDoTexto('Bom dia, tudo bem?') === null && !!dbm.chaveDoTexto('x'.repeat(70)));
    confere('envio em massa não faz a conversa ser do Dr. Wesley', !ew.conversaDoWesley([{ role: 'iara', body: 'oi' }, { role: 'wesley', body: dbm.MARCA_MASSA + 'recesso' }, { role: 'client', body: 'e meu caso?' }]));
    const an = await import('../src/followup/anuncio');
    confere('envio em massa não desarma o follow-up do anúncio', an.motivoParaParar([{ role: 'wesley', body: dbm.MARCA_MASSA + 'recesso', created_at: agora }], (agora - 60) * 1000) === null);
    confere('mensagem dele de verdade desarma', an.motivoParaParar([{ role: 'wesley', body: 'oi, tudo bem?', created_at: agora }], (agora - 60) * 1000)?.status === 'wesley');
    // Áudio sem transcrição
    confere('áudio que não abriu: não responde às cegas', ew.soAudioSemTexto([{ role: 'iara', body: 'oi' }, { role: 'client', body: '[Áudio recebido — não foi possível transcrever]' }]));
    confere('áudio que não abriu + texto: responde ao texto', !ew.soAudioSemTexto([{ role: 'client', body: '[Áudio recebido — não foi possível transcrever]' }, { role: 'client', body: 'e o Proagro?' }]));
    // Recesso
    confere('recesso entra no texto de quem não é lead', ew.blocoRecesso('Recesso de 20/12 a 06/01', false).includes('20/12'));
    confere('recesso não entra para lead (PR 35)', !ew.blocoRecesso('Recesso de 20/12 a 06/01', true).includes('20/12'));
    // Lead novo fica de fora; contato novo que não é lead entra
    ins('5544911112222', 'client', 'Vi o anúncio', agora - 2 * 3600);
    confere('lead novo: a rotina de 1 h não responde', ew.leadNovo(true, '5544911112222'));
    confere('contato novo que não é lead: pode receber', !ew.leadNovo(false, '5544911112222'));
    // Iara já respondendo: janela aberta
    const orq = await import('../src/flow/orchestrator');
    dbm.acumularNaJanela('5521977075900', 'Doutor, e o processo?', 'X', 60, 0);
    confere('janela aberta da Secretária: a rotina de 1 h não entra por cima', orq.iaraRespondendo('5521977075900'));
    dbm.removerJanela('5521977075900');
    confere('sem janela nem redação: pode responder', !orq.iaraRespondendo('5521977075900'));
  }

  console.log('1ª mensagem que não abriu: possível lead recebe a abertura (22/12)');
  {
    const orq = await import('../src/flow/orchestrator');
    const pl = await import('../src/vendas/possivelLead');
    const { ABERTURA_LEAD } = await import('../src/recepcao');
    const posAntes = db.getSetting('funcao_vendas'), secAntes = db.getSetting('funcao_secretaria');
    const agora = Math.floor(Date.now() / 1000);
    const chegou = async (tel: string) => { const n = enviados.length; await orq.atenderIlegivel(tel, agora - 5, 'Nenê', null); return enviados.slice(n).map(e => e.message); };
    db.setSetting('funcao_vendas', 'ligada');
    for (const sec of ['ligada', 'desligada']) {
      db.setSetting('funcao_secretaria', sec);
      const tel = sec === 'ligada' ? '5514990000001' : '5514990000002';
      const saiu = await chegou(tel);
      confere(`Demais contatos ${sec}: sai só a abertura de lead, sem cabeçalho`, saiu.length === 1 && saiu[0] === ABERTURA_LEAD, saiu);
      confere('fica marcado para ser atendido no ritmo de lead', pl.ehPossivelLead(tel));
    }
    db.getDb().prepare('INSERT INTO messages (phone, role, body, created_at) VALUES (?, ?, ?, ?)').run('5514990000003', 'wesley', 'Te mando amanhã', agora - 86400);
    db.setSetting('funcao_secretaria', 'desligada');
    confere('quem já falou com o escritório não recebe a abertura', (await chegou('5514990000003')).length === 0 && !pl.ehPossivelLead('5514990000003'));
    db.setSetting('funcao_vendas', 'treino');
    const n4 = (await chegou('5514990000004')).length;
    confere('Vendas em Treino: vira rascunho, nada sai', n4 === 0 && !!db.getDb().prepare("SELECT 1 FROM pending_approvals WHERE phone = '5514990000004'").get());
    confere('"Sim" e áudio confuso seguem como lead', (await pl.motivoNaoEhLead('5514990000001', 'Sim')) === null && (await pl.motivoNaoEhLead('5514990000001', 'Não há de yardo, não há de yardo.')) === null);
    confere('fala de processo que já existe → Dr. Wesley', /processo/.test(String(await pl.motivoNaoEhLead('5514990000001', 'oi, como está o meu processo?'))));
    db.setSetting('funcao_vendas', posAntes); db.setSetting('funcao_secretaria', secAntes);
  }

  console.log('Porteiro: a Iara não fala depois do Dr. Wesley (17/12)');
  {
    const dbm = await import('../src/memory/db');
    const pt = await import('../src/responder/porteiro');
    const sd = await import('../src/responder/send');
    const agora = Math.floor(Date.now() / 1000);
    const ins = (ph: string, role: string, body: string, t: number) => Number(dbm.getDb().prepare('INSERT INTO messages (phone, role, body, created_at) VALUES (?, ?, ?, ?)').run(ph, role, body, t).lastInsertRowid);
    const tel = '5544999286285';
    ins(tel, 'client', 'E aí, vai sair o acordo?', agora - 7 * 3600);
    ins(tel, 'wesley', 'Vai sim, amanhã te confirmo', agora - 3 * 3600);
    const antes = enviados.length;
    const r1 = await sd.sendMessage(tel, 'O Dr. Wesley está em atendimento e já viu', { rotulo: 'resposta após espera pelo Dr. Wesley' });
    confere('última mensagem é dele: resposta automática não sai', r1.status === 'apos_wesley' && enviados.length === antes, r1);
    confere('recesso / texto da Secretária também não sai', pt.barrarAposWesley(tel, { rotulo: 'mensagem' }) !== null);
    confere('rascunho que ele aprovou sai', pt.barrarAposWesley(tel, { rotulo: 'rascunho aprovado' }) === null);
    confere('ordem dele e mensagem do painel saem', pt.barrarAposWesley(tel, { rotulo: 'ordem do Dr. Wesley' }) === null && pt.barrarAposWesley(tel, { rotulo: 'mensagem do escritório' }) === null);
    confere('aviso de prazo e de audiência saem', pt.barrarAposWesley(tel, { rotulo: 'aviso de prazo' }) === null && pt.barrarAposWesley(tel, { rotulo: '2º aviso de audiência' }) === null);
    confere('follow-up de lead sai se ele falou há mais de 2 h', pt.barrarAposWesley(tel, { rotulo: 'envio proativo: followup' }) === null);
    const tel2 = '5544933330000';
    ins(tel2, 'wesley', 'Te ligo já já', agora - 20 * 60);
    confere('follow-up não entra em conversa ao vivo (ele falou há 20 min)', pt.barrarAposWesley(tel2, { rotulo: 'envio proativo: followup' }) !== null);
    confere('envio em massa dele não conta como "ele falou por último"', (() => { const t = '5544933331111'; ins(t, 'wesley', dbm.MARCA_MASSA + 'Recesso de fim de ano', agora - 60); return pt.barrarAposWesley(t, { rotulo: 'mensagem' }) === null; })());
    ins(tel, 'client', 'Beleza, mas e o valor?', agora - 60);
    confere('cliente escreveu depois dele: pode responder', pt.barrarAposWesley(tel, { rotulo: 'resposta após espera pelo Dr. Wesley' }) === null);

    // Fila de reenvio (casos Cleofas e Edson de 17/12)
    const tf = '5544991062526';
    ins(tf, 'client', 'da uma atenção ai', agora - 5 * 3600);
    const idF = dbm.enfileirarEnvio(tf, '*_Iara - Secretária_*\n\nBom dia! Aqui é a Iara, secretária do Dr. Wesley. Vi o que você mandou.', 'resposta após 1 h sem resposta', 'HTTP 501', -10);
    dbm.getDb().prepare('UPDATE envios_fila SET created_at = ?, inicio_tentativas = ? WHERE id = ?').run(agora - 4 * 3600, agora - 4 * 3600, idF);
    const idMsg = ins(tf, 'iara', 'Bom dia! Aqui é a Iara, secretária do Dr. Wesley. Vi o que você mandou.', agora - 4 * 3600);
    ins(tf, 'wesley', 'Edson, já olhei, te ligo', agora - 60);
    const envio = dbm.getDb().prepare('SELECT * FROM envios_fila WHERE id = ?').get(idF) as any;
    const motivo = await sd.descarteDaFila(envio);
    confere('fila: ele respondeu depois → mensagem velha é descartada', !!motivo && /Dr\. Wesley respondeu/.test(motivo), motivo);
    const antesF = enviados.length;
    await sd.processarFilaEnvios();
    confere('fila: nada sai e a conversa deixa de constar como "Iara respondeu"', enviados.length === antesF && !dbm.getDb().prepare('SELECT 1 FROM messages WHERE id = ?').get(idMsg));
    const idW = dbm.enfileirarEnvio(tf, 'Pode vir amanhã às 9h', 'mensagem do escritório', 'HTTP 501', -10);
    await sd.processarFilaEnvios();
    confere('fila: mensagem do painel dele sai sempre', (dbm.getDb().prepare('SELECT status, ultimo_erro FROM envios_fila WHERE id = ?').get(idW) as any).ultimo_erro === null);
    const tq = '5544988880000';
    ins(tq, 'client', 'Bom dia, e o meu processo?', agora - 200);
    const idQ = dbm.enfileirarEnvio(tq, '*_Iara - Secretária_*\n\nVou ver com o Dr. Wesley e te retorno.', 'mensagem', 'HTTP 501', -10);
    ins(tq, 'iara', 'Vou ver com o Dr. Wesley e te retorno.', agora - 100);
    confere('fila: a própria mensagem gravada no histórico não conta como "outra fala"', await sd.descarteDaFila(dbm.getDb().prepare('SELECT * FROM envios_fila WHERE id = ?').get(idQ) as any) === null);
    confere('WhatsApp voltou: a fila é adiantada', (() => { dbm.getDb().prepare('UPDATE envios_fila SET proxima_tentativa = ? WHERE id = ?').run(agora + 14400, idQ); return dbm.adiantarFilaDeEnvios() >= 1; })());

    // Rotina de 1 h em conversa dele
    const ew = await import('../src/cron/esperandoWesley');
    confere('mensagens que esperam: só as do cliente depois da última fala', JSON.stringify(ew.mensagensQueEsperam([{ role: 'client', body: 'a' }, { role: 'wesley', body: 'b' }, { role: 'client', body: 'Toppp' }, { role: 'client', body: 'Eu apertei a gerente lá' }])) === JSON.stringify(['Toppp', 'Eu apertei a gerente lá']));
    confere('sem IA (falha), na dúvida não manda em conversa dele', (await ew.clienteAguardaWesley([{ role: 'wesley', body: 'oi' }, { role: 'client', body: 'Poso te ligar' }])) === false);
    confere('dia de São Paulo no formato AAAA-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(ew.diaSP()));
  }

  console.log('Saudação de lead em áudio (30/12)');
  {
    const s = await import('../src/saudacao/lead'); const rec = await import('../src/recepcao'); const sd = await import('../src/responder/send');
    const dbm = await import('../src/memory/db'); const { execFileSync } = require('child_process');
    const wav = path.join(dir, 'voz.wav');
    execFileSync(require('ffmpeg-static'), ['-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=4', wav], { stdio: 'ignore' });
    confere('sem configurar, segue o texto de 22/12', s.saudacaoAtual() === s.TEXTO_PADRAO);
    s.salvarSaudacao({ formato: 'audio' });
    confere('formato áudio sem áudio salvo → vai o texto e a tela avisa', s.saudacaoAtual() === s.TEXTO_PADRAO && s.alertasSaudacao().length === 1);
    confere('arquivo que não é áudio é recusado e nada muda', !!(await s.guardarAudio(Buffer.from('nada'))).erro && !s.caminhoDoAudio());
    confere('grava e converte', (await s.guardarAudio(fs.readFileSync(wav))).ok === true && Math.abs(s.configSaudacao().audio!.segundos - 4) <= 1, s.configSaudacao().audio);
    s.salvarSaudacao({ transcricao: 'Opa, aqui é do escritório do Dr. Wesley. O que aconteceu na lavoura?' });
    const corpo = rec.recepcaoLead('N');
    confere('a abertura passa a ser o áudio e é reconhecida como abertura', corpo.startsWith(s.MARCA_AUDIO) && rec.ehAberturaDeLead(corpo));
    const falaV = (await import('../src/vendas/vendas')).falaDaAbertura();
    confere('a Iara sabe o que o áudio perguntou', /O que aconteceu na lavoura/.test(falaV));
    const ta = '5544977770001'; let antes = enviados.length, antesA = audios.length;
    db.setSetting('lead_sem_cabecalho:' + ta, '1');
    const r = await sd.sendMessage(ta, corpo, { contexto: 'literal', rotulo: 'abertura de lead' });
    confere('sai um áudio e nenhum texto', r.status === 'enviado' && r.texto === corpo && audios.length === antesA + 1 && enviados.length === antes && String(audios[antesA].base64).startsWith('data:audio/mpeg;base64,'), r);
    confere('eco com outra duração é áudio do Dr. Wesley', sd.consumirEcoDeAudio(ta, 40) === null);
    confere('eco do áudio é reconhecido, uma vez só', !!sd.consumirEcoDeAudio(ta, 4) && sd.consumirEcoDeAudio(ta, 4) === null);
    falhaAudio = 400;
    const r2 = await sd.sendMessage('5544977770002', corpo, { contexto: 'literal', rotulo: 'abertura de lead' });
    confere('áudio recusado → vai o texto, e é o texto que fica na conversa', r2.status === 'enviado' && r2.texto === s.TEXTO_PADRAO && enviados.length === antes + 1, r2);
    falhaAudio = 501;
    const tf2 = '5544977770003';
    const r3 = await sd.sendMessage(tf2, corpo, { contexto: 'literal', rotulo: 'abertura de lead' });
    dbm.saveMessage(tf2, 'iara', corpo);
    confere('WhatsApp fora do ar → fila', r3.status === 'na_fila', r3);
    falhaAudio = 0; antesA = audios.length; antes = enviados.length;
    dbm.getDb().prepare('UPDATE envios_fila SET proxima_tentativa = 0 WHERE phone = ?').run(tf2);
    await sd.processarFilaEnvios();
    confere('ao voltar, a fila manda o áudio (não o texto da marca)', audios.length === antesA + 1 && !enviados.slice(antes).some(e => String(JSON.stringify(e)).includes('Áudio de saudação')));
    s.salvarSaudacao({ formato: 'texto', texto: 'Oi, aqui é do escritório. Me conta o que houve na sua lavoura?' });
    confere('texto novo do painel vai para o lead e é reconhecido', rec.recepcaoLead('N') === 'Oi, aqui é do escritório. Me conta o que houve na sua lavoura?' && rec.ehAberturaDeLead(rec.recepcaoLead('N')));
    s.salvarSaudacao({ texto: '' });
    confere('texto vazio volta ao original e o anterior continua reconhecido', s.saudacaoAtual() === s.TEXTO_PADRAO && rec.ehAberturaDeLead('Oi, aqui é do escritório. Me conta o que houve na sua lavoura?'));
    s.removerAudio();
  }

  console.log('Lead qualificado mesmo quando o Dr. Wesley atende, e contexto do que ele mandou (31/12)');
  {
    const q = await import('../src/vendas/qualificar'); const dbm = await import('../src/memory/db');
    const agora = Math.floor(Date.now() / 1000);
    const ins = (p: string, r: string, b: string, t: number) => dbm.getDb().prepare('INSERT INTO messages (phone, role, body, created_at) VALUES (?, ?, ?, ?)').run(p, r, b, t);
    const t1 = '5544966661001';
    ins(t1, 'wesley', '[Áudio do Dr. Wesley] Opa, me conta o que aconteceu', agora - 4000);
    ins(t1, 'client', 'tenho um pronaf que foi negado o seguro', agora - 3600);
    const esta = () => q.aQualificar().some(x => x.phone === t1);
    confere('lead que respondeu ao Dr. Wesley entra na leitura', esta());
    process.env.CRM_URL = 'http://127.0.0.1:1'; process.env.CRM_API_KEY = 'x';
    await q.rodarQualificacao();
    confere('CRM fora do ar: não dá por lido, tenta de novo', esta());
    delete process.env.CRM_URL; delete process.env.CRM_API_KEY;
    q.marcarQualificado(t1, agora - 3600);
    confere('lido: não lê de novo', !esta());
    ins(t1, 'client', 'era 120 mil de soja', agora - 600);
    confere('mensagem nova: lê de novo', esta());
    ins(t1, 'client', 'mais uma coisa', agora - 10);
    confere('ainda escrevendo: espera', !esta());
    confere('Pronaf negado sem dizer que é produtor tem potencial', q.interpretar({ agricultor: 'nao_sabe', problema: 'seguro do Pronaf negado', engano: false })?.potencial === true);
    confere('engano e quem não é do campo não têm potencial', !q.interpretar({ agricultor: 'nao_sabe', problema: 'x', engano: true })?.potencial && !q.interpretar({ agricultor: 'nao', problema: 'dívida' })?.potencial);
    confere('resposta da IA fora do formato não grava nada', q.interpretar({ x: 1 }) === null && q.interpretar(null) === null);
    const enc = await import('../src/vendas/encaminhar'), rec = await import('../src/recepcao');
    const saud = [{ role: 'iara', body: rec.recepcaoLead('N') }];
    confere('43 9626-6086: "Bom dia, doutor" logo após a saudação é resposta de lead, a Iara segue', !enc.falandoComWesley(' Bom dia, doutor. Ô, doutor, viu, no caso eu peguei o seguro, mas deu só 13 mil reais', saud));
    confere('depois que o Dr. Wesley fala na conversa, "doutor" é com ele', enc.falandoComWesley('Bom dia, doutor', [...saud, { role: 'wesley', body: 'Me explica melhor' }, { role: 'iara', body: 'ok' }]));
    const ew = await import('../src/cron/esperandoWesley');
    confere('com lead a rotina de 1 h continua a conversa, sem "está em atendimento" como resposta', /leia o que o Dr\. Wesley disse/.test(ew.SITUACAO_LEAD_DO_WESLEY) && /Não diga que o Dr\. Wesley está em atendimento/.test(ew.SITUACAO_LEAD_DO_WESLEY));
  }

  console.log(`\n${ok} ok, ${falhas} falha(s)`);
  mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(falhas ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
