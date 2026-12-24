// Follow-up unificado (6/12): um só motor para o que antes eram o follow-up de leads (cadência),
// a cobrança de documentos, o relacionamento e o pós-fechamento.
// Cada TIPO (cartão da tela Follow-up) diz: quem recebe (etiqueta + grupo), as mensagens
// (orientação para a Iara + depois de quanto tempo sem resposta) e o que fazer ao terminar.
// O texto de cada mensagem é escrito pela Iara para aquela pessoa, a partir da orientação.
import { getDb, getSetting, setSetting, savePendingApproval, saveMessage, temRespostaNaFila } from '../memory/db';
import { criarMensagem } from '../ia';
import { fichaDoCRM, registrarNaFicha, sugerirEtapa } from '../integrations/crm';
import { enviarProativo, descadastrado, consumoHoje } from '../vendas/disparo';
import { modoCalibragem, sistemaPausado } from '../responder/send';
import { bloqueioDeLinha, linhaIaraAtiva } from '../config/linhas';
import { comAberturaDoWesley, nomeParaChamar } from './abertura';

export const PERIODOS: Array<[number, string]> = [[2, '2 dias'], [7, '7 dias'], [15, '15 dias'], [30, '1 mês'], [90, '3 meses'], [120, '4 meses'], [180, '6 meses'], [365, '1 ano']];
const DIAS_VALIDOS = PERIODOS.map(p => p[0]);
export const GRUPOS_PUBLICO: Record<string, string> = {
  todos: 'Todos os contatos com a etiqueta',
  verificados: 'Só leads já verificados pela Iara',
  fechou30: 'Só quem fechou nos últimos 30 dias',
};
export interface MensagemFu { apos: number; orientacao: string; link?: '' | 'grupo' | 'avaliacao' }
export interface TipoFu {
  id: string; nome: string; ativo: boolean;
  etiqueta: string;            // "et:05" (etapa do funil) ou o nome de uma etiqueta do WhatsApp
  etiquetasExtras: string[];   // precisa ter TODAS estas também
  grupo: keyof typeof GRUPOS_PUBLICO | string;
  mensagens: MensagemFu[];
  repetir: boolean;            // terminou a sequência → recomeça a contar a partir do último envio
  aoFim: string;               // "" (nada) ou "et:13" (mover para a etapa)
  aprovar: boolean;            // cada mensagem vai para a fila de aprovação antes de sair
  linha?: 'principal' | 'iara'; // por qual número sai (escolha do Dr. Wesley em cada cartão)
}
interface Contato { tel: string; nome: string | null; etapa: string | null; etapaDesde: number | null; criadoEm: number | null; etiquetas: string[]; clienteAtivo: boolean; triagemPendente: boolean; descadastro: boolean; produto: string | null; proximoPrazo: string | null; fechouRecente: boolean; naoIncomodar: boolean }

const proximo = (d: number) => DIAS_VALIDOS.reduce((a, b) => Math.abs(b - d) < Math.abs(a - d) ? b : a, DIAS_VALIDOS[0]);
const lerJson = (k: string, pad: any) => { try { return JSON.parse(getSetting(k) || '') ?? pad; } catch { return pad; } };

