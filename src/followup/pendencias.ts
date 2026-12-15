// Pendências com um contato (8/12): "estou esperando o João mandar a matrícula".
// Não depende de etiqueta: nasce no cartão do contato (ou de uma sugestão da Iara), vale para aquela
// pessoa e repete até resolver. A Iara redige cada lembrete a partir do ASSUNTO escrito pelo Dr. Wesley.
// Quando o contato responde ou manda arquivo: a pendência PAUSA, a Iara confirma com ele se era
// aquilo e o Dr. Wesley decide (resolvido ou continuar). No máximo de lembretes: encerra e vira tarefa.
import { getDb, savePendingApproval, saveMessage } from '../memory/db';
import { criarMensagem } from '../ia';
import { fichaDoCRM, registrarNaFicha } from '../integrations/crm';
import { enviarProativo, descadastrado } from '../vendas/disparo';
import { modoCalibragem, sistemaPausado } from '../responder/send';
import { bloqueioDeLinha } from '../config/linhas';

export const TIPOS_PENDENCIA: Record<string, string> = { documento: 'Documento', resposta: 'Resposta', prazo: 'Prazo', informacao: 'Informação', outro: 'Outro' };
export const CADA: number[] = [2, 7, 15, 30];
let pronto = false;
function db() {
  const d = getDb();
  if (!pronto) {
    d.exec(`CREATE TABLE IF NOT EXISTS fu_pendencias (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, tipo TEXT DEFAULT 'outro', assunto TEXT NOT NULL, cada INTEGER DEFAULT 2, maximo INTEGER DEFAULT 3,
      inicio INTEGER NOT NULL, linha TEXT DEFAULT 'principal', aprovar INTEGER DEFAULT 0, status TEXT DEFAULT 'ativa', enviados INTEGER DEFAULT 0, ultimo_envio INTEGER, motivo TEXT, origem TEXT, quem TEXT, criado_em INTEGER DEFAULT (unixepoch()));
      CREATE INDEX IF NOT EXISTS fu_pend_phone ON fu_pendencias(phone, status);`);
    pronto = true;
  }
  return d;
}
const dig = (p: string) => String(p || '').replace(/@.*/, '').replace(/\D/g, '');
function variantes(tel: string): string[] { const t = dig(tel), v = [t]; if (t.length === 13) v.push(t.slice(0, 4) + t.slice(5)); if (t.length === 12) v.push(t.slice(0, 4) + '9' + t.slice(4)); return v; }
const emLista = (v: string[]) => v.map(() => '?').join(',');
function conversa(tel: string) { const v = variantes(tel); return db().prepare(`SELECT role, body, created_at FROM messages WHERE phone IN (${emLista(v)}) ORDER BY created_at`).all(...v) as any[]; }
function nomeDe(tel: string): string | null { const v = variantes(tel); const s = db().prepare(`SELECT name FROM sessions WHERE phone IN (${emLista(v)}) AND name IS NOT NULL LIMIT 1`).get(...v) as any; return s?.name && /[a-zà-ú]/i.test(s.name) ? s.name : null; }

