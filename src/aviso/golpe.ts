// Aviso de golpe e convite ao grupo de clientes (tela "Aviso de golpe", pedido do Dr. Wesley em 10/12).
// Antes era texto fixo no código, só para quem perguntava do andamento. Agora tudo fica no painel:
// o texto (com versões), quem recebe (quem pergunta do andamento, etiquetas/etapas e números avulsos),
// a periodicidade, o limite por dia, o número de saída e um áudio ou vídeo que vai junto.
// Regra de 08/12: o painel nunca proíbe; avisa do risco e faz o que o Dr. Wesley mandar.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getDb, getSetting, setSetting, saveMessage } from '../memory/db';
import { links } from '../followup/motor';

export interface MidiaAviso { tipo: '' | 'audio' | 'video'; arquivo: string; nome: string; legenda: string; ordem: 'antes' | 'depois'; bytes: number; convertido?: boolean; semSom?: boolean }
export interface ConfigAviso {
  ativo: boolean;
  textos: string[];            // versões; {link} = link do grupo, {nome} = primeiro nome do contato
  modoTexto: 'fixo' | 'iara';  // fixo: sorteia uma versão; iara: reescreve a versão com as palavras dela
  gatilhoAndamento: boolean;   // quem pergunta do andamento do processo
  esperaMin: number;           // minutos depois da pergunta
  etiquetas: string[];         // contatos com QUALQUER destas etiquetas ou etapas ("et:11")
  numeros: string[];           // números avulsos
  periodicidade: number;       // 0 = uma vez por contato; senão, dias entre um envio e outro
  limiteDia: number;
  permitirRepetido: boolean;   // mesmo texto para vários contatos no mesmo dia
  linha: 'principal' | 'iara';
  midia: MidiaAviso;
}

const TEXTOS_INICIAIS = [
  'Aproveitando o contato, um aviso importante: estamos vendo muitos casos do golpe do falso advogado, em que alguém se passa pelo escritório para pedir dinheiro ou dados. Por isso criamos um grupo no WhatsApp só para avisar os clientes quando se tratar de golpe. Seria importante entrar:\n\n{link}',
  'Mais uma coisa, por segurança: tem havido muito golpe do falso advogado, com pessoas usando o nome do escritório para pedir pagamentos. Mantemos um grupo no WhatsApp onde avisamos os clientes sempre que aparece um golpe desses. Peço que entre por este link:\n\n{link}',
  'Um cuidado que estamos pedindo a todos os clientes: por causa do golpe do falso advogado, que anda muito frequente, temos um grupo no WhatsApp em que o escritório avisa quando uma mensagem é golpe. É importante participar. O link é este:\n\n{link}',
];
export const PERIODICIDADES: Array<[number, string]> = [[0, 'Uma vez só por contato'], [30, 'A cada 1 mês'], [60, 'A cada 2 meses'], [90, 'A cada 3 meses'], [180, 'A cada 6 meses'], [365, 'A cada 1 ano']];
const MIDIA_VAZIA: MidiaAviso = { tipo: '', arquivo: '', nome: '', legenda: '', ordem: 'depois', bytes: 0 };
// O que o sistema fazia até 10/12: ligado, só para quem pergunta do andamento, uma vez, 1h15 depois
const PADRAO: ConfigAviso = { ativo: true, textos: TEXTOS_INICIAIS, modoTexto: 'fixo', gatilhoAndamento: true, esperaMin: 75, etiquetas: [], numeros: [], periodicidade: 0, limiteDia: 10, permitirRepetido: false, linha: 'principal', midia: MIDIA_VAZIA };

const dig = (p: string) => String(p || '').replace(/\D/g, '');
function variantes(tel: string): string[] { const t = dig(tel), v = [t]; if (t.length === 13) v.push(t.slice(0, 4) + t.slice(5)); if (t.length === 12) v.push(t.slice(0, 4) + '9' + t.slice(4)); return v; }
const hojeSP = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
const inicioDoDia = () => Math.floor(Date.parse(hojeSP() + 'T00:00:00-03:00') / 1000);