// ── Tipos: na 1ª leitura são criados a partir do que estava configurado nas telas antigas ──
function tiposIniciais(): TipoFu[] {
  const fu = lerJson('followup_config', {}), re = lerJson('relac_config', {});
  const etOn = (e: string) => fu.etapas ? !!fu.etapas[e] : (e === '01' || e === '09');
  const reOn = (g: string) => re.grupos ? !!re.grupos[g] : true;
  const lead = (id: string, nome: string, et: string, msgs: Array<[number, string]>, aoFim: string, ativo: boolean): TipoFu =>
    ({ id, nome, ativo, etiqueta: 'et:' + et, etiquetasExtras: [], grupo: 'verificados', mensagens: msgs.map(m => ({ apos: m[0], orientacao: m[1], link: '' as const })), repetir: false, aoFim, aprovar: true });
  const rel = (id: string, nome: string, etiqueta: string, grupo: string, msgs: Array<[number, string, ('' | 'grupo' | 'avaliacao')?]>, repetir: boolean, ativo: boolean): TipoFu =>
    ({ id, nome, ativo, etiqueta, etiquetasExtras: [], grupo, mensagens: msgs.map(m => ({ apos: m[0], orientacao: m[1], link: (m[2] || '') as any })), repetir, aoFim: '', aprovar: re.aprovarAntes !== false });
  return [
    lead('lead01', 'Novo lead que parou de responder', '01', [
      [2, 'Retomar com leveza o ponto em que a conversa parou e perguntar se ficou alguma dúvida. Dizer que pode responder por áudio, se for mais fácil.'],
      [7, 'Lembrar do caso dele e explicar, sem assustar, que quanto antes o escritório olha os papéis, menor o risco de perder prazo. Pedir uma foto do documento principal.'],
      [15, 'Última tentativa: dizer que não quer incomodar, que o caso dele fica anotado e que basta mandar um "oi" quando quiser retomar.']], 'et:13', etOn('01')),
    lead('lead04', 'Lead para agendar, ligar ou reunir', '04', [
      [2, 'Perguntar qual o melhor dia e horário para o Dr. Wesley ligar, uns 15 minutos.'],
      [7, 'Reforçar que a conversa com o Dr. Wesley é sem compromisso e perguntar de novo um horário.']], '', etOn('04')),
    lead('lead05', 'Aguardando documentos', '05', [
      [2, 'Cobrar com jeito os documentos que ainda faltam (use a lista da ficha; cite no máximo três). Perguntar até quando ele consegue mandar. Lembrar que pode ser foto.'],
      [7, 'Voltar a pedir os documentos que faltam e oferecer ajuda para conseguir algum deles (por exemplo, explicar onde pedir).'],
      [15, 'Dizer que o caso está parado só por falta dos documentos e perguntar se ele ainda quer seguir.']], 'et:13', etOn('05') || !!fu.cobrancaDocs),
    lead('lead08', 'Proposta enviada', '08', [
      [2, 'Perguntar se ele conseguiu ver a proposta e se ficou alguma dúvida sobre valores ou forma de pagamento.'],
      [7, 'Perguntar o que falta para ele decidir e oferecer uma ligação rápida com o Dr. Wesley.'],
      [15, 'Dizer que a proposta continua de pé e que ele pode chamar quando quiser.']], 'et:13', etOn('08')),
    lead('lead09', 'Decidindo', '09', [
      [2, 'Perguntar, sem pressão, como está a decisão e se há algo que possa esclarecer.'],
      [7, 'Perguntar se ele prefere conversar direto com o Dr. Wesley por ligação e qual o melhor horário.'],
      [15, 'Dizer que não quer insistir; se preferir deixar para outra hora, pedir uma data para voltar a falar.']], 'et:13', etOn('09')),
    lead('lead10', 'Contrato e procuração', '10', [
      [2, 'Perguntar se conseguiu assinar o contrato e a procuração e oferecer ajuda com a assinatura.'],
      [7, 'Lembrar que o caso só começa a andar depois da assinatura e perguntar se houve alguma dificuldade.']], '', etOn('10')),
    lead('lead12', 'Retornar na data combinada', '12', [
      [2, 'Retomar o contato na data que ele pediu: lembrar do que foi combinado e perguntar se já dá para seguir.']], '', etOn('12')),
    rel('posfechamento', 'Pós-fechamento (cliente novo)', 'et:11', 'fechou30', [
      [2, 'Convidar para o grupo "Clientes Dr. Wesley" (avisos e segurança contra golpes). Dizer que o Dr. Wesley vai mandar um áudio explicando. O link do grupo vai depois do texto.', 'grupo'],
      [7, 'Boas-vindas de cliente: o caso já está com o escritório e ele pode chamar a qualquer hora para saber do andamento. Não inventar número de processo.'],
      [15, 'Pedir uma avaliação do escritório no Google, explicando que ajuda outros produtores a encontrar quem os defenda. Sem oferecer nada em troca. O link vai depois do texto.', 'avaliacao'],
      [30, 'Lembrar, uma única vez e com leveza, do pedido de avaliação no Google. O link vai depois do texto.', 'avaliacao']], false, reOn('posfechamento')),
    rel('cliente_ativo', 'Clientes com processo ativo', 'Clientes Processos ativos', 'todos', [
      [90, 'Saber como ele está e se precisa de algo. Se couber, pedir indicação: alguém da família ou conhecido com problema com banco, seguro ou Proagro.']], true, reOn('cliente_ativo')),
    rel('sem_resposta', 'Sem resposta (reaquecer)', 'et:13', 'verificados', [
      [120, 'Dizer que o escritório continua à disposição e que ele pode chamar quando precisar. Retomar o assunto que ficou em aberto, se houver.']], true, reOn('sem_resposta')),
    rel('descartado', 'Descartados (público-alvo que não fechou)', 'et:02', 'todos', [
      [120, 'Lembrar com leveza que o escritório existe e de outros assuntos em que ajuda o produtor (banco, seguro, Proagro, leilão), ligando ao que se sabe dele.']], true, reOn('descartado')),
  ];
}
export function tipos(): TipoFu[] {
  const salvo = lerJson('fu_tipos', null);
  if (Array.isArray(salvo)) return salvo;
  const t = tiposIniciais(); setSetting('fu_tipos', JSON.stringify(t)); return t;
}
function limpar(t: any, i: number): TipoFu {
  const msgs = (Array.isArray(t.mensagens) ? t.mensagens : []).map((m: any) => ({ apos: proximo(Number(m.apos) || 2), orientacao: String(m.orientacao || '').trim().slice(0, 1000), link: ['grupo', 'avaliacao'].includes(m.link) ? m.link : '' }))
    .filter((m: MensagemFu) => m.orientacao).sort((a: MensagemFu, b: MensagemFu) => a.apos - b.apos).slice(0, 8);
  return { id: String(t.id || '').replace(/[^a-z0-9_]/gi, '').slice(0, 40) || ('fu' + Date.now() + i), nome: String(t.nome || 'Follow-up').trim().slice(0, 60), ativo: t.ativo === true,
    etiqueta: String(t.etiqueta || '').slice(0, 80), etiquetasExtras: (Array.isArray(t.etiquetasExtras) ? t.etiquetasExtras : []).map(String).filter(Boolean).slice(0, 5),
    grupo: GRUPOS_PUBLICO[t.grupo] ? t.grupo : 'todos', mensagens: msgs, repetir: t.repetir === true, aoFim: /^et:\d{2}$/.test(String(t.aoFim)) ? t.aoFim : '', aprovar: t.aprovar !== false, linha: t.linha === 'iara' || t.linha === 'principal' ? t.linha : undefined };
}
// Follow-up de lead abre com "Aqui é o Wesley" (pedido de 23/12): sai pelo número dele. Só vai pelo número da Iara
// se ele escolheu isso no cartão E o número dela está ligado (antes, sem o número dela, nada saía, em silêncio).
export const linhaDoTipo = (t: TipoFu): 'principal' | 'iara' => t.linha === 'iara' && linhaIaraAtiva() ? 'iara' : 'principal';
export const falaComoWesley = (t: TipoFu): boolean => !ehTipoDeCliente(t) && linhaDoTipo(t) === 'principal';
export const LIMITE_LEADS_DIA = 10; // follow-ups de lead por dia pelo número dele (fora os do anúncio), contra banimento
export function salvarTipos(lista: any[]): TipoFu[] { const t = (Array.isArray(lista) ? lista : []).slice(0, 40).map(limpar); setSetting('fu_tipos', JSON.stringify(t)); return t; }
export function geralLigado(): boolean { return getSetting('fu_geral') === '1'; }
export function ligarGeral(v: boolean) { setSetting('fu_geral', v ? '1' : '0'); }
export function links(): { grupo: string; avaliacao: string } { const re = lerJson('relac_config', {}); return { grupo: String(re.linkGrupo || ''), avaliacao: String(re.linkAvaliacao || '') }; }