export function criar(b: any, quem: string, status: 'ativa' | 'sugerida' = 'ativa') {
  const phone = dig(b.phone), assunto = String(b.assunto || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (phone.length < 10) return { erro: 'Contato inválido.' };
  if (assunto.length < 4) return { erro: 'Escreva o que o senhor está esperando deste contato.' };
  // Começa às 8h (horário de São Paulo) do dia escolhido; 0 = já
  const emDias = Math.max(0, Math.min(60, Number(b.comecarEmDias ?? 1)));
  const agoraSP = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' })), alvoSP = new Date(agoraSP);
  alvoSP.setDate(alvoSP.getDate() + emDias); alvoSP.setHours(8, 0, 0, 0);
  const inicio = Math.floor(Date.now() / 1000) + (emDias === 0 ? 0 : Math.max(0, Math.round((alvoSP.getTime() - agoraSP.getTime()) / 1000)));
  const r = db().prepare('INSERT INTO fu_pendencias (phone, tipo, assunto, cada, maximo, inicio, linha, aprovar, status, origem, quem) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(phone, TIPOS_PENDENCIA[b.tipo] ? b.tipo : 'outro', assunto, CADA.includes(Number(b.cada)) ? Number(b.cada) : 2, Math.max(1, Math.min(10, Number(b.maximo) || 3)), inicio, b.linha === 'iara' ? 'iara' : 'principal', b.aprovar === true ? 1 : 0, status, String(b.origem || 'manual').slice(0, 300), quem);
  return { ok: true, id: Number(r.lastInsertRowid) };
}
export function editar(id: number, b: any) {
  const p = db().prepare('SELECT * FROM fu_pendencias WHERE id = ?').get(id) as any; if (!p) return { erro: 'Pendência não encontrada.' };
  const v = { assunto: typeof b.assunto === 'string' && b.assunto.trim().length >= 4 ? b.assunto.trim().slice(0, 300) : p.assunto, tipo: TIPOS_PENDENCIA[b.tipo] ? b.tipo : p.tipo, cada: CADA.includes(Number(b.cada)) ? Number(b.cada) : p.cada,
    maximo: b.maximo ? Math.max(1, Math.min(10, Number(b.maximo))) : p.maximo, linha: b.linha === 'iara' ? 'iara' : b.linha === 'principal' ? 'principal' : p.linha, aprovar: typeof b.aprovar === 'boolean' ? (b.aprovar ? 1 : 0) : p.aprovar };
  db().prepare('UPDATE fu_pendencias SET assunto = ?, tipo = ?, cada = ?, maximo = ?, linha = ?, aprovar = ? WHERE id = ?').run(v.assunto, v.tipo, v.cada, v.maximo, v.linha, v.aprovar, id);
  return { ok: true };
}
// resolver | continuar (volta a lembrar a partir de agora + intervalo) | pausar | cancelar | aceitar (sugestão vira pendência)
export function acao(id: number, a: string) {
  const d = db(), p = d.prepare('SELECT * FROM fu_pendencias WHERE id = ?').get(id) as any; if (!p) return { erro: 'Pendência não encontrada.' };
  const agora = Math.floor(Date.now() / 1000);
  if (a === 'resolver') d.prepare("UPDATE fu_pendencias SET status = 'resolvida', motivo = 'Marcada como resolvida' WHERE id = ?").run(id);
  else if (a === 'continuar') d.prepare("UPDATE fu_pendencias SET status = 'ativa', motivo = NULL, ultimo_envio = ? WHERE id = ?").run(agora, id);
  else if (a === 'pausar') d.prepare("UPDATE fu_pendencias SET status = 'pausada', motivo = 'Pausada à mão' WHERE id = ?").run(id);
  else if (a === 'cancelar') d.prepare("UPDATE fu_pendencias SET status = 'cancelada' WHERE id = ?").run(id);
  else if (a === 'aceitar') d.prepare("UPDATE fu_pendencias SET status = 'ativa', inicio = ? WHERE id = ? AND status = 'sugerida'").run(agora + p.cada * 86400, id);
  else return { erro: 'Ação inválida.' };
  return { ok: true };
}
export function listar(filtro?: { phone?: string }) {
  const d = db();
  const linhas = filtro?.phone
    ? d.prepare(`SELECT * FROM fu_pendencias WHERE phone IN (${emLista(variantes(filtro.phone))}) AND status IN ('ativa','pausada','sugerida') ORDER BY id DESC`).all(...variantes(filtro.phone)) as any[]
    : d.prepare("SELECT * FROM fu_pendencias WHERE status IN ('ativa','pausada','sugerida') OR (status IN ('resolvida','esgotada') AND criado_em > unixepoch() - 7 * 86400) ORDER BY CASE status WHEN 'sugerida' THEN 0 WHEN 'pausada' THEN 1 WHEN 'ativa' THEN 2 ELSE 3 END, id DESC LIMIT 300").all() as any[];
  return linhas.map(p => ({ ...p, aprovar: !!p.aprovar, nome: nomeDe(p.phone), proximo: p.status === 'ativa' ? (p.ultimo_envio ? p.ultimo_envio + p.cada * 86400 : p.inicio) * 1000 : null, tipoNome: TIPOS_PENDENCIA[p.tipo] || p.tipo }));
}

async function escrever(p: any, msgs: any[]): Promise<string | null> {
  const ficha: any = await fichaDoCRM(p.phone).catch(() => null);
  const n = p.enviados + 1;
  const pedido = `Escreva UMA mensagem de WhatsApp da Iara (secretária virtual do escritório do Dr. Wesley Veiga, advogado em Campo Mourão) para este contato.
O Dr. Wesley está esperando dele: ${p.assunto}
Tipo de pendência: ${TIPOS_PENDENCIA[p.tipo] || 'Outro'}${p.tipo === 'documento' ? ' (lembre que pode mandar foto ou PDF por aqui mesmo)' : p.tipo === 'prazo' ? ' (lembre o prazo sem alarmar e sem inventar data)' : ''}.
Este é o ${n}º lembrete de no máximo ${p.maximo}. ${n === 1 ? 'Seja leve: é só um lembrete.' : n >= p.maximo ? 'É o último: diga com educação que o caso depende disso e pergunte se há alguma dificuldade em que o escritório possa ajudar.' : 'Não repita as palavras dos lembretes anteriores; pergunte se há alguma dificuldade.'}
Fale em nome do Dr. Wesley; nunca como se fosse ele. Use o que a conversa mostra (o que já foi pedido, o que ele disse).
Proibido: tom de cobrança dura, ameaça, prometer resultado, link, inventar fato, prazo, número de processo ou valor.
Curta (2 a 4 linhas). Português simples.
Nome: ${nomeDe(p.phone) || ficha?.nome || 'desconhecido (cumprimente sem nome)'}
Conversa (mais recente no fim):
${msgs.slice(-20).map(x => (x.role === 'client' ? 'Contato' : 'Escritório') + ': ' + String(x.body || '').slice(0, 300)).join('\n') || '(sem conversa registrada)'}
Responda SOMENTE com o texto da mensagem.`;
  const r = await criarMensagem('rapido', { max_tokens: 350, essencial: false, messages: [{ role: 'user', content: pedido }] });
  const b = r.content[0]; const t = b && b.type === 'text' ? b.text.trim().replace(/^"+|"+$/g, '') : '';
  return t || null;
}
export async function previa(b: any): Promise<{ texto?: string; erro?: string }> {
  const phone = dig(b.phone); if (String(b.assunto || '').trim().length < 4) return { erro: 'Escreva o que o senhor está esperando.' };
  const t = await escrever({ phone, assunto: String(b.assunto).trim(), tipo: b.tipo, enviados: 0, maximo: Number(b.maximo) || 3 }, conversa(phone));
  return t ? { texto: t } : { erro: 'A Iara não conseguiu escrever agora.' };
}

// Um lembrete por rodada
export async function rodarPendencias(): Promise<{ status: string; id?: number; phone?: string }> {
  if (sistemaPausado()) return { status: 'pausado' };
  const h = Number(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false }));
  if (h < 8 || h >= 20) return { status: 'fora_da_janela' };
  const d = db(), agora = Math.floor(Date.now() / 1000);
  for (const p of d.prepare("SELECT * FROM fu_pendencias WHERE status = 'ativa' ORDER BY COALESCE(ultimo_envio, inicio)").all() as any[]) {
    try {
      if (descadastrado(p.phone)) { d.prepare("UPDATE fu_pendencias SET status = 'cancelada', motivo = 'O contato pediu para não receber mensagens' WHERE id = ?").run(p.id); continue; }
      if (agora < (p.ultimo_envio ? p.ultimo_envio + p.cada * 86400 : p.inicio)) continue;
      if (p.enviados >= p.maximo) {
        d.prepare("UPDATE fu_pendencias SET status = 'esgotada', motivo = 'Atingiu o máximo de lembretes sem resposta' WHERE id = ?").run(p.id);
        registrarNaFicha(p.phone, { tipo: 'tarefa', tarefa: { tipo: 'pendencia_esgotada', titulo: 'Pendência sem resposta: ' + p.assunto.slice(0, 80), prazoDiasUteis: 1, detalhe: 'A Iara lembrou ' + p.enviados + ' vez(es) e o contato não respondeu.' } }).catch(() => {});
        continue;
      }
      const msgs = conversa(p.phone), ult = msgs[msgs.length - 1];
      // Rede de segurança: se ele falou depois do último lembrete e o aviso de chegada não pegou, pausa aqui
      if (ult && ult.role === 'client' && ult.created_at > (p.ultimo_envio || p.criado_em)) { pausarPorResposta(p, false); continue; }
      if (await bloqueioDeLinha(p.phone, 'pendencia', null, p.linha)) continue;
      const texto = await escrever(p, msgs).catch(() => null);
      if (!texto) continue;
      // Escrito pela IA lendo a conversa: não passa de novo pela leitura do caso no envio (15/12)
      (await import('../responder/contexto')).registrarEscritoPeloContexto(p.phone, texto);
      const marcar = () => d.prepare('UPDATE fu_pendencias SET enviados = enviados + 1, ultimo_envio = ? WHERE id = ?').run(agora, p.id);
      if (p.aprovar || modoCalibragem()) {
        savePendingApproval(p.phone, texto, JSON.stringify({ funcao: 'pendencia', pendencia: p.id, regra: 'Pendência: ' + p.assunto.slice(0, 80) + ' — lembrete ' + (p.enviados + 1) + ' de ' + p.maximo, mensagemCliente: '' }));
        marcar(); return { status: 'rascunho', id: p.id, phone: p.phone };
      }
      const r = await enviarProativo(p.phone, texto, { prioridade: 'lead_ativo', tipo: 'pendencia', linha: p.linha });
      if (r.status === 'enviado' || r.status === 'na_fila') { saveMessage(p.phone, 'iara', (r as any).texto || texto); marcar(); return { status: r.status, id: p.id, phone: p.phone }; }
      if (['freio', 'limite', 'aguardando_intervalo', 'fora_da_janela'].includes(r.status)) return { status: r.status };
    } catch (e) { console.error('[pendencias]', p.phone, (e as Error).message); }
  }
  return { status: 'nada' };
}
function pausarPorResposta(p: any, arquivo: boolean) {
  db().prepare("UPDATE fu_pendencias SET status = 'pausada', motivo = ? WHERE id = ?").run(arquivo ? 'O contato mandou um arquivo: confirme se é o que faltava' : 'O contato respondeu: confirme se resolveu', p.id);
  registrarNaFicha(p.phone, { tipo: 'tarefa', tarefa: { tipo: 'pendencia_resposta', titulo: (arquivo ? 'Chegou arquivo' : 'Chegou resposta') + ' sobre: ' + p.assunto.slice(0, 70), prazoDiasUteis: 1,
    detalhe: 'A pendência foi pausada e a Iara vai confirmar com o contato se é o que faltava. Na tela Follow-up, marque "Resolvida" ou "Continuar lembrando".' } }).catch(() => {});
}
// Chegou mensagem do contato: pausa a pendência e devolve a instrução para a resposta da Iara
export function aoReceber(phone: string, temArquivo: boolean): string | null {
  try {
    const v = variantes(phone);
    const ps = db().prepare(`SELECT * FROM fu_pendencias WHERE phone IN (${emLista(v)}) AND status = 'ativa'`).all(...v) as any[];
    ps.forEach(p => pausarPorResposta(p, temArquivo));
    return instrucao(phone);
  } catch (e) { console.error('[pendencias] aoReceber:', (e as Error).message); return null; }
}
// Enquanto a pendência está pausada à espera da confirmação, a resposta da Iara pergunta se era aquilo
export function instrucao(phone: string): string | null {
  try {
    const v = variantes(phone);
    const p = db().prepare(`SELECT * FROM fu_pendencias WHERE phone IN (${emLista(v)}) AND status = 'pausada' AND motivo LIKE 'O contato%' ORDER BY id DESC LIMIT 1`).get(...v) as any;
    if (!p) return null;
    return `PENDÊNCIA EM ABERTO COM ESTE CONTATO: o Dr. Wesley estava esperando dele "${p.assunto}". Na sua resposta, agradeça o retorno e PERGUNTE, de forma simples, se o que ele acabou de mandar ou dizer é isso que faltava. Não diga que está resolvido: quem confirma é o Dr. Wesley.`;
  } catch { return null; }
}