function limpar(c: any): ConfigAviso {
  const n = (v: any, min: number, max: number, pad: number) => { const x = Math.round(Number(v)); return isFinite(x) && x >= min && x <= max ? x : pad; };
  const m = c?.midia || {};
  const textos = (Array.isArray(c?.textos) ? c.textos : PADRAO.textos).map((t: any) => String(t || '').trim().slice(0, 2000)).filter(Boolean).slice(0, 6);
  return {
    ativo: c?.ativo !== false,
    textos,
    modoTexto: c?.modoTexto === 'iara' ? 'iara' : 'fixo',
    gatilhoAndamento: c?.gatilhoAndamento !== false,
    esperaMin: n(c?.esperaMin, 0, 24 * 60, PADRAO.esperaMin),
    etiquetas: (Array.isArray(c?.etiquetas) ? c.etiquetas : []).map((e: any) => String(e).slice(0, 80)).filter(Boolean).slice(0, 10),
    numeros: [...new Set((Array.isArray(c?.numeros) ? c.numeros : []).map(dig).filter((x: string) => x.length >= 10 && x.length <= 13))].slice(0, 500) as string[],
    periodicidade: n(c?.periodicidade, 0, 3650, 0),
    limiteDia: n(c?.limiteDia, 1, 500, PADRAO.limiteDia),
    permitirRepetido: c?.permitirRepetido === true,
    linha: c?.linha === 'iara' ? 'iara' : 'principal',
    midia: { tipo: m.tipo === 'audio' || m.tipo === 'video' ? m.tipo : '', arquivo: /^[a-z0-9.-]+$/i.test(String(m.arquivo || '')) ? String(m.arquivo) : '', nome: String(m.nome || '').slice(0, 120), legenda: String(m.legenda || '').slice(0, 1000), ordem: m.ordem === 'antes' ? 'antes' : 'depois', bytes: Number(m.bytes) || 0, convertido: m.convertido === true, semSom: m.semSom === true },
  };
}
export function config(): ConfigAviso {
  const s = getSetting('aviso_golpe');
  if (!s) return { ...PADRAO, midia: { ...MIDIA_VAZIA } };
  try { return limpar(JSON.parse(s)); } catch { return { ...PADRAO, midia: { ...MIDIA_VAZIA } }; }
}
export function salvarConfig(parcial: Partial<ConfigAviso>): ConfigAviso {
  const atual = config();
  const novo = limpar({ ...atual, ...parcial, midia: parcial.midia ? { ...atual.midia, ...parcial.midia } : atual.midia });
  setSetting('aviso_golpe', JSON.stringify(novo));
  return novo;
}

// ── Banco ──
let pronto = false;
function db() {
  const d = getDb();
  if (!pronto) {
    d.exec(`CREATE TABLE IF NOT EXISTS aviso_golpe_fila (phone TEXT PRIMARY KEY, devido_em INTEGER NOT NULL, origem TEXT, criado_em INTEGER DEFAULT (unixepoch()));
      CREATE TABLE IF NOT EXISTS aviso_golpe_envios (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, origem TEXT, status TEXT, texto TEXT, midia TEXT, enviado_em INTEGER DEFAULT (unixepoch()));
      CREATE INDEX IF NOT EXISTS aviso_golpe_envios_phone ON aviso_golpe_envios(phone);`);
    pronto = true;
  }
  return d;
}

