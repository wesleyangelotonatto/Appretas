// Pós-fechamento (5.2) e contatos de relacionamento (5.3). O CRM diz quem está no prazo e de qual
// grupo (/api/integracao/relacionamento); aqui a Iara escreve uma mensagem PARA AQUELA PESSOA, com a
// regra "o Dr. Wesley pediu", e envia pela proteção contra banimento (5.4). Começa DESLIGADO e,
// ligado, por padrão cada mensagem vai para a sua aprovação antes de sair.
import { getDb, getSetting, setSetting, savePendingApproval, saveMessage } from '../memory/db';
import { criarMensagem } from '../ia';
import { fichaDoCRM, registrarNaFicha } from '../integrations/crm';
import { enviarProativo, descadastrado } from './disparo';
import { lookupSheets } from '../lookup/sheets';

export interface ConfigRelac { ativo: boolean; aprovarAntes: boolean; grupos: Record<string, boolean>; linkGrupo: string; linkAvaliacao: string }
export const GRUPOS: Record<string, string> = {
  posfechamento: 'Pós-fechamento (dias 3, 7, 10, 15, 20 e 27)', cliente_ativo: 'Clientes com processo ativo (a cada 3 meses)',
  encerrado: 'Processo encerrado (a cada 6 meses)', quente_perdido: 'Leads quentes perdidos (30, 60, 90 dias; depois 4 meses)',
  sem_resposta: '13 Sem resposta (a cada 4 meses)', descartado_inviavel: 'Descartado por inviabilidade (4 meses)', descartado: 'Descartado por outros motivos (4 meses ou 1 ano)',
};
export function configRelac(): ConfigRelac {
  let c: any = {}; try { c = JSON.parse(getSetting('relac_config') || '{}'); } catch { /* padrão */ }
  const grupos: Record<string, boolean> = {}; Object.keys(GRUPOS).forEach(g => { grupos[g] = c.grupos ? !!c.grupos[g] : true; });
  return { ativo: !!c.ativo, aprovarAntes: c.aprovarAntes !== false, grupos, linkGrupo: String(c.linkGrupo || ''), linkAvaliacao: String(c.linkAvaliacao || '') };
}
export function salvarConfigRelac(c: Partial<ConfigRelac>) {
  const a = configRelac(); setSetting('relac_config', JSON.stringify({ ...a, ...c, grupos: { ...a.grupos, ...(c.grupos || {}) } }));
  return configRelac();
}

const FOCO: Record<string, string> = {
  encerrado: 'Saber como ele está e se precisa de algo; pedir indicação com leveza.',
  quente_perdido: 'Retomar o problema que ficou em aberto. No primeiro contato (30 dias), perguntar com jeito o que pesou na decisão de não seguir.',
  sem_resposta: 'Dizer que estamos aqui e que pode chamar quando precisar.',
  descartado_inviavel: 'Ele é produtor, mas aquele caso não tinha caminho: lembrar com leveza de outros assuntos em que o escritório ajuda (banco, seguro, Proagro, leilão).',
  descartado: 'Lembrar que o escritório existe e está à disposição.',
};
const FOCO_ATIVO = ['Saber como ele está e se precisa de algo.', 'Pedir indicação: se alguém da família ou conhecido passa por problema com banco, seguro ou Proagro, o Dr. Wesley atende com o mesmo cuidado.', 'Contar, sem lista e sem propaganda, um assunto ligado ao perfil dele com que o escritório também trabalha.'];

