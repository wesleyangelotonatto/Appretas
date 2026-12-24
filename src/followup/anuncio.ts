// Follow-up do lead de anúncio que não respondeu (pedido do Dr. Wesley, 12/12).
// Quem clicou no anúncio (mensagem com ctwaContext), recebeu a abertura de lead (ABERTURA_LEAD) e não
// respondeu mais recebe 5 toques em 7 dias, com os textos FIXOS dele (sem IA), contados a partir do clique:
//   1) 2 h depois do clique; 2) na manhã do dia seguinte; 3) no 3º dia; 4) no 5º dia; 5) no 7º dia (último).
// Só sai das 08h às 20h (Brasília), todos os dias da semana. Se cair fora da janela, vai às 08h do dia seguinte.
// Desarma na hora (antes de qualquer envio a situação é conferida de novo) se: o contato responder qualquer
// coisa; o Dr. Wesley escrever ao contato; o contato pedir para não receber mensagens; a Iara for pausada neste
// contato; a triagem disser que não é lead; ou o CRM mostrar que o contato já andou no funil.
// Chaves: Atendimento Pausado = nada sai (fica armado); Vendas desligada = nada sai; Vendas em Treino ou
// "Só treino" = cada toque vira rascunho para aprovação (aprovou, sai). Interruptor próprio: setting fu_anuncio.
// 24 h depois do 5º toque, ainda sem resposta: no CRM vai para 02 descartado (motivo "Parou de responder") com as
// etiquetas Tráfego, a ADS do anúncio e "AGRO sem Processo" se ficou claro que é produtor.
import { getDb, getSetting, setSetting, getSession, savePendingApproval, saveMessage } from '../memory/db';
import { fichaDoCRM, registrarNaFicha } from '../integrations/crm';
import { enviarProativo, descadastrado } from '../vendas/disparo';
import { modoCalibragem, sistemaPausado } from '../responder/send';
import { ehAberturaDeLead } from '../recepcao';
import { comAberturaDoWesley, nomeParaChamar } from './abertura';

export const TEXTOS_ANUNCIO: string[] = [
  'Conseguiu ver minha mensagem??',
  'Bom dia! Só pra eu entender: você trabalha com lavoura ou criação? Se foi clique por engano, sem problema, é só me avisar.',
  'Muita gente que teve o seguro/Proagro negado e dívida rural que nem sabe que dá pra recorrer. Foi o seu caso? Aguardo sua resposta.',
  'Cada contato do anúncio é um investimento nosso pra ajudar produtores, por isso estou insistindo um pouquinho para falarmos, pois infelizmente o Facebook cobrou de mim pela sua mensagem. Se não for pra agora, só me responde se é produtor que eu entendo.',
  'Vou encerrar por aqui pra não incomodar. Salva o meu número: dúvidas sobre seguro, Proagro, dívida rural ou banco, pode chamar quando quiser, sem custo nenhum pela consulta.',
];
const TIPO = 'anuncio';
const H = 3600 * 1000, DIA = 24 * H, FUSO = 3 * H; // Brasília = UTC-3 (sem horário de verão desde 2019)
const INICIO = 8, FIM = 20;
const RE_ULTIMO = /vou encerrar por aqui pra n[aã]o incomodar/i;