/** Último envio do aviso a este contato (em segundos), contando o que saiu antes desta tela. */
export function ultimoEnvio(phone: string): number | null {
  const v = variantes(phone), q = v.map(() => '?').join(',');
  const a = db().prepare(`SELECT MAX(enviado_em) m FROM aviso_golpe_envios WHERE status IN ('enviado','na_fila','manual') AND phone IN (${q})`).get(...v) as any;
  const b = db().prepare(`SELECT MAX(created_at) m FROM tipos_enviados WHERE tipo = 'convite_grupo_golpe' AND phone IN (${q})`).get(...v) as any;
  let m = Math.max(a?.m || 0, b?.m || 0);
  // Recebeu o link do grupo em qualquer mensagem (follow-up de pós-fechamento ou enviado à mão)
  const link = links().grupo.replace(/^https:\/\//, '');
  if (!m && link) { const c = db().prepare(`SELECT MAX(created_at) m FROM messages WHERE role != 'client' AND body LIKE ? AND phone IN (${q})`).get('%' + link + '%', ...v) as any; m = c?.m || 0; }
  return m || null;
}
function devido(phone: string, cfg: ConfigAviso, agora = Math.floor(Date.now() / 1000)): { devido: boolean; ultimo: number | null; proximo: number | null } {
  const ultimo = ultimoEnvio(phone);
  if (!ultimo) return { devido: true, ultimo, proximo: null };
  if (!cfg.periodicidade) return { devido: false, ultimo, proximo: null };
  const proximo = ultimo + cfg.periodicidade * 86400;
  return { devido: agora >= proximo, ultimo, proximo };
}

// ── Gatilho: quem perguntou do andamento entra na fila ──
export function agendarPorAndamento(phone: string): string {
  const cfg = config();
  if (!cfg.ativo || !cfg.gatilhoAndamento) return 'desligado';
  const p = dig(phone);
  if (!devido(p, cfg).devido) return 'ja_recebeu';
  db().prepare('INSERT OR IGNORE INTO aviso_golpe_fila (phone, devido_em, origem) VALUES (?, ?, ?)').run(p, Math.floor(Date.now() / 1000) + cfg.esperaMin * 60, 'andamento');
  return 'agendado';
}

// ── Mídia: guardada junto do banco e servida num endereço público com nome sorteado ──
export function pastaMidia(): string {
  const dir = path.join(path.dirname(process.env.DATABASE_URL || './data/iara.db'), 'midia');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}
export function urlPublica(): string {
  const u = process.env.URL_PUBLICA || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '');
  return u.replace(/\/$/, '');
}
export function urlDaMidia(arquivo: string): string { return urlPublica() + '/midia/' + arquivo; }
const EXT: Record<string, string> = { 'audio/ogg': 'ogg', 'audio/opus': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/webm': 'webm', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/3gpp': '3gp', 'video/webm': 'webm' };
// ── Conversão para o formato que o WhatsApp toca com som (revisão de 10/12: vídeo chegou mudo) ──
// Vídeo: H.264 + áudio AAC em MP4 (o WhatsApp não toca outros codecs de áudio e entrega o vídeo sem som).
// Áudio: MP3, o formato do exemplo da API do Waspeed.
function ffmpeg(): string | null {
  try { const f = require('ffmpeg-static'); if (f && fs.existsSync(f)) return f; } catch { /* sem pacote */ }
  return null;
}
function rodarFfmpeg(args: string[]): Promise<{ ok: boolean; saida: string }> {
  const bin = ffmpeg(); if (!bin) return Promise.resolve({ ok: false, saida: 'ffmpeg indisponível' });
  return new Promise(res => {
    const { execFile } = require('child_process');
    execFile(bin, args, { timeout: 240000, maxBuffer: 20 * 1024 * 1024 }, (err: any, _out: string, errOut: string) => res({ ok: !err, saida: String(errOut || '') }));
  });
}
async function temFaixaDeSom(caminho: string): Promise<boolean | null> {
  const r = await rodarFfmpeg(['-hide_banner', '-i', caminho]); // sem saída: só lê o cabeçalho (sempre "falha")
  if (!/Stream #/.test(r.saida)) return null;
  return /Stream #[^\n]*Audio:/.test(r.saida);
}
/** Converte qualquer áudio/vídeo para o formato que o WhatsApp toca com som (usado também no envio de arquivo pelo painel). */
export async function converterParaWhatsapp(entrada: string, saida: string, tipo: 'audio' | 'video'): Promise<{ ok: boolean; semSom?: boolean; erro?: string }> {
  const som = await temFaixaDeSom(entrada);
  const args = tipo === 'video'
    ? ['-y', '-i', entrada, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '27', '-profile:v', 'main', '-level', '3.1', '-pix_fmt', 'yuv420p', '-vf', "scale='min(960,iw)':-2", '-r', '30', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '44100', '-movflags', '+faststart', saida]
    : ['-y', '-i', entrada, '-vn', '-c:a', 'libmp3lame', '-b:a', '96k', '-ac', '1', '-ar', '44100', saida];
  const r = await rodarFfmpeg(args);
  if (!r.ok || !fs.existsSync(saida)) { try { fs.unlinkSync(saida); } catch { /* nada */ } return { ok: false, erro: r.saida.split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 200) }; }
  return { ok: true, semSom: som === false };
}
async function converter(entrada: string, tipo: 'audio' | 'video'): Promise<{ arquivo?: string; semSom?: boolean; erro?: string }> {
  const nome = 'aviso-' + crypto.randomBytes(12).toString('hex') + (tipo === 'video' ? '.mp4' : '.mp3');
  const c = await converterParaWhatsapp(entrada, path.join(pastaMidia(), nome), tipo);
  return c.ok ? { arquivo: nome, semSom: c.semSom } : { erro: c.erro };
}
/** Converte a mídia atual se ainda não foi convertida (vale para o arquivo enviado antes desta revisão). */
let convertendo: Promise<void> | null = null;
export async function prepararMidia(): Promise<MidiaAviso> {
  while (convertendo) await convertendo; // outra conversão em andamento (talvez de um arquivo já trocado)
  const m = config().midia;
  if (!m.tipo || !m.arquivo || m.convertido) return m;
  convertendo = (async () => {
    const antigo = path.join(pastaMidia(), m.arquivo);
    if (!fs.existsSync(antigo)) return;
    const c = await converter(antigo, m.tipo as 'audio' | 'video');
    if (!c.arquivo) { console.error('[aviso-golpe] conversão da mídia falhou:', c.erro); return; }
    const agora = config().midia;
    if (agora.arquivo !== m.arquivo) { try { fs.unlinkSync(path.join(pastaMidia(), c.arquivo)); } catch { /* nada */ } return; } // trocaram o arquivo no meio
    if (m.tipo === 'video' && c.semSom) console.log('[aviso-golpe] o vídeo enviado não tem faixa de som');
    salvarConfig({ midia: { ...agora, arquivo: c.arquivo, convertido: true, semSom: m.tipo === 'video' ? !!c.semSom : false, bytes: fs.statSync(path.join(pastaMidia(), c.arquivo)).size } });
    try { fs.unlinkSync(antigo); } catch { /* nada */ }
    console.log(`[aviso-golpe] mídia convertida para o formato do WhatsApp: ${c.arquivo}${c.semSom ? ' (o arquivo original não tem som)' : ''}`);
  })().finally(() => { convertendo = null; });
  await convertendo;
  return config().midia;
}