// ── Público ──
let cache: { em: number; dados: { etapas: Record<string, string>; etiquetas: string[]; contatos: Contato[] } | null } = { em: 0, dados: null };
export async function publico(forcar = false) {
  if (!forcar && cache.dados && Date.now() - cache.em < 10 * 60000) return cache.dados;
  const url = process.env.CRM_URL, chave = process.env.CRM_API_KEY;
  if (!url || !chave) return cache.dados || { etapas: {}, etiquetas: [], contatos: [] };
  try {
    const r = await fetch(url.replace(/\/$/, '') + '/api/integracao/publico', { headers: { 'x-api-key': chave }, signal: AbortSignal.timeout(30000) });
    if (r.ok) cache = { em: Date.now(), dados: (await r.json()) as any };
  } catch (e) { console.error('[followup] público:', (e as Error).message); }
  return cache.dados || { etapas: {}, etiquetas: [], contatos: [] };
}
const temEtiqueta = (c: Contato, e: string) => e.startsWith('et:') ? c.etapa === e.slice(3) : (c.etiquetas.includes(e) || (/Clientes Processos/i.test(e) && c.clienteAtivo));
export const ehTipoDeCliente = (t: TipoFu) => /Clientes Processos/i.test(t.etiqueta) || t.etiqueta === 'et:11' || t.grupo === 'fechou30';
export function doPublico(t: TipoFu, c: Contato): boolean {
  if (!t.etiqueta || c.descadastro || c.naoIncomodar) return false;
  if (!temEtiqueta(c, t.etiqueta) || !t.etiquetasExtras.every(e => temEtiqueta(c, e))) return false;
  if (t.grupo === 'verificados' && c.triagemPendente) return false;
  if (t.grupo === 'fechou30' && !c.fechouRecente) return false;
  // cliente com processo só recebe follow-up de cliente (nunca sequência de lead)
  if (c.clienteAtivo && !ehTipoDeCliente(t)) return false;
  return true;
}