// Sugestão automática: o Dr. Wesley escreveu algo como "me manda a matrícula" / "fico no aguardo"
const GATILHO = /\b(me (manda|mande|envia|envie|encaminha|encaminhe|passa|passe|retorna|retorne|avisa|avise|confirma|confirme)|fico (no|em) aguardo|aguardo (o|a|os|as|seu|sua|retorno|envio)|preciso (que|d[aeo]s?)|(consegue|pode|poderia) (me )?(mandar|enviar|encaminhar|passar|providenciar|ver|verificar|confirmar)|n[aã]o esque[cç]a|assim que (tiver|puder|conseguir)|falta(m)? (o|a|os|as|s[oó]) )/i;
const ultimaSugestao = new Map<string, number>();
export async function sugerirDe(phone: string, textoDoWesley: string): Promise<void> {
  try {
    const p = dig(phone), t = String(textoDoWesley || '');
    if (p.length < 12 || t.length < 12 || t.length > 1500 || !GATILHO.test(t.normalize('NFC'))) return;
    if (Date.now() - (ultimaSugestao.get(p) || 0) < 6 * 3600000) return;
    const v = variantes(p);
    if (db().prepare(`SELECT 1 FROM fu_pendencias WHERE phone IN (${emLista(v)}) AND status IN ('ativa','pausada','sugerida') LIMIT 1`).get(...v)) return;
    ultimaSugestao.set(p, Date.now());
    const msgs = conversa(p).slice(-8).map(x => (x.role === 'client' ? 'Contato' : 'Escritório') + ': ' + String(x.body || '').slice(0, 250)).join('\n');
    const r = await criarMensagem('rapido', { max_tokens: 150, essencial: false, messages: [{ role: 'user', content:
      `Um advogado escreveu a mensagem abaixo a um contato no WhatsApp. Ele ficou ESPERANDO o contato fazer ou mandar alguma coisa?
Responda SOMENTE JSON: {"pendencia": true|false, "tipo": "documento"|"resposta"|"prazo"|"informacao"|"outro", "assunto": "o que o contato precisa mandar ou fazer, em até 12 palavras, começando por um verbo no infinitivo"}
"pendencia" é true só se houver um pedido claro e concreto ao contato (mandar documento, dar uma resposta, passar um dado, cumprir algo até uma data). Cumprimento, agradecimento, explicação ou promessa do próprio advogado: false.
Conversa recente:
${msgs}
MENSAGEM DO ADVOGADO: ${t.slice(0, 800)}` }] });
    const b = r.content[0]; const j = JSON.parse(((b && b.type === 'text' ? b.text : '').match(/\{[\s\S]*\}/) || ['{}'])[0]);
    if (j.pendencia !== true || String(j.assunto || '').trim().length < 4) return;
    criar({ phone: p, tipo: j.tipo, assunto: j.assunto, origem: 'Sugerida pela Iara a partir de: "' + t.slice(0, 200) + '"' }, 'Iara', 'sugerida');
  } catch (e) { console.error('[pendencias] sugestão:', (e as Error).message); }
}