export async function guardarMidia(nome: string, mime: string, base64: string | Buffer, legenda?: string, ordem?: string): Promise<{ ok?: boolean; erro?: string; avisos: string[]; midia?: MidiaAviso }> {
  const tipo = /^audio\//.test(mime) ? 'audio' : /^video\//.test(mime) ? 'video' : '';
  if (!tipo) return { erro: 'Escolha um arquivo de áudio ou de vídeo.', avisos: [] };
  const buf = Buffer.isBuffer(base64) ? base64 : Buffer.from(String(base64 || '').replace(/^data:[^,]*,/, ''), 'base64');
  if (!buf.length) return { erro: 'O arquivo chegou vazio. Tente de novo.', avisos: [] };
  const avisos: string[] = [];
  const ext = EXT[mime] || (nome.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin';
  // Guarda o arquivo como veio e responde logo; a conversão para o formato do WhatsApp roda em seguida,
  // em segundo plano (vídeo grande demora e o painel único corta pedidos de mais de 2 minutos)
  const arquivo = 'aviso-' + crypto.randomBytes(12).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(pastaMidia(), arquivo), buf);
  const convertido = false, semSom = false;
  const bytes = buf.length;
  avisos.push('Arquivo recebido. A Iara está convertendo para o formato do WhatsApp; em um ou dois minutos recarregue a tela para ver se ficou tudo certo.');
  const antigo = config().midia.arquivo;
  const cfg = salvarConfig({ midia: { tipo, arquivo, nome: String(nome || arquivo).slice(0, 120), legenda: legenda != null ? String(legenda) : config().midia.legenda, ordem: ordem === 'antes' ? 'antes' : (ordem === 'depois' ? 'depois' : config().midia.ordem), bytes, convertido, semSom } as MidiaAviso });
  if (antigo && antigo !== arquivo) { try { fs.unlinkSync(path.join(pastaMidia(), antigo)); } catch { /* já não existia */ } }
  prepararMidia().catch(e => console.error('[aviso-golpe] conversão:', (e as Error).message));
  return { ok: true, avisos, midia: cfg.midia };
}
export function removerMidia() {
  const antigo = config().midia.arquivo;
  salvarConfig({ midia: { ...MIDIA_VAZIA } });
  if (antigo) { try { fs.unlinkSync(path.join(pastaMidia(), antigo)); } catch { /* já não existia */ } }
  return { ok: true };
}
/** Caminho do arquivo pedido pelo endereço público, só se for a mídia atual (ou uma que ainda exista). */
export function arquivoPublico(nome: string): string | null {
  if (!/^aviso-[a-f0-9]{24}\.[a-z0-9]{1,5}$/.test(nome)) return null;
  const p = path.join(pastaMidia(), nome);
  return fs.existsSync(p) ? p : null;
}

// ── Texto para um contato ──
const primeiroNome = (n?: string | null) => { const p = String(n || '').trim().split(/\s+/)[0] || ''; return /^[A-Za-zÀ-ÿ]{2,}$/.test(p) ? p[0].toUpperCase() + p.slice(1).toLowerCase() : ''; };
async function linkDoGrupo(): Promise<string> { return links().grupo; }
export async function montarTexto(cfg: ConfigAviso, nome?: string | null, indice?: number): Promise<{ texto: string; falta?: string }> {
  if (!cfg.textos.length) return { texto: '' };
  const base = cfg.textos[indice != null ? Math.max(0, Math.min(indice, cfg.textos.length - 1)) : Math.floor(Math.random() * cfg.textos.length)];
  const link = await linkDoGrupo();
  if (/\{link\}/i.test(base) && !link) return { texto: '', falta: 'o link do grupo não está cadastrado (tela Follow-up → Links)' };
  const pn = primeiroNome(nome);
  let corpo = base.replace(/\{link\}/gi, '').replace(/\{nome\}/gi, pn).replace(/ ,/g, ',').replace(/\n{3,}/g, '\n\n').trim();
  if (cfg.modoTexto === 'iara') {
    try {
      const { criarMensagem } = await import('../ia');
      const r = await criarMensagem('rapido', { max_tokens: 500, essencial: false, messages: [{ role: 'user', content:
        `Reescreva esta mensagem de WhatsApp do escritório do Dr. Wesley Veiga com outras palavras, mantendo exatamente o mesmo sentido, o mesmo tamanho aproximado e o mesmo tom. Não acrescente informação, link, promessa nem saudação comprida. Português simples do interior do Paraná.${pn ? ' Pode chamar a pessoa pelo nome: ' + pn + '.' : ' Não use nome.'}\n\nMensagem:\n${corpo}\n\nResponda SOMENTE com o texto reescrito.` }] });
      const b = r.content[0]; const t = b && b.type === 'text' ? b.text.trim().replace(/^"|"$/g, '') : '';
      if (t) corpo = t;
    } catch (e) { console.error('[aviso-golpe] reescrita:', (e as Error).message); }
  }
  return { texto: /\{link\}/i.test(base) ? corpo + '\n\n' + link : corpo };
}