// ── Banco: o que já foi enviado e quem foi incluído à mão ──
let pronto = false;
function db() {
  const d = getDb();
  if (!pronto) {
    d.exec(`CREATE TABLE IF NOT EXISTS fu_envios (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, tipo TEXT NOT NULL, indice INTEGER NOT NULL, base INTEGER NOT NULL, status TEXT, texto TEXT, enviado_em INTEGER DEFAULT (unixepoch()));
      CREATE INDEX IF NOT EXISTS fu_envios_phone ON fu_envios(phone, tipo);
      CREATE TABLE IF NOT EXISTS fu_manual (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, tipo TEXT NOT NULL, inicio INTEGER NOT NULL, status TEXT DEFAULT 'ativo', quem TEXT);`);
    pronto = true;
  }
  return d;
}
const dig = (p: string) => String(p || '').replace(/\D/g, '');
function variantes(tel: string): string[] { const t = dig(tel), v = [t]; if (t.length === 13) v.push(t.slice(0, 4) + t.slice(5)); if (t.length === 12) v.push(t.slice(0, 4) + '9' + t.slice(4)); return v; }
function conversa(tel: string) { const v = variantes(tel); return db().prepare(`SELECT phone, role, body, created_at FROM messages WHERE phone IN (${v.map(() => '?').join(',')}) ORDER BY created_at`).all(...v) as any[]; }

