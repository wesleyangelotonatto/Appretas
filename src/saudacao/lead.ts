// Saudação de lead novo (Central da Iara → Saudação). Pedido do Dr. Wesley em 30/12: o texto passa a ser editável no
// painel e pode ser trocado por um áudio gravado por ele; depois do áudio, a entrevista continua escrita.
// Na conversa, a saudação em áudio é gravada como MARCA_AUDIO + o que o áudio diz. Quem transforma isso em áudio é o
// ponto único de envio (postarTexto, em responder/send.ts): fila de reenvio, aprovação e treino funcionam igual ao texto.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getSetting, setSetting } from '../memory/db';

// Texto escolhido pelo Dr. Wesley em 22/12; vale enquanto ele não escrever outro no painel
export const TEXTO_PADRAO = 'Opa, tudo tranquilo? Aqui é do escritório do Dr. Wesley. Teve Proagro ou Seguro negado? Se preferir, pode mandar um áudio explicando 👍';
export const MARCA_AUDIO = '[Áudio de saudação do escritório]';

export interface AudioSaudacao { arquivo: string; bytes: number; segundos: number; transcricao: string; em: number }
export interface ConfigSaudacao { formato: 'texto' | 'audio'; texto: string; audio: AudioSaudacao | null; textosUsados: string[] }

export function configSaudacao(): ConfigSaudacao {
  let c: any = {};
  try { c = JSON.parse(getSetting('saudacao_lead') || '{}') || {}; } catch { /* padrão */ }
  const a = c.audio;
  return {
    formato: c.formato === 'audio' ? 'audio' : 'texto',
    texto: String(c.texto || '').trim() || TEXTO_PADRAO,
    audio: a && /^saudacao-[a-f0-9]{24}\.mp3$/.test(String(a.arquivo)) ? { arquivo: a.arquivo, bytes: Number(a.bytes) || 0, segundos: Number(a.segundos) || 0, transcricao: String(a.transcricao || ''), em: Number(a.em) || 0 } : null,
    textosUsados: Array.isArray(c.textosUsados) ? c.textosUsados.map(String) : [],
  };
}
function gravar(c: ConfigSaudacao) { setSetting('saudacao_lead', JSON.stringify(c)); }

export function salvarSaudacao(p: { formato?: unknown; texto?: unknown; transcricao?: unknown }): ConfigSaudacao {
  const c = configSaudacao();
  if (p.formato === 'texto' || p.formato === 'audio') c.formato = p.formato;
  if (typeof p.texto === 'string') {
    const novo = p.texto.trim().slice(0, 1500) || TEXTO_PADRAO;
    // Os textos antigos continuam reconhecidos: a trava de 1 vez por contato e o follow-up do anúncio dependem disso
    if (novo !== c.texto) c.textosUsados = [c.texto, ...c.textosUsados.filter(t => t !== c.texto && t !== novo)].slice(0, 30);
    c.texto = novo;
  }
  if (typeof p.transcricao === 'string' && c.audio) c.audio.transcricao = p.transcricao.trim().slice(0, 3000);
  gravar(c);
  return c;
}