// ── Envio de um aviso (texto + mídia na ordem escolhida) ──
const MIME: Record<string, string> = { ogg: 'audio/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', mp4: 'video/mp4', mov: 'video/quicktime', '3gp': 'video/3gpp', webm: 'video/webm' };
async function enviarMidia(phone: string, m0: MidiaAviso) {
  if (!m0.tipo || !m0.arquivo) return;
  const m = await prepararMidia();
  if (!m.tipo || !m.arquivo) return;
  const caminho = path.join(pastaMidia(), m.arquivo);
  if (!fs.existsSync(caminho)) { console.error(`[aviso-golpe] arquivo de mídia sumiu (${m.arquivo}): envie de novo na tela`); return; }
  const ext = m.arquivo.split('.').pop() || '';
  const mime = MIME[ext] || (m.tipo === 'audio' ? 'audio/mpeg' : 'video/mp4');
  const dataUri = `data:${mime};base64,` + fs.readFileSync(caminho).toString('base64');
  const { sendMidiaBase64 } = await import('../responder/send');
  try { const r = await sendMidiaBase64(phone, m.tipo, dataUri, m.tipo === 'video' ? m.legenda : ''); console.log(`[aviso-golpe] ${m.tipo} para ${phone}: ${r}`); }
  catch (e: any) { console.error(`[aviso-golpe] ${m.tipo} para ${phone} falhou:`, e?.response?.status || '', String(e?.response?.data?.error || e?.response?.data?.message || e?.message || '').slice(0, 200)); }
}
async function envioCompleto(phone: string, texto: string, m: MidiaAviso, opts: { interno?: boolean } = {}) {
  const { sendMessage } = await import('../responder/send');
  const temMidia = !!(m.tipo && m.arquivo);
  if (temMidia && m.ordem === 'antes') { await enviarMidia(phone, m); if (texto) await new Promise(r => setTimeout(r, 4000)); }
  // Sem a assinatura da Iara (pedido de 10/12): o aviso sai como mensagem do escritório
  const r = texto ? await sendMessage(phone, texto, { rotulo: 'aviso de golpe', interno: opts.interno, assinar: false, contexto: 'decidir', proativo: true }) : { status: 'enviado' as const, corpo: '' };
  if (temMidia && m.ordem === 'depois' && (r.status === 'enviado' || r.status === 'na_fila')) { if (texto) await new Promise(r2 => setTimeout(r2, 4000)); await enviarMidia(phone, m); }
  return r;
}
const temLink = (t: string) => { const l = links().grupo; return !!l && String(t || '').includes(l); };
const descMidia = (m: MidiaAviso) => m.tipo && m.arquivo ? (m.tipo === 'audio' ? '[áudio do aviso de golpe]' : '[vídeo do aviso de golpe]') : '';
function registrar(phone: string, origem: string, status: string, texto: string, m: MidiaAviso) {
  db().prepare('INSERT INTO aviso_golpe_envios (phone, origem, status, texto, midia) VALUES (?, ?, ?, ?, ?)').run(dig(phone), origem, status, texto.slice(0, 2000), m.tipo && m.arquivo ? m.tipo : null);
}
function aposEnvio(phone: string, texto: string, m: MidiaAviso) {
  const corpo = [texto, descMidia(m)].filter(Boolean).join('\n');
  if (corpo) saveMessage(phone, 'iara', corpo);
  import('../integrations/crm').then(({ registrarNaFicha }) => registrarNaFicha(phone, { tipo: 'relacionamento', dados: { grupo: 'Aviso de golpe', texto: corpo } })).catch(() => {});
}

// ── Quem recebe ──
async function contatosDoPublico(cfg: ConfigAviso): Promise<Array<{ tel: string; nome: string | null; origem: string }>> {
  if (!cfg.etiquetas.length) return [];
  const pub = await (await import('../followup/motor')).publico();
  const tem = (c: any, e: string) => e.startsWith('et:') ? c.etapa === e.slice(3) : ((c.etiquetas || []).includes(e) || (/Clientes Processos/i.test(e) && c.clienteAtivo));
  return pub.contatos.filter((c: any) => !c.descadastro && !c.naoIncomodar && cfg.etiquetas.some(e => tem(c, e))).map((c: any) => ({ tel: dig(c.tel), nome: c.nome, origem: 'etiqueta' }));
}
async function nomeDe(phone: string): Promise<string | null> {
  try { const pub = await (await import('../followup/motor')).publico(); const v = variantes(phone); const c = pub.contatos.find((x: any) => v.includes(dig(x.tel))); return c?.nome || null; } catch { return null; }
}

export function enviadosHoje(): number {
  return (db().prepare("SELECT COUNT(*) n FROM aviso_golpe_envios WHERE status IN ('enviado','na_fila') AND enviado_em >= ?").get(inicioDoDia()) as any).n;
}

// ── Rodada automática: um envio por vez (o intervalo de 3–10 min vale entre todos os proativos) ──
// Últimas rodadas ficam registradas para a tela dizer por que nada saiu (pedido de 10/12: "estão parados")
const MOTIVOS: Record<string, string> = {
  desligado: 'a chave do aviso está desligada',
  pausado: 'o Atendimento está Pausado',
  sem_texto: 'não há texto nem mídia',
  teto_diario: 'o limite de avisos do dia foi atingido',
  sem_link: 'o link do grupo não está cadastrado',
  versoes_esgotadas: 'todas as versões do texto já saíram hoje exatamente iguais; volta amanhã às 8h, ou escreva mais versões, ou deixe a Iara reescrever, ou libere o texto repetido',
  aguardando_10min: 'aguardando 10 minutos desde o último aviso',
  freio: 'o freio de proteção do número está acionado (tela Follow-up)',
  limite: 'o limite geral de envios automáticos do dia foi atingido (tela Follow-up → Proteção do número)',
  aguardando_intervalo: 'aguardando o intervalo de 3 a 10 minutos entre envios automáticos',
  fora_da_janela: 'fora do horário de envio (dias úteis, 8h às 20h)',
  nada: 'ninguém na vez de receber agora',
  enviado: 'aviso enviado', na_fila: 'aviso enviado (WhatsApp instável, ficou na fila de reenvio)',
};
function anotarRodada(r: { status: string; phone?: string; detalhe?: string }) {
  const ant = (() => { try { return JSON.parse(getSetting('aviso_golpe_rodada') || 'null'); } catch { return null; } })();
  setSetting('aviso_golpe_rodada', JSON.stringify({ em: Date.now(), status: r.status, motivo: MOTIVOS[r.status] || r.status, detalhe: r.detalhe || '', phone: r.phone || '' }));
  if (!ant || ant.status !== r.status) console.log(`[aviso-golpe] rodada: ${MOTIVOS[r.status] || r.status}${r.detalhe ? ' (' + r.detalhe + ')' : ''}`);
}
export function ultimaRodada(): { em: number; status: string; motivo: string; detalhe: string } | null { try { return JSON.parse(getSetting('aviso_golpe_rodada') || 'null'); } catch { return null; } }