export const anuncioLigado = () => getSetting('fu_anuncio') !== '0';
// Configuração editável na tela Follow-up (12/12): frases, limite por dia e quem recebe
export interface ConfigAnuncio { textos: string[]; limiteDia: number; publico: 'todos' | 'etiquetas'; etiquetas: string[]; naoEnviar: string[] }
export const PADRAO_ANUNCIO: ConfigAnuncio = { textos: TEXTOS_ANUNCIO, limiteDia: 30, publico: 'todos', etiquetas: [], naoEnviar: [] };
// 12/12: 10 por dia. De 19 a 22/12 o teto foi atingido todo dia e leads ficaram sem o 1º toque: 30 por dia (23/12).
export function configAnuncio(): ConfigAnuncio {
  let c: any = {}; try { c = JSON.parse(getSetting('fu_anuncio_config') || '{}') || {}; } catch { /* padrão */ }
  const textos = Array.isArray(c.textos) && c.textos.length === 5 && c.textos.every((t: any) => String(t || '').trim()) ? c.textos.map((t: any) => String(t).trim().slice(0, 1000)) : TEXTOS_ANUNCIO;
  const lim = Number(c.limiteDia);
  return { textos, limiteDia: Number.isInteger(lim) && lim >= 0 && lim <= 200 ? lim : PADRAO_ANUNCIO.limiteDia, publico: c.publico === 'etiquetas' ? 'etiquetas' : 'todos',
    etiquetas: (Array.isArray(c.etiquetas) ? c.etiquetas : []).map(String).filter(Boolean).slice(0, 30),
    naoEnviar: (Array.isArray(c.naoEnviar) ? c.naoEnviar : []).map((t: any) => String(t).replace(/\D/g, '')).filter((t: string) => t.length >= 10).slice(0, 500) };
}
/** Uma vez só: quem estava com o teto antigo (10) gravado passa a 30. Depois disso vale o que ele escolher na tela. */
export function migrarLimiteDoAnuncio(): boolean {
  if (getSetting('fu_anuncio_limite_30') === '1') return false;
  setSetting('fu_anuncio_limite_30', '1');
  if (configAnuncio().limiteDia !== 10) return false;
  salvarConfigAnuncio({ limiteDia: PADRAO_ANUNCIO.limiteDia });
  return true;
}
export function salvarConfigAnuncio(n: Partial<ConfigAnuncio>): ConfigAnuncio | { erro: string } {
  if (n.textos && (!Array.isArray(n.textos) || n.textos.length !== 5 || n.textos.some(t => !String(t || '').trim()))) return { erro: 'As 5 mensagens precisam ter texto.' };
  setSetting('fu_anuncio_config', JSON.stringify({ ...configAnuncio(), ...n }));
  return configAnuncio();
}
const naLista = (lista: string[], tel: string) => lista.some(x => x.slice(-10) === dig(tel).slice(-10) || x.slice(-8) === dig(tel).slice(-8));
const normEtq = (t: string) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
/** Quantas mensagens desta sequência saíram (ou foram para aprovação) hoje, no horário de Brasília */
export function feitosHojeAnuncio(agora = Date.now()): number {
  const ini = Math.floor(meiaNoiteSP(agora) / 1000);
  return (db().prepare("SELECT COUNT(*) n FROM fu_envios WHERE tipo = ? AND enviado_em >= ? AND status IN ('enviado','na_fila','aprovacao')").get(TIPO, ini) as any).n;
}
export const ligarAnuncio = (v: boolean) => setSetting('fu_anuncio', v ? '1' : '0');

// ── Horários (funções puras, em milissegundos) ──
const horaSP = (ms: number) => new Date(ms - FUSO).getUTCHours();
const meiaNoiteSP = (ms: number) => { const d = new Date(ms - FUSO); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + FUSO; };
/** Empurra para dentro da janela 08h–20h: antes das 08h → 08h do mesmo dia; das 20h em diante → 08h do dia seguinte. */
export function dentroDaJanela(ms: number): number {
  const h = horaSP(ms);
  if (h < INICIO) return meiaNoiteSP(ms) + INICIO * H;
  if (h >= FIM) return meiaNoiteSP(ms) + DIA + INICIO * H;
  return ms;
}
/**
 * Quando sai o toque `indice` (0 a 4). `anterior` = quando saiu (ou foi para aprovação) o toque anterior.
 * 1º: clique + 2 h, no mesmo dia (até 19h45 quando +2 h passaria das 20h). 2º: 09h do dia seguinte ao 1º. 3º/4º/5º: 3º, 5º e 7º dia depois do clique, no horário do
 * clique (entre 09h e 19h). Sempre pelo menos 20 h depois do toque anterior.
 */
export function horarioDoToque(indice: number, clique: number, anterior: number | null): number {
  let t: number;
  if (indice === 0) {
    // Pedido do Dr. Wesley (14/12): o 1º toque sai no MESMO dia do clique. Se +2 h passaria das 20h, sai às 19h45
    // (ou 10 min depois do clique, se ele clicou depois das 19h35). Clique depois disso: 08h do dia seguinte.
    t = clique + 2 * H;
    const limite = meiaNoiteSP(clique) + 19 * H + 45 * 60000;
    if (horaSP(clique) >= INICIO && t > limite) t = Math.max(limite, clique + 10 * 60000);
  }
  else if (indice === 1) t = meiaNoiteSP(anterior ?? clique) + DIA + 9 * H;
  else {
    const dias = [0, 0, 3, 5, 7][indice];
    const h = Math.min(19, Math.max(9, horaSP(clique)));
    t = meiaNoiteSP(clique) + dias * DIA + h * H;
  }
  if (indice > 0 && anterior != null) t = Math.max(t, anterior + 20 * H);
  return dentroDaJanela(t);
}

