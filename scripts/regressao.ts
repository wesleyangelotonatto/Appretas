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
let falharWaspeed = false;
const mock = http.createServer((req, res) => {
  let b = ''; req.on('data', c => (b += c)); req.on('end', () => {
    if (falharWaspeed) { res.writeHead(500); return res.end('{}'); }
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
  confere('principal: follow-up de lead não sai', !!(await ln.bloqueioDeLinha('5544933334444', 'followup')));
  confere('principal: mensagem agendada pelo Dr. Wesley sai', (await ln.bloqueioDeLinha('5544933334444', 'retorno_agendado')) === null);
  confere('principal: relacionamento de cliente ativo sai', (await ln.bloqueioDeLinha('5544933334444', 'relacionamento', 'cliente_ativo')) === null);
  confere('principal: relacionamento de descartado não sai', !!(await ln.bloqueioDeLinha('5544933334444', 'relacionamento', 'descartado')));
  const rl = await enviarProativo('5544933334444', 'Oi, e os documentos?', { prioridade: 'lead_ativo', tipo: 'followup' });
  confere('enviarProativo respeita a regra da linha', rl.status === 'linha', rl);
  for (const p of ['5544933334444', '5544955556666', '5544977700000', '5544977710000', '5544977720000']) ln.marcarLinha(p, 'iara');
  confere('contato que escreveu no número da Iara fica na linha dela', ln.linhaDe('5544933334444@c.us') === 'iara');
  confere('iara: follow-up de lead sai', (await ln.bloqueioDeLinha('5544933334444', 'followup')) === null);
  confere('iara: cliente com processo ativo não recebe', !!(await ln.bloqueioDeLinha('5544933334444', 'relacionamento', 'cliente_ativo')));
  db.setSetting('regras_linha', '0');
  confere('regras desligadas: tudo volta a sair pela principal', (await ln.bloqueioDeLinha('5544900001111', 'followup')) === null);
  db.setSetting('regras_linha', '1');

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

  console.log(`\n${ok} ok, ${falhas} falha(s)`);
  mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(falhas ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