/** Versões ainda não usadas hoje (texto igual ou muito parecido com um já enviado hoje não sai de novo). */
async function versoesLivres(cfg: ConfigAviso): Promise<number[]> {
  if (!cfg.textos.length) return [];
  if (cfg.permitirRepetido || cfg.modoTexto === 'iara') return cfg.textos.map((_, i) => i);
  const { textoIgual } = await import('../vendas/disparo');
  const dia = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  let hoje: string[] = [];
  try { hoje = (getDb().prepare("SELECT texto FROM disparos WHERE dia = ? AND status IN ('enviado','na_fila')").all(dia) as any[]).map(x => String(x.texto || '')); } catch { /* sem tabela */ }
  const livres: number[] = [];
  for (let i = 0; i < cfg.textos.length; i++) {
    const { texto } = await montarTexto({ ...cfg, modoTexto: 'fixo' }, null, i);
    const registro = [texto, descMidia(cfg.midia)].filter(Boolean).join('\n');
    if (!hoje.some(h => textoIgual(h, registro))) livres.push(i); // parecido pode; igual não (pedido de 10/12)
  }
  return livres;
}

// ── Rodada automática: um envio por vez (o intervalo de 3–10 min vale entre todos os proativos) ──
export async function rodarAvisoGolpe(): Promise<{ status: string; phone?: string }> {
  const r = await rodada();
  anotarRodada(r);
  return r;
}
async function rodada(): Promise<{ status: string; phone?: string; detalhe?: string }> {
  const cfg = config();
  if (!cfg.ativo) return { status: 'desligado' };
  const { sistemaPausado } = await import('../responder/send');
  if (sistemaPausado()) return { status: 'pausado' };
  if (!cfg.textos.length && !(cfg.midia.tipo && cfg.midia.arquivo)) return { status: 'sem_texto' };
  if (enviadosHoje() >= cfg.limiteDia) return { status: 'teto_diario', detalhe: enviadosHoje() + ' de ' + cfg.limiteDia };
  // Pelo menos 10 minutos entre um aviso e outro (pedido de 10/12, junto com a proteção relativizada)
  const ult = (db().prepare("SELECT MAX(enviado_em) m FROM aviso_golpe_envios WHERE status IN ('enviado','na_fila')").get() as any)?.m || 0;
  if (ult && Math.floor(Date.now() / 1000) - ult < 600) return { status: 'aguardando_10min' };
  const livres = await versoesLivres(cfg);
  if (cfg.textos.length && !livres.length) return { status: 'versoes_esgotadas', detalhe: cfg.textos.length + ' versão(ões)' };
  const agora = Math.floor(Date.now() / 1000);
  const { descadastrado, enviarProativo } = await import('../vendas/disparo');
  const fila: Array<{ tel: string; nome: string | null; origem: string }> = [];
  for (const f of db().prepare('SELECT phone, origem FROM aviso_golpe_fila WHERE devido_em <= ? ORDER BY devido_em').all(agora) as any[]) fila.push({ tel: f.phone, nome: null, origem: f.origem || 'andamento' });
  for (const n of cfg.numeros) fila.push({ tel: n, nome: null, origem: 'numero' });
  for (const c of await contatosDoPublico(cfg)) fila.push(c);
  // Decisão do Dr. Wesley de 17/12 (auditoria item 1): o contato que a leitura do caso segurou vai para o fim da fila.
  // Antes a rodada parava nele e recomeçava sempre por ele (49 9991-9051 travou os avisos de 16/12). Segurado há menos de
  // 20 h fica de fora; depois volta, mas atrás dos outros.
  const retidoEm = (tel: string) => Number(getSetting('aviso_golpe_retido:' + dig(tel).slice(-8)) || 0);
  const HORAS_RETIDO = 20;
  const filaOrdenada = fila.map((f, i) => ({ f, i, r: retidoEm(f.tel) })).sort((a, b) => (a.r ? 1 : 0) - (b.r ? 1 : 0) || a.r - b.r || a.i - b.i).map(x => x.f);
  const vistos = new Set<string>();
  let tentativas = 0, naVez = 0, segurados = 0;
  for (const f of filaOrdenada) {
    const chave = dig(f.tel).slice(-8); if (vistos.has(chave)) continue; vistos.add(chave);
    if (Date.now() - retidoEm(f.tel) < HORAS_RETIDO * 3600 * 1000) { segurados++; continue; }
    const tirarDaFila = () => db().prepare('DELETE FROM aviso_golpe_fila WHERE phone = ?').run(f.tel);
    try {
      if (descadastrado(f.tel)) { tirarDaFila(); continue; }
      if (!devido(f.tel, cfg, agora).devido) { tirarDaFila(); continue; }
      naVez++;
      if (++tentativas > 5) break; // nunca gasta a rodada inteira tentando (cada tentativa pode custar IA)
      const nome = f.nome || await nomeDe(f.tel);
      const indice = livres.length ? livres[Math.floor(Math.random() * livres.length)] : undefined;
      const { texto, falta } = await montarTexto(cfg, nome, indice);
      if (falta) return { status: 'sem_link' };
      const registroTexto = [texto, descMidia(cfg.midia)].filter(Boolean).join('\n') || '[aviso de golpe]';
      const r = await enviarProativo(f.tel, registroTexto, {
        prioridade: 'posvenda', tipo: 'aviso_golpe', grupo: 'cliente_ativo', linha: cfg.linha, permitirRepetido: cfg.permitirRepetido, soIdentico: true,
        enviar: () => envioCompleto(f.tel, texto, cfg.midia),
      });
      if (r.status === 'enviado' || r.status === 'na_fila') {
        registrar(f.tel, f.origem, r.status, texto, cfg.midia); aposEnvio(f.tel, texto, cfg.midia); tirarDaFila();
        console.log(`[aviso-golpe] enviado para ${f.tel} (${f.origem}) — ${temLink(texto) ? 'com o link do grupo' : 'SEM o link do grupo'}`);
        return { status: r.status, phone: f.tel };
      }
      if (['freio', 'limite', 'aguardando_intervalo', 'fora_da_janela'].includes(r.status)) return { status: r.status, detalhe: r.motivo };
      if (r.status === 'linha') { console.log(`[aviso-golpe] ${f.tel}: ${r.motivo}`); continue; }
      if (r.status === 'duplicado_no_dia') return { status: 'versoes_esgotadas' };
      if (r.status === 'retido' || r.status === 'apos_wesley') {
        setSetting('aviso_golpe_retido:' + chave, String(Date.now()));
        console.log(`[aviso-golpe] ${f.tel}: ${r.status === 'apos_wesley' ? 'o Dr. Wesley está conversando com ele agora' : 'segurado pela leitura do caso'} — vai para o fim da fila`);
        continue;
      }
      if (r.status === 'descadastrado') { tirarDaFila(); continue; }
      return { status: r.status, detalhe: r.motivo };
    } catch (e) { console.error('[aviso-golpe]', f.tel, (e as Error).message); }
  }
  return { status: 'nada', detalhe: [naVez ? naVez + ' na vez, sem conseguir enviar' : '', segurados ? segurados + ' segurado(s) pela leitura do caso, no fim da fila' : ''].filter(Boolean).join('; ') };
}