// ── Banco ──
let pronto = false;
function db() {
  const d = getDb();
  if (!pronto) {
    d.exec(`CREATE TABLE IF NOT EXISTS fu_anuncio (phone TEXT PRIMARY KEY, clique INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'ativo', motivo TEXT, atualizado INTEGER);
      CREATE TABLE IF NOT EXISTS fu_envios (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, tipo TEXT NOT NULL, indice INTEGER NOT NULL, base INTEGER NOT NULL, status TEXT, texto TEXT, enviado_em INTEGER DEFAULT (unixepoch()));`);
    pronto = true;
  }
  return d;
}
const dig = (p: string) => String(p || '').replace(/@.*/, '').replace(/\D/g, '');
function variantes(tel: string): string[] { const t = dig(tel), v = [t]; if (t.length === 13) v.push(t.slice(0, 4) + t.slice(5)); if (t.length === 12) v.push(t.slice(0, 4) + '9' + t.slice(4)); return v; }
const lista = (v: string[]) => v.map(() => '?').join(',');

/** Clique no anúncio (mensagem com ctwaContext): arma a sequência. Só o 1º clique conta. */
export function armarAnuncio(phone: string, agora = Date.now()) {
  try { db().prepare('INSERT OR IGNORE INTO fu_anuncio (phone, clique, status, atualizado) VALUES (?, ?, ?, ?)').run(dig(phone), agora, 'ativo', agora); }
  catch (e) { console.error('[fu-anuncio] armar:', (e as Error).message); }
}
function desarmar(phone: string, status: string, motivo: string) {
  db().prepare('UPDATE fu_anuncio SET status = ?, motivo = ?, atualizado = ? WHERE phone = ?').run(status, motivo.slice(0, 300), Date.now(), phone);
  if (status !== 'concluido') console.log(`[fu-anuncio] ${phone} desarmado: ${motivo}`);
}

// Produtor: o próprio contato disse algo de quem planta ou cria (o texto pronto do anúncio não basta)
const RE_PRODUTOR = /\b(sou (produtor|agricultor|pecuarista)|produtor rural|agricultor|planto|plantei|plantamos|plantava|colhi|colhemos|minha (lavoura|roca|safra|plantacao|propriedade)|meu (sitio|gado|rebanho)|crio (gado|porco|frango|vaca)|tenho (gado|vacas?|sitio|lavoura)|hectares?|alqueires?|perdi (a |minha )?(safra|lavoura|plantacao|colheita))\b/;
const norm = (t: string) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
export const pareceProdutor = (textos: string[]) => textos.some(t => RE_PRODUTOR.test(norm(t)));

interface Msg { phone?: string; role: string; body: string; created_at: number }
/** O que impede (ou encerra) a sequência, olhando a conversa. null = segue. */
export function motivoParaParar(msgs: Msg[], cliqueMs: number): { status: string; motivo: string } | null {
  const c = Math.floor(cliqueMs / 1000) - 120; // as mensagens do próprio clique chegam junto
  const depois = msgs.filter(m => m.created_at >= c);
  // Envio em massa do Dr. Wesley (17/12) não desarma: não é ele conversando com este lead
  if (depois.some(m => m.role === 'wesley' && !String(m.body || '').startsWith('[Envio em massa'))) return { status: 'wesley', motivo: 'o Dr. Wesley escreveu ao contato' };
  const abertura = depois.find(m => m.role === 'iara' && ehAberturaDeLead(m.body));
  if (abertura && depois.some(m => m.role === 'client' && m.created_at > abertura.created_at)) return { status: 'respondeu', motivo: 'o contato respondeu' };
  return null;
}

async function situacaoNoCRM(phone: string, fichaJa?: any): Promise<string | null> {
  const f: any = fichaJa !== undefined ? fichaJa : await fichaDoCRM(phone).catch(() => null);
  if (!f) return null;
  if (f.clienteAtivo || (f.etiquetas || []).some((e: string) => /Clientes Processos/i.test(e))) return 'cliente com processo';
  if (f.etapa?.codigo && f.etapa.codigo !== '01') return 'ficha já está na etapa ' + f.etapa.codigo;
  if (f.resultado) return 'ficha já tem resultado';
  return null;
}