// ── Áudio: guardado no volume, junto do banco ──
function pasta(): string {
  const dir = path.join(path.dirname(process.env.DATABASE_URL || './data/iara.db'), 'midia');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
export function caminhoDoAudio(): string | null {
  const a = configSaudacao().audio;
  if (!a) return null;
  const p = path.join(pasta(), a.arquivo);
  return fs.existsSync(p) ? p : null;
}
const apagar = (p: string) => { try { fs.unlinkSync(p); } catch { /* já não existia */ } };

/** Converte, transcreve e só então troca o áudio em uso: se a conversão falhar, o anterior continua valendo. */
export async function guardarAudio(buf: Buffer): Promise<{ ok?: boolean; erro?: string }> {
  if (!buf.length) return { erro: 'O áudio chegou vazio. Grave de novo.' };
  const nome = 'saudacao-' + crypto.randomBytes(12).toString('hex');
  const entrada = path.join(pasta(), nome + '.original'), saida = path.join(pasta(), nome + '.mp3');
  fs.writeFileSync(entrada, buf);
  const { converterParaWhatsapp } = await import('../aviso/golpe');
  const r = await converterParaWhatsapp(entrada, saida, 'audio').finally(() => apagar(entrada));
  if (!r.ok) { console.error('[saudacao] conversão do áudio falhou:', r.erro); return { erro: 'Não consegui preparar esse áudio para o WhatsApp. Grave de novo ou escolha outro arquivo.' }; }
  const mp3 = fs.readFileSync(saida);
  let transcricao = '';
  try {
    const t = (await (await import('../classifier/groq')).transcreverComHash(undefined, mp3.toString('base64'))).texto.trim();
    if (!/^\[Áudio recebido/.test(t)) transcricao = t;
  } catch (e) { console.error('[saudacao] transcrição:', (e as Error).message); }
  const antigo = caminhoDoAudio();
  const c = configSaudacao();
  c.audio = { arquivo: nome + '.mp3', bytes: mp3.length, segundos: segundosDoMp3(mp3.length), transcricao, em: Date.now() };
  gravar(c);
  if (antigo) apagar(antigo);
  return { ok: true };
}
export function removerAudio() {
  const antigo = caminhoDoAudio();
  const c = configSaudacao();
  c.audio = null; c.formato = 'texto';
  gravar(c);
  if (antigo) apagar(antigo);
}
/** Duração do MP3 que o sistema gera (96 kbps constantes, ver converterParaWhatsapp). */
export const segundosDoMp3 = (bytes: number) => Math.round(bytes * 8 / 96000);

// ── O que vai para o lead ──
export const ehSaudacaoEmAudio = (t: string | null | undefined) => String(t || '').startsWith(MARCA_AUDIO);
export function corpoDoAudio(): string { return (MARCA_AUDIO + ' ' + (configSaudacao().audio?.transcricao || '')).trim(); }
/** Áudio, se for o formato escolhido e o arquivo existir; senão, o texto. O lead nunca fica sem saudação. */
export function saudacaoAtual(): string {
  const c = configSaudacao();
  return c.formato === 'audio' && caminhoDoAudio() ? corpoDoAudio() : c.texto;
}

const norm = (t: string) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
/** É uma saudação de lead (áudio, texto atual ou algum que já foi usado)? */
export function ehSaudacaoConfigurada(texto: string | null | undefined): boolean {
  if (ehSaudacaoEmAudio(texto)) return true;
  const t = norm(String(texto || ''));
  if (!t) return false;
  try {
    const c = configSaudacao();
    return [c.texto, ...c.textosUsados].map(norm).some(s => s.length >= 25 ? t.includes(s) : t === s);
  } catch { return false; }
}

/** Avisos para a tela (o painel avisa, nunca impede). */
export function alertasSaudacao(c = configSaudacao()): string[] {
  const a: string[] = [];
  if (c.formato === 'audio' && !caminhoDoAudio()) a.push('O formato está em Áudio, mas não há áudio salvo: por enquanto os leads recebem o texto.');
  if (c.audio && !c.audio.transcricao) a.push('Não consegui transcrever o áudio. Escreva em "O que o áudio diz": é por ali que a Iara sabe o que o lead ouviu.');
  if (c.audio && /\b(bom dia|boa tarde|boa noite)\b/i.test(c.audio.transcricao)) a.push('O áudio fala "bom dia", "boa tarde" ou "boa noite", mas sai igual a qualquer hora. Um cumprimento como "Opa, tudo bem?" serve para o dia todo.');
  if (c.audio && c.audio.segundos > 60) a.push('O áudio passa de 1 minuto. Para o primeiro contato, os mais curtos costumam ser mais ouvidos.');
  return a;
}