let cache: { em: number; lista: any[] } = { em: 0, lista: [] };
async function candidatos(): Promise<any[]> {
  if (Date.now() - cache.em < 30 * 60000) return cache.lista;
  const url = process.env.CRM_URL, chave = process.env.CRM_API_KEY;
  if (!url || !chave) return [];
  const r = await fetch(url.replace(/\/$/, '') + '/api/integracao/relacionamento', { headers: { 'x-api-key': chave }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) return [];
  cache = { em: Date.now(), lista: ((await r.json()) as any).contatos || [] };
  return cache.lista;
}

function historico(phone: string) {
  const t = phone.replace(/\D/g, ''), v = [t]; if (t.length === 13) v.push(t.slice(0, 4) + t.slice(5)); if (t.length === 12) v.push(t.slice(0, 4) + '9' + t.slice(4));
  return getDb().prepare(`SELECT phone, role, body, created_at FROM messages WHERE phone IN (${v.map(() => '?').join(',')}) ORDER BY created_at`).all(...v) as any[];
}

async function escrever(phone: string, nome: string | null, objetivo: string, msgs: any[]): Promise<string | null> {
  const ficha = await fichaDoCRM(phone);
  const pedido = `Escreva UMA mensagem de WhatsApp da Iara (secretária virtual do escritório do Dr. Wesley Veiga, advogado do agro em Campo Mourão) para este contato.
Regra "o Dr. Wesley pediu": deixe claro que o contato parte do Dr. Wesley ("O Dr. Wesley pediu pra eu...", "O Dr. Wesley lembrou do senhor..."). Nunca escreva como se fosse o Wesley.
Objetivo desta mensagem: ${objetivo}
Base de toda mensagem: perguntar se está precisando de algo, dizer que estamos aqui e que pode mandar mensagem para tirar qualquer dúvida, sem custo.
Humanizada, para ESTA pessoa: use o que se sabe dela (produto, cidade, cultura, como terminou o caso, o que contou). Assunto do momento (safra, clima) só se tiver a ver com ela.
Proibido: propaganda, lista de produtos, palavras difíceis, prometer resultado, link. Curta (2 a 4 linhas). Português simples do interior do Paraná.
Nome: ${nome || 'desconhecido (não invente; cumprimente sem nome)'}
Ficha: etapa ${ficha?.etapa?.nome || '-'}; produto ${ficha?.produto || '-'}; etiquetas ${(ficha?.etiquetas || []).join(', ') || '-'}
${ficha?.perfil ? 'Perfil: ' + ficha.perfil.slice(0, 1200) : ''}
Conversa anterior (mais recente no fim):
${msgs.slice(-25).map(m => (m.role === 'client' ? 'Contato' : 'Escritório') + ': ' + String(m.body || '').slice(0, 300)).join('\n') || '(sem conversa registrada)'}
Responda SOMENTE com o texto da mensagem.`;
  const r = await criarMensagem('resposta', { max_tokens: 400, essencial: false, messages: [{ role: 'user', content: pedido }] });
  const b = r.content[0]; const t = b && b.type === 'text' ? b.text.trim().replace(/^"|"$/g, '') : '';
  return t || null;
}

// Passo do pós-fechamento devido hoje (5.2), ou null
function passoPos(c: any, cfg: ConfigRelac): { id: string; objetivo: string; fixo?: string } | null {
  const d = c.dias, feito = (k: string) => !!(c.enviosPos || {})[k];
  if (d >= 3 && !feito('convite_grupo') && cfg.linkGrupo) return { id: 'convite_grupo', objetivo: 'Convidar para o grupo "Clientes Dr. Wesley" (avisos e segurança contra golpes). O Dr. Wesley vai mandar um áudio explicando. Termine com o link do grupo, que será colado depois do texto.' };
  if (d >= 7 && !feito('boas_vindas')) return { id: 'boas_vindas', objetivo: 'Boas-vindas de cliente: o processo dele já está com o escritório; diga o número do processo (abaixo) e que ele pode consultar quando quiser e chamar a Iara para saber do andamento.' };
  if (d >= 10 && feito('convite_grupo') && !feito('lembrete_grupo') && cfg.linkGrupo) return { id: 'lembrete_grupo', objetivo: 'Lembrar com leveza do convite ao grupo de clientes, uma única vez.' };
  if (cfg.linkAvaliacao && !(c.posVenda || {}).avaliacao) {
    for (const [dia, k] of [[15, 'avaliacao_1'], [20, 'avaliacao_2'], [27, 'avaliacao_3']] as Array<[number, string]>) {
      if (d >= dia && !feito(k)) return { id: k, objetivo: 'Pedir uma avaliação do escritório no Google, explicando que ajuda outros produtores a encontrar quem os defenda. Sem oferecer nada em troca. O link vai depois do texto.' };
    }
  }
  return null;
}

export async function rodarRelacionamento(): Promise<{ status: string }> {
  const cfg = configRelac();
  if (!cfg.ativo) return { status: 'desligado' };
  // Teto diário de rascunhos/mensagens de relacionamento (custo de IA e fila de aprovação)
  const dia = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  const cont = JSON.parse(getSetting('relac_contador') || '{}');
  if (cont.dia === dia && cont.n >= Number(process.env.RELAC_MAX_DIA || 10)) return { status: 'teto_diario' };
  const somar = () => setSetting('relac_contador', JSON.stringify({ dia, n: (cont.dia === dia ? cont.n : 0) + 1 }));
  const h = Number(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false }));
  if (h < 8 || h >= 20) return { status: 'fora_da_janela' };
  const lista = await candidatos();
  for (const c of lista) {
    if (!cfg.grupos[c.grupo]) continue;
    const phone = c.tel;
    if (descadastrado(phone)) continue;
    if (await (await import('../config/linhas')).bloqueioDeLinha(phone, 'relacionamento', c.grupo)) continue; // regra por linha: não gasta IA com quem não pode receber
    const msgs = historico(phone);
    const ult = msgs[msgs.length - 1];
    // 5.3: adia se conversou nos últimos 30 dias (exceto clientes ativos e pós-fechamento)
    if (!['cliente_ativo', 'posfechamento'].includes(c.grupo) && ult && Date.now() / 1000 - ult.created_at < 30 * 86400) continue;
    let objetivo = '', pos: string | null = null, sufixo = '';
    if (c.grupo === 'posfechamento') {
      const p = passoPos(c, cfg); if (!p) continue;
      pos = p.id; objetivo = p.objetivo;
      if (p.id === 'convite_grupo' || p.id === 'lembrete_grupo') sufixo = '\n\n' + cfg.linkGrupo;
      if (p.id.startsWith('avaliacao')) sufixo = '\n\n' + cfg.linkAvaliacao;
      if (p.id === 'boas_vindas') {
        const sh = await lookupSheets(phone).catch(() => null);
        if (!sh?.processes?.length) { objetivo += '\n(Número do processo ainda não está na planilha: NÃO invente; diga que o número vai chegar em breve.)'; }
        else objetivo += '\nNúmero do processo: ' + sh.processes.join(', ');
      }
    } else if (c.grupo === 'cliente_ativo') objetivo = FOCO_ATIVO[(c.nRelacionamento || 0) % FOCO_ATIVO.length];
    else objetivo = FOCO[c.grupo] || FOCO.descartado;
    const texto = await escrever(phone, c.nome, objetivo, msgs).catch(() => null);
    if (!texto) continue;
    const final = texto + sufixo;
    const marcar = () => { cache.lista = cache.lista.filter(x => x !== c); registrarNaFicha(phone, { tipo: 'relacionamento', dados: { grupo: c.grupo, pos, texto: final } }).catch(() => {}); };
    if (cfg.aprovarAntes || (pos === 'boas_vindas' && /em breve/i.test(final))) {
      savePendingApproval(phone, final, JSON.stringify({ funcao: 'relacionamento', grupo: c.grupo, pos, regra: (GRUPOS[c.grupo] || c.grupo) + (pos ? ' — ' + pos : ''), mensagemCliente: ult?.body?.slice(0, 300) || '' }));
      marcar(); somar();
      if (pos === 'convite_grupo') registrarNaFicha(phone, { tipo: 'tarefa', tarefa: { tipo: 'audio_grupo', titulo: 'Mandar o áudio do grupo de clientes', prazoDiasUteis: 1, detalhe: 'A Iara convidou para o grupo; falta o seu áudio.' } }).catch(() => {});
      return { status: 'rascunho' };
    }
    const s = await enviarProativo(phone, final, { prioridade: pos ? 'posvenda' : 'campanha', tipo: 'relacionamento', retomada: !pos, grupo: c.grupo });
    if (s.status === 'enviado' || s.status === 'na_fila') {
      saveMessage(phone, 'iara', final); marcar(); somar();
      if (pos === 'convite_grupo') registrarNaFicha(phone, { tipo: 'tarefa', tarefa: { tipo: 'audio_grupo', titulo: 'Mandar o áudio do grupo de clientes', prazoDiasUteis: 1, detalhe: 'A Iara convidou para o grupo; falta o seu áudio.' } }).catch(() => {});
    }
    return { status: s.status }; // um por rodada: o intervalo de 3–10 min vale entre todos os proativos
  }
  return { status: 'nada' };
}