export function incluirManual(phone: string, tipo: string, quem: string) {
  const p = dig(phone); if (p.length < 10 || !tipos().some(t => t.id === tipo)) return { erro: 'Contato ou tipo inválido.' };
  db().prepare("UPDATE fu_manual SET status = 'trocado' WHERE phone = ? AND status = 'ativo'").run(p);
  db().prepare('INSERT INTO fu_manual (phone, tipo, inicio, quem) VALUES (?, ?, ?, ?)').run(p, tipo, Math.floor(Date.now() / 1000), quem);
  return { ok: true };
}
export function retirarManual(phone: string) { db().prepare("UPDATE fu_manual SET status = 'retirado' WHERE phone = ? AND status = 'ativo'").run(dig(phone)); return { ok: true }; }
export function manualDe(phone: string) {
  const v = variantes(phone);
  const m = db().prepare(`SELECT tipo, inicio, quem FROM fu_manual WHERE status = 'ativo' AND phone IN (${v.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`).get(...v) as any;
  const env = db().prepare(`SELECT tipo, indice, status, enviado_em FROM fu_envios WHERE phone IN (${v.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 5`).all(...v);
  return { manual: m || null, ultimos: env };
}

// ── Situação de um contato num tipo: qual mensagem é a próxima e se já venceu ──
interface Situacao { devido: boolean; indice: number; base: number; phone: string; msgs: any[]; motivo?: string; quando?: number }
function situacao(t: TipoFu, tel: string, c: Contato | null, manualInicio: number | null): Situacao {
  const msgs = conversa(tel), agora = Math.floor(Date.now() / 1000), DIA = 86400;
  const phone = msgs.length ? msgs[msgs.length - 1].phone : dig(tel);
  const fim = (motivo: string, extra: Partial<Situacao> = {}): Situacao => ({ devido: false, indice: 0, base: 0, phone, msgs, motivo, ...extra });
  if (!t.mensagens.length) return fim('sem mensagens');
  const ultimo = msgs[msgs.length - 1], ultCli = [...msgs].reverse().find(m => m.role === 'client');
  if (ultimo && ultimo.role === 'client' && agora - ultimo.created_at < 30 * DIA) return fim('o contato falou por último: é caso de resposta, não de follow-up');
  if (temRespostaNaFila(phone)) return fim('há resposta ao contato esperando aprovação: ele aguarda o escritório');
  let base = ultCli ? ultCli.created_at : Math.floor((c?.etapaDesde || c?.criadoEm || Date.now()) / 1000);
  if (t.etiqueta === 'et:12' && c?.proximoPrazo) base = Math.max(base, Math.floor(Date.parse(c.proximoPrazo + 'T08:00:00-03:00') / 1000) - t.mensagens[0].apos * DIA);
  if (t.grupo === 'fechou30' && c?.etapaDesde) base = Math.floor(c.etapaDesde / 1000);
  if (manualInicio) base = Math.max(base, manualInicio);
  const v = variantes(tel);
  const envios = db().prepare(`SELECT indice, base, enviado_em FROM fu_envios WHERE tipo = ? AND phone IN (${v.map(() => '?').join(',')}) ORDER BY id`).all(t.id, ...v) as any[];
  // sequência completa e o tipo repete → nova rodada contada a partir do último envio
  for (let i = 0; i < 60; i++) {
    const daBase = envios.filter(e => e.base === base);
    if (daBase.length < t.mensagens.length) {
      const indice = daBase.length, quando = base + t.mensagens[indice].apos * DIA;
      // Não começa sequência nova para quem está calado há muito mais tempo que o previsto (evita disparar para a base antiga inteira)
      if (indice === 0 && !t.repetir && !manualInicio && agora - base > (t.mensagens[0].apos + 30) * DIA) return fim('silêncio antigo demais para começar esta sequência', { base });
      const ultQualquer = db().prepare(`SELECT MAX(enviado_em) m FROM fu_envios WHERE phone IN (${v.map(() => '?').join(',')})`).get(...v) as any;
      if (ultQualquer?.m && agora - ultQualquer.m < 2 * DIA - 3600) return fim('recebeu follow-up há menos de 2 dias', { base, indice, quando });
      return { devido: agora >= quando, indice, base, phone, msgs, quando };
    }
    if (!t.repetir) return fim('sequência concluída', { base });
    base = Math.max(...daBase.map(e => e.enviado_em));
  }
  return fim('sem próxima mensagem');
}