// ── Para a tela ──
export async function situacaoGeral() {
  const cfg = config();
  const agora = Math.floor(Date.now() / 1000);
  const fila = db().prepare('SELECT phone, devido_em, origem FROM aviso_golpe_fila ORDER BY devido_em').all() as any[];
  const pub = await contatosDoPublico(cfg).catch(() => []);
  const lista: Array<{ tel: string; nome: string | null; origem: string; situacao: string; quando: number | null }> = [];
  const vistos = new Set<string>();
  const add = (tel: string, nome: string | null, origem: string, devidoEm?: number) => {
    const ch = dig(tel).slice(-8); if (vistos.has(ch)) return; vistos.add(ch);
    const d = devido(tel, cfg, agora);
    const situacao = d.devido ? (devidoEm && devidoEm > agora ? 'agendado' : 'na vez de receber') : cfg.periodicidade ? 'recebe de novo depois' : 'já recebeu';
    lista.push({ tel: dig(tel), nome, origem, situacao, quando: d.devido ? (devidoEm ? devidoEm * 1000 : null) : d.proximo ? d.proximo * 1000 : d.ultimo ? d.ultimo * 1000 : null });
  };
  for (const f of fila) add(f.phone, null, f.origem || 'andamento', f.devido_em);
  for (const n of cfg.numeros) add(n, null, 'numero');
  for (const c of pub) add(c.tel, c.nome, 'etiqueta');
  const ultimos = (db().prepare('SELECT phone, origem, status, texto, midia, enviado_em FROM aviso_golpe_envios ORDER BY id DESC LIMIT 30').all() as any[]).map(u => ({ ...u, link: temLink(u.texto) }));
  const totalEnviados = (db().prepare("SELECT COUNT(DISTINCT phone) n FROM aviso_golpe_envios WHERE status IN ('enviado','na_fila','manual')").get() as any).n
    + (db().prepare("SELECT COUNT(DISTINCT phone) n FROM tipos_enviados WHERE tipo = 'convite_grupo_golpe' AND phone NOT IN (SELECT phone FROM aviso_golpe_envios)").get() as any).n;
  const naVez = lista.filter(l => l.situacao === 'na vez de receber').length;
  return { lista: lista.slice(0, 400), total: lista.length, naVez, ultimos, totalEnviados, enviadosHoje: enviadosHoje() };
}