// ── Rodada (a cada 5 min, junto com os outros follow-ups): no máximo UM envio por vez ──
export async function rodarFollowupAnuncio(agora = Date.now()): Promise<{ status: string; phone?: string; toque?: number }> {
  if (!anuncioLigado()) return { status: 'desligado' };
  const ativos = db().prepare("SELECT phone, clique FROM fu_anuncio WHERE status = 'ativo' ORDER BY clique").all() as Array<{ phone: string; clique: number }>;
  if (!ativos.length) return { status: 'nada' };
  const cfg = configAnuncio();
  const pausado = sistemaPausado();
  const posicao = (await import('../vendas/vendas')).posicaoParaLead;
  const { jaMarcadoComoNaoLead } = await import('../vendas/triagemLead');
  for (const a of ativos) {
    try {
      const v = variantes(a.phone);
      const msgs = db().prepare(`SELECT phone, role, body, created_at FROM messages WHERE phone IN (${lista(v)}) ORDER BY created_at, id`).all(...v) as Msg[];
      const parar = motivoParaParar(msgs, a.clique);
      if (parar) { desarmar(a.phone, parar.status, parar.motivo); continue; }
      if (descadastrado(a.phone)) { desarmar(a.phone, 'descadastro', 'pediu para não receber mensagens'); continue; }
      if (v.some(p => getSession(p)?.status === 'pausado')) { desarmar(a.phone, 'pausado', 'Iara pausada neste contato'); continue; }
      if (jaMarcadoComoNaoLead(a.phone)) { desarmar(a.phone, 'nao_lead', 'a triagem viu que não é lead'); continue; }
      const c = Math.floor(a.clique / 1000) - 120;
      const abertura = msgs.find(m => m.created_at >= c && m.role === 'iara' && ehAberturaDeLead(m.body));
      if (!abertura) { if (agora - a.clique > DIA) desarmar(a.phone, 'sem_abertura', 'não recebeu a abertura de lead em 24 h'); continue; }
      const envios = db().prepare(`SELECT indice, status, enviado_em FROM fu_envios WHERE tipo = ? AND phone IN (${lista(v)}) ORDER BY id`).all(TIPO, ...v) as Array<{ indice: number; status: string; enviado_em: number }>;
      const feitos = new Set(envios.map(e => e.indice));
      const indice = [0, 1, 2, 3, 4].find(i => !feitos.has(i));
      const phone = (msgs.length && msgs[msgs.length - 1].phone) || a.phone;

      // Sequência completa: 24 h depois do último toque (já entregue), etiquetas no CRM
      if (indice === undefined) {
        const ult = envios.filter(e => e.indice === 4).pop()!;
        const saiu = msgs.find(m => m.role === 'iara' && RE_ULTIMO.test(m.body || '') && m.created_at >= c);
        if (!saiu) { if (agora - ult.enviado_em * 1000 > 10 * DIA) desarmar(a.phone, 'concluido', 'último toque não chegou a sair (rascunho não aprovado)'); continue; }
        if (agora - saiu.created_at * 1000 < DIA) continue;
        const noCRM = await situacaoNoCRM(a.phone);
        if (noCRM) { desarmar(a.phone, 'concluido', 'sem etiquetas: ' + noCRM); continue; }
        const produtor = pareceProdutor(msgs.filter(m => m.role === 'client').map(m => m.body || ''));
        const r: any = await registrarNaFicha(a.phone, { tipo: 'fim_followup_anuncio', produtor });
        if (!r || r.erro) { console.error('[fu-anuncio] CRM:', a.phone, r?.erro || 'sem resposta'); continue; } // tenta de novo na próxima rodada
        desarmar(a.phone, 'concluido', 'sem resposta após 5 toques: 02 descartado, Tráfego, ADS' + (produtor ? ', AGRO sem Processo' : ''));
        console.log(`[fu-anuncio] ${a.phone}: fim da sequência sem resposta → CRM`, JSON.stringify(r).slice(0, 200));
        continue;
      }

      const anterior = indice > 0 ? envios.filter(e => e.indice === indice - 1).pop()!.enviado_em * 1000 : null;
      const quando = horarioDoToque(indice, a.clique, anterior);
      if (agora < quando || horaSP(agora) < INICIO || horaSP(agora) >= FIM) continue;
      if (pausado) return { status: 'pausado' };
      if (feitosHojeAnuncio(agora) >= cfg.limiteDia) return { status: 'teto_diario' }; // proteção contra banimento (12/12)
      if (naLista(cfg.naoEnviar, a.phone)) { desarmar(a.phone, 'excluido', 'na lista "não enviar" da tela Follow-up'); continue; }
      const pos = posicao(phone, null);
      if (pos === 'desligada') continue; // Vendas desligada: lead não recebe follow-up (fica armado)
      const ficha: any = await fichaDoCRM(a.phone).catch(() => null);
      const noCRM = await situacaoNoCRM(a.phone, ficha);
      if (noCRM) { desarmar(a.phone, 'crm', noCRM); continue; }
      // Quem recebe: todos os leads de anúncio, ou só quem tem uma das etiquetas escolhidas (vale a origem "ADS ...")
      if (cfg.publico === 'etiquetas') {
        const tem = [...(ficha?.etiquetas || []), ficha?.origem || ''].map(normEtq);
        if (!cfg.etiquetas.some(e => tem.includes(normEtq(e)))) { if (ficha) desarmar(a.phone, 'fora_do_publico', 'não tem as etiquetas escolhidas'); continue; }
      }

      let texto = cfg.textos[indice];
      if (indice === 1 && horaSP(agora) >= 12) texto = texto.replace(/^Bom dia\b/, horaSP(agora) < 18 ? 'Boa tarde' : 'Boa noite');
      texto = comAberturaDoWesley(texto, nomeParaChamar(phone, ficha?.nome)); // pedido de 23/12
      const registrar = (status: string) => db().prepare('INSERT INTO fu_envios (phone, tipo, indice, base, status, texto) VALUES (?, ?, ?, ?, ?, ?)').run(phone, TIPO, indice, Math.floor(a.clique / 1000), status, texto);

      // Vendas em Treino ou "Só treino": vai para aprovação (o rascunho anterior desta sequência sai da fila)
      if (pos === 'treino' || modoCalibragem()) {
        const pend = db().prepare(`SELECT id FROM pending_approvals WHERE phone IN (${lista(v)}) AND context LIKE '%"modo":"follow-up anuncio"%'`).all(...v) as Array<{ id: number }>;
        for (const p of pend) db().prepare('DELETE FROM pending_approvals WHERE id = ?').run(p.id);
        savePendingApproval(phone, texto, JSON.stringify({ funcao: 'vendas', modo: 'follow-up anuncio', etapaAtual: '01', etapaSugerida: null,
          regra: `Lead de anúncio sem resposta — toque ${indice + 1} de 5 (texto fixo)`, mensagemCliente: '' }));
        registrar('aprovacao');
        return { status: 'rascunho', phone, toque: indice + 1 };
      }
      const linha = (await import('../config/linhas')).linhaDe(phone); // mesma conversa em que ele recebeu a abertura
      // Os 5 toques são feitos para quem não respondeu (regra de 12/12): a leitura do caso os segurava como "insistência"
      // (16/12, lead 555491197941, 14 tentativas). Saem como o Dr. Wesley escreveu; os desarmes acima já leem a conversa.
      const r = await enviarProativo(phone, texto, { prioridade: 'lead_ativo', tipo: 'followup', linha, permitirRepetido: true, contexto: 'literal' });
      if (r.status === 'enviado' || r.status === 'na_fila') { saveMessage(phone, 'iara', (r as any).texto || texto); registrar(r.status); return { status: r.status, phone, toque: indice + 1 }; }
      if (r.status === 'descadastrado') { desarmar(a.phone, 'descadastro', 'pediu para não receber mensagens'); continue; }
      if (['freio', 'limite', 'aguardando_intervalo', 'fora_da_janela'].includes(r.status)) return { status: r.status };
      console.log(`[fu-anuncio] ${phone}: toque ${indice + 1} não saiu (${r.status}${r.motivo ? ': ' + r.motivo : ''})`);
    } catch (e) { console.error('[fu-anuncio]', a.phone, (e as Error).message); }
  }
  return { status: 'nada' };
}