// ── Texto escrito pela Iara para aquela pessoa ──
export async function escrever(t: TipoFu, m: MensagemFu, phone: string, nome: string | null, msgs: any[]): Promise<string | null> {
  const ficha: any = await fichaDoCRM(phone).catch(() => null);
  const faltam = ficha?.documentos?.faltam?.length ? 'Documentos que faltam: ' + ficha.documentos.faltam.slice(0, 5).join(', ') : '';
  const wesley = falaComoWesley(t);
  const chamar = wesley ? nomeParaChamar(phone, nome || ficha?.nome) : '';
  const pedido = `Escreva UMA mensagem de WhatsApp ${wesley ? 'do Dr. Wesley Veiga, advogado do agro em Campo Mourão, falando ele mesmo,' : 'da Iara (secretária virtual do escritório do Dr. Wesley Veiga, advogado do agro em Campo Mourão)'} para este contato.
É um follow-up do tipo "${t.nome}": o contato está sem responder há um tempo.
ORIENTAÇÃO DO DR. WESLEY PARA ESTA MENSAGEM (siga o sentido, com as suas palavras): ${m.orientacao}
Escreva para ESTA pessoa: use o que se sabe dela (o que contou, produto, cidade, cultura, em que ponto a conversa parou). Não repita frases de mensagens anteriores do escritório.
${wesley ? 'Escreva em primeira pessoa, como o próprio Wesley ("eu te ligo", "consigo ver"); não cite "o Dr. Wesley" em terceira pessoa nem a Iara. NÃO cumprimente, não se apresente e não use o nome da pessoa: o sistema já põe antes "Opa, Nome! Aqui é o Wesley.". Não afirme que fez algo que a conversa não mostra.' : 'Deixe claro que fala em nome do Dr. Wesley; nunca escreva como se fosse ele.'}
Proibido: propaganda, lista de serviços, prometer resultado, palavras difíceis, link, inventar fato, número de processo ou valor.
Curta (2 a 4 linhas). Português simples do interior do Paraná. Sem saudação comprida.
Nome: ${nome || 'desconhecido (não invente; cumprimente sem nome)'}
Ficha: etapa ${ficha?.etapa?.nome || '-'}; produto ${ficha?.produto || '-'}; etiquetas ${(ficha?.etiquetas || []).join(', ') || '-'}
${faltam}
${ficha?.perfil ? 'Perfil: ' + String(ficha.perfil).slice(0, 1200) : ''}
Conversa (mais recente no fim):
${msgs.slice(-25).map(x => (x.role === 'client' ? 'Contato' : 'Escritório') + ': ' + String(x.body || '').slice(0, 300)).join('\n') || '(sem conversa registrada)'}
Responda SOMENTE com o texto da mensagem.`;
  const r = await criarMensagem('rapido', { max_tokens: 400, essencial: false, messages: [{ role: 'user', content: pedido }] });
  const b = r.content[0]; const txt = b && b.type === 'text' ? b.text.trim().replace(/^"|"$/g, '') : '';
  if (!txt) return null;
  const l = links(), sufixo = m.link === 'grupo' ? l.grupo : m.link === 'avaliacao' ? l.avaliacao : '';
  return (wesley ? comAberturaDoWesley(txt, chamar) : txt) + (sufixo ? '\n\n' + sufixo : '');
}

const inicioDoDiaSP = () => Math.floor(Date.parse(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }) + 'T00:00:00-03:00') / 1000);