/** Avisos que a tela mostra (nunca impedem nada). */
export async function alertas(cfg: ConfigAviso): Promise<string[]> {
  const a: string[] = [];
  const link = await linkDoGrupo();
  if (cfg.textos.some(t => /\{link\}/i.test(t)) && !link) a.push('O texto usa {link}, mas o link do grupo não está cadastrado (tela Follow-up → Links). Enquanto isso, nada sai.');
  if (cfg.textos.length && link && !cfg.textos.some(t => /\{link\}/i.test(t) || t.includes(link.replace(/^https:\/\//, '')))) a.push('Nenhuma versão do texto tem {link}: a mensagem vai sem o link do grupo.');
  if (!cfg.textos.length && !(cfg.midia.tipo && cfg.midia.arquivo)) a.push('Não há texto nem mídia: nada será enviado.');
  if (cfg.midia.tipo === 'video' && cfg.midia.semSom) a.push('O vídeo salvo não tem som (o arquivo não tem faixa de áudio): ele chega mudo. Envie outro vídeo com som.');
  if (!cfg.gatilhoAndamento && !cfg.etiquetas.length && !cfg.numeros.length) a.push('Nenhum público escolhido: só sai o que o senhor mandar pelo botão "Enviar agora".');
  if (cfg.modoTexto === 'fixo' && !cfg.permitirRepetido && cfg.limiteDia > cfg.textos.length && (cfg.etiquetas.length || cfg.numeros.length))
    a.push(`O mesmo texto exato não sai para dois contatos no mesmo dia (texto parecido pode). Se o texto não usa {nome}, com ${cfg.textos.length} versão(ões) saem no máximo ${cfg.textos.length} por dia. Use {nome} ou mais versões para chegar ao limite de ${cfg.limiteDia}.`);
  if (cfg.permitirRepetido) a.push('O mesmo texto pode sair para vários contatos no mesmo dia. Envio em massa de texto igual aumenta o risco de o WhatsApp bloquear o número.');
  if (cfg.linha === 'iara') { try { const l = await import('../config/linhas'); if (l.regrasDeLinhaLigadas() && !l.linhaIaraAtiva()) a.push('O número de saída escolhido é o da Iara, que ainda não está ligado: nada sai enquanto isso.'); } catch { /* sem regras */ } }
  try {
    const { consumoHoje } = await import('../vendas/disparo');
    const c = consumoHoje();
    if (cfg.limiteDia > c.limite) a.push(`O limite geral de envios automáticos do dia é ${c.limite} (tela Follow-up → Proteção do número), somando follow-ups e avisos. O aviso de golpe não passa disso.`);
    if (c.freio) a.push('O freio de proteção está acionado (tela Follow-up): nenhum envio automático sai até ser solto.');
  } catch { /* sem dados */ }
  const { sistemaPausado, modoCalibragem } = await import('../responder/send');
  if (sistemaPausado()) a.push('O Atendimento está Pausado: nada é enviado.');
  else if (modoCalibragem()) a.push('O Atendimento está em Só treino: os envios ficam retidos para calibragem.');
  return a;
}

/** Botão "Enviar agora": ordem do Dr. Wesley. Fura o limite do dia e a periodicidade; só avisa antes. */
export async function enviarAgora(phone: string, forcar: boolean, quem: string): Promise<{ ok?: boolean; confirmar?: string; erro?: string; status?: string }> {
  const p = dig(phone);
  if (p.length < 10) return { erro: 'Número inválido.' };
  const cfg = config();
  if (!forcar) {
    const avisos: string[] = [];
    const ult = ultimoEnvio(p);
    if (ult) avisos.push('este contato já recebeu o aviso em ' + new Date(ult * 1000).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }));
    if ((await import('../vendas/disparo')).descadastrado(p)) avisos.push('ele pediu para não receber mensagens automáticas');
    if (avisos.length) return { confirmar: 'Atenção: ' + avisos.join('; ') + '. Enviar mesmo assim?' };
  }
  const { sistemaPausado } = await import('../responder/send');
  if (sistemaPausado()) return { erro: 'O Atendimento está Pausado: o WhatsApp não envia nada enquanto isso. Tire da pausa e tente de novo.' };
  const { texto, falta } = await montarTexto(cfg, await nomeDe(p));
  if (falta) return { erro: 'Não enviado: ' + falta + '.' };
  if (!texto && !(cfg.midia.tipo && cfg.midia.arquivo)) return { erro: 'Não há texto nem mídia para enviar.' };
  if (cfg.linha) { try { await (await import('../config/linhas')).bloqueioDeLinha(p, 'aviso_golpe', 'cliente_ativo', cfg.linha); } catch { /* segue */ } }
  const r = await envioCompleto(p, texto, cfg.midia);
  if (r.status === 'enviado' || r.status === 'na_fila') { registrar(p, 'manual:' + quem, 'manual', texto, cfg.midia); aposEnvio(p, texto, cfg.midia); db().prepare('DELETE FROM aviso_golpe_fila WHERE phone = ?').run(p); return { ok: true, status: r.status }; }
  return { erro: r.status === 'calibragem' ? 'O Atendimento está em Só treino: a mensagem ficou retida para calibragem.' : 'Não saiu (' + r.status + ').' };
}

/** Botão "Mandar um teste para mim": vai para o número do Dr. Wesley, não conta para ninguém. */
export async function testeParaMim(indice?: number): Promise<{ ok?: boolean; erro?: string; texto?: string }> {
  const cfg = config();
  const PH = (await import('../config/ajustes')).numero('wesley');
  if (!PH) return { erro: 'O número do Dr. Wesley não está cadastrado em Ajustes.' };
  const { texto, falta } = await montarTexto(cfg, 'Wesley', indice);
  if (falta) return { erro: 'Não enviado: ' + falta + '.' };
  const r = await envioCompleto(PH, texto ? '🧪 TESTE do aviso de golpe (só o senhor recebe):\n\n' + texto : '', cfg.midia, { interno: true });
  if (r.status === 'enviado' || r.status === 'na_fila') return { ok: true, texto };
  return { erro: 'Não saiu (' + r.status + ').' };
}