/** Parar à mão a sequência de um contato (botão na tela Follow-up) */
export function pararAnuncio(phone: string) { db().prepare("UPDATE fu_anuncio SET status = 'parado', motivo = 'parado pelo Dr. Wesley na tela Follow-up', atualizado = ? WHERE phone = ? AND status = 'ativo'").run(Date.now(), dig(phone)); return { ok: true }; }

// ── Para a tela Follow-up ──
export function listaAnuncio(limite = 100) {
  const linhas = db().prepare('SELECT phone, clique, status, motivo, atualizado FROM fu_anuncio ORDER BY clique DESC LIMIT ?').all(limite) as any[];
  return linhas.map(l => {
    const v = variantes(l.phone);
    const env = db().prepare(`SELECT indice, status, enviado_em FROM fu_envios WHERE tipo = ? AND phone IN (${lista(v)}) ORDER BY id`).all(TIPO, ...v) as any[];
    const ultimo = env[env.length - 1];
    const proximo = l.status === 'ativo' && env.length < 5 ? horarioDoToque(env.length, l.clique, ultimo ? ultimo.enviado_em * 1000 : null) : null;
    return { tel: l.phone, clique: l.clique, status: l.status, motivo: l.motivo, toques: env.length, ultimoStatus: ultimo?.status || null, proximo };
  });
}