// ── Rodada: no máximo UM envio por vez (o intervalo de 3–10 min vale entre todos os proativos) ──
export async function rodarFollowups(): Promise<{ status: string; tipo?: string; phone?: string }> {
  if (!geralLigado()) return { status: 'desligado' };
  if (sistemaPausado()) return { status: 'pausado' };
  const h = Number(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false }));
  if (h < 8 || h >= 20) return { status: 'fora_da_janela' };
  const c = consumoHoje();
  if (c.freio) return { status: 'freio' };
  const feitosHoje = (db().prepare("SELECT COUNT(*) n FROM fu_envios WHERE enviado_em > unixepoch('now','start of day','-3 hours')").get() as any).n;
  if (feitosHoje >= c.limite) return { status: 'teto_diario' };
  const ids = tipos().filter(t => !ehTipoDeCliente(t)).map(t => t.id);
  const leadsHoje = ids.length ? (db().prepare(`SELECT COUNT(*) n FROM fu_envios WHERE tipo IN (${ids.map(() => '?').join(',')}) AND enviado_em >= ?`).get(...ids, inicioDoDiaSP()) as any).n : 0;
  const pub = await publico();
  const ativos = tipos().filter(t => t.ativo && t.mensagens.length);
  // 1) incluídos à mão no cartão do contato; 2) público de cada tipo
  const fila: Array<{ t: TipoFu; tel: string; c: Contato | null; manual: number | null }> = [];
  const todos = tipos();
  for (const m of db().prepare("SELECT phone, tipo, inicio FROM fu_manual WHERE status = 'ativo'").all() as any[]) {
    const t = todos.find(x => x.id === m.tipo); if (!t) continue;
    fila.push({ t, tel: m.phone, c: pub.contatos.find(x => variantes(x.tel).includes(m.phone)) || null, manual: m.inicio });
  }
  for (const t of ativos) for (const ct of pub.contatos) if (doPublico(t, ct) && !fila.some(f => variantes(f.tel).includes(dig(ct.tel)))) fila.push({ t, tel: ct.tel, c: ct, manual: null });
  for (const f of fila) {
    try {
      if (descadastrado(f.tel)) continue;
      const s = situacao(f.t, f.tel, f.c, f.manual);
      if (f.manual) {
        const respondeu = s.msgs.some(m => m.role === 'client' && m.created_at > f.manual!);
        if (respondeu || s.motivo === 'sequência concluída') { db().prepare("UPDATE fu_manual SET status = ? WHERE phone = ? AND status = 'ativo'").run(respondeu ? 'respondeu' : 'concluido', dig(f.tel)); continue; }
      }
      if (!s.devido) continue;
      const cliente = ehTipoDeCliente(f.t);
      // Follow-up de lead segue a função Vendas (revisão de 09/12; antes saía em qualquer posição): Desativado
      // não manda; Treino (ou fora do escopo do Ativo) vira rascunho para aprovação. O incluído à mão pelo
      // Dr. Wesley no cartão do contato é ordem dele e segue valendo.
      let vendasSoAprovar = false;
      if (!cliente && !f.manual) {
        if (leadsHoje >= LIMITE_LEADS_DIA) continue;
        const pos = (await import('../vendas/vendas')).posicaoParaLead(s.phone, null);
        if (pos === 'desligada') continue;
        vendasSoAprovar = pos === 'treino';
      }
      const tipoEnvio = f.manual ? 'retorno_agendado' : cliente ? 'relacionamento' : 'followup';
      const grupo = cliente ? (f.t.grupo === 'fechou30' ? 'posfechamento' : 'cliente_ativo') : null;
      const linha = linhaDoTipo(f.t);
      if (await bloqueioDeLinha(s.phone, tipoEnvio, grupo, linha)) continue; // regra por número: não gasta IA com quem não pode receber
      const m = f.t.mensagens[s.indice];
      if ((m.link === 'grupo' && !links().grupo) || (m.link === 'avaliacao' && !links().avaliacao)) continue; // link não cadastrado
      const texto = await escrever(f.t, m, s.phone, f.c?.nome || null, s.msgs).catch(() => null);
      if (!texto) continue;
      // Escrito pela IA lendo a conversa: não passa de novo pela leitura do caso no envio (15/12)
      (await import('../responder/contexto')).registrarEscritoPeloContexto(s.phone, texto);
      const ultima = s.indice === f.t.mensagens.length - 1;
      const registrar = (status: string) => db().prepare('INSERT INTO fu_envios (phone, tipo, indice, base, status, texto) VALUES (?, ?, ?, ?, ?, ?)').run(s.phone, f.t.id, s.indice, s.base, status, texto.slice(0, 2000));
      const aoFim = ultima && f.t.aoFim ? f.t.aoFim.slice(3) : null;
      const extras = () => {
        registrarNaFicha(s.phone, { tipo: 'relacionamento', dados: { grupo: f.t.nome, texto } }).catch(() => {});
        if (m.link === 'grupo') registrarNaFicha(s.phone, { tipo: 'tarefa', tarefa: { tipo: 'audio_grupo', titulo: 'Mandar o áudio do grupo de clientes', prazoDiasUteis: 1, detalhe: 'A Iara convidou para o grupo; falta o seu áudio.' } }).catch(() => {});
      };
      // Aprovação: o cartão pede, ou o atendimento está em "Só treino"
      if (f.t.aprovar || modoCalibragem() || vendasSoAprovar) {
        const ultCli = [...s.msgs].reverse().find(x => x.role === 'client');
        savePendingApproval(s.phone, texto, JSON.stringify({ funcao: 'vendas', modo: 'follow-up', etapaAtual: f.c?.etapa || null, etapaSugerida: aoFim, regra: 'Follow-up: ' + f.t.nome + ' — mensagem ' + (s.indice + 1) + ' de ' + f.t.mensagens.length + (vendasSoAprovar ? ' (Vendas em treino)' : ''), mensagemCliente: String(ultCli?.body || '').slice(0, 300) }));
        registrar('aprovacao'); extras();
        return { status: 'rascunho', tipo: f.t.id, phone: s.phone };
      }
      const r = await enviarProativo(s.phone, texto, { prioridade: cliente ? 'posvenda' : 'lead_ativo', tipo: tipoEnvio, retomada: s.indice === 0 && !m.link, grupo, linha });
      if (r.status === 'enviado' || r.status === 'na_fila') {
        saveMessage(s.phone, 'iara', (r as any).texto || texto); registrar(r.status); extras();
        if (aoFim) await sugerirEtapa(s.phone, aoFim, { observacao: 'Follow-up "' + f.t.nome + '": sem resposta' });
        return { status: r.status, tipo: f.t.id, phone: s.phone };
      }
      if (['freio', 'limite', 'aguardando_intervalo', 'fora_da_janela'].includes(r.status)) return { status: r.status };
    } catch (e) { console.error('[followup]', f.tel, (e as Error).message); }
  }
  return { status: 'nada' };
}

// ── Para a tela: quantos se encaixam, a lista e o teste ──
export async function resumo() {
  const pub = await publico(), ts = tipos();
  return ts.map(t => {
    const lista = pub.contatos.filter(c => doPublico(t, c));
    return { ...t, linha: linhaDoTipo(t), contatos: lista.length };
  });
}
export async function listaDoTipo(id: string) {
  const t = tipos().find(x => x.id === id); if (!t) return [];
  const pub = await publico();
  return pub.contatos.filter(c => doPublico(t, c)).slice(0, 300).map(c => {
    const s = situacao(t, c.tel, c, null);
    return { tel: c.tel, nome: c.nome, proxima: s.motivo ? null : s.indice + 1, quando: s.quando ? s.quando * 1000 : null, devido: s.devido, situacao: s.motivo || (s.devido ? 'na vez de receber' : 'aguardando o prazo') };
  });
}
export async function testar(tipo: any, indice: number, phone?: string) {
  const t = limpar(tipo, 0); const m = t.mensagens[Math.max(0, Math.min(indice || 0, t.mensagens.length - 1))];
  if (!m) return { erro: 'Escreva a orientação da mensagem.' };
  const pub = await publico();
  const c = phone ? pub.contatos.find(x => variantes(x.tel).includes(dig(phone))) || ({ tel: dig(phone), nome: null } as any) : pub.contatos.find(x => doPublico(t, x) && conversa(x.tel).length > 0) || pub.contatos.find(x => doPublico(t, x));
  if (!c) return { erro: 'Nenhum contato se encaixa neste follow-up agora.' };
  const msgs = conversa(c.tel);
  const texto = await escrever(t, m, c.tel, c.nome, msgs).catch(e => { throw e; });
  return { tel: c.tel, nome: c.nome, texto };
}
