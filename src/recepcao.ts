// Recepção e abertura das conversas (regra permanente definida pelo Dr. Wesley em 04/12):
// - a mensagem de recepção geral NUNCA é sempre igual: mesma ideia, com saudação do período (bom dia, boa
//   tarde, boa noite) e variação de palavras e frases, sempre com acolhimento sério, pedindo compreensão e
//   paciência e dizendo que logo a pessoa será atendida e o caso tratado com prioridade;
// - na primeira resposta do dia a um contato, a Iara cumprimenta e se apresenta;
// - advogado ou escritório da parte contrária (proposta de acordo): recebe e informa que o cliente será consultado.
// Os textos são montados com frases escritas aqui (não por IA), para nunca sair nada fora do combinado.
import type { Genero } from './persona';
import { getDb } from './memory/db';
import { TEXTO_PADRAO, saudacaoAtual, ehSaudacaoConfigurada } from './saudacao/lead';

const TZ = process.env.TZ_APP || 'America/Sao_Paulo';

export function saudacaoDoPeriodo(agora = new Date()): string {
  const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).formatToParts(agora).find((p) => p.type === 'hour')?.value);
  return h < 12 ? 'Bom dia' : h < 18 ? 'Boa tarde' : 'Boa noite';
}

// Sorteia sem repetir a última escolha de cada grupo (para duas recepções seguidas não saírem iguais)
const ultima: Record<string, number> = {};
function sortear<T>(grupo: string, opcoes: T[]): T {
  let i = Math.floor(Math.random() * opcoes.length);
  if (opcoes.length > 1 && i === ultima[grupo]) i = (i + 1) % opcoes.length;
  ultima[grupo] = i;
  return opcoes[i];
}

// Textos montados aqui saem exatamente como estão (o filtro de estilo não corta a saudação nem a apresentação)
const montados = new Set<string>();
function guardar(t: string): string { montados.add(t.trim()); if (montados.size > 800) montados.delete(montados.values().next().value as string); return t; }
export const ehTextoDeRecepcao = (t: string) => montados.has(String(t || '').trim());

function primeiroNome(nome?: string | null): string {
  const n = String(nome || '').trim();
  if (!n || /\d{4,}/.test(n) || !/^[A-Za-zÀ-ú]/.test(n)) return '';
  const p = n.split(/\s+/)[0].replace(/[^A-Za-zÀ-ú]/g, '');
  if (p.length < 2 || /^(dr|dra|sr|sra|seu|dona|adv)$/i.test(p)) return '';
  return p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
}

function apresentacao(nome?: string | null): string {
  const s = saudacaoDoPeriodo(), n = primeiroNome(nome), v = n ? `, ${n}` : '';
  return sortear('apresentacao', [
    `${s}${v}! Aqui é a *Iara*, *secretária* do Dr. Wesley Veiga.`,
    `${s}${v}, tudo bem? Quem fala é a *Iara*, *secretária* do Dr. Wesley Veiga.`,
    `${s}${v}! Sou a *Iara*, *secretária* do Dr. Wesley Veiga, e estou auxiliando no atendimento das mensagens.`,
    `${s}${v}. Aqui quem fala é a *Iara*, *secretária* do Dr. Wesley Veiga.`,
  ]);
}

// Recepção geral: primeiro contato de quem não é lead de anúncio
export function recepcaoGeral(genero: Genero, comAssunto: boolean, nome?: string | null): string {
  const trat = genero === 'F' ? 'a senhora' : genero === 'M' ? 'o senhor' : 'você';
  const atendido = genero === 'F' ? 'será atendida' : genero === 'M' ? 'será atendido' : 'terá o seu atendimento';
  const meio = comAssunto
    ? sortear('recebi', [
      'Recebi a sua mensagem e já anotei tudo para levar a ele.',
      'Sua mensagem foi recebida e vou encaminhar a situação ao Dr. Wesley.',
      `Já registrei o que ${trat} relatou e vou repassar ao Dr. Wesley.`,
      'Li a sua mensagem com atenção e vou passar tudo ao Dr. Wesley.',
    ])
    : sortear('assunto', [
      `Para eu encaminhar corretamente ao Dr. Wesley, ${trat} poderia me dizer qual é o assunto?`,
      `Para que eu leve ao Dr. Wesley da forma certa, pode me contar do que se trata?`,
      `Me diga, por favor, qual é o assunto, para eu repassar ao Dr. Wesley com todos os detalhes.`,
    ]);
  const fim = sortear('paciencia', [
    `Como o volume de mensagens do dia é grande, peço um pouco de paciência e compreensão: logo ${trat} ${atendido} e o seu caso será tratado com prioridade.`,
    `Peço a sua compreensão e um pouco de paciência pelo grande número de atendimentos. Em breve ${trat} terá retorno, e vou acompanhar para que o seu caso tenha prioridade.`,
    `Pela quantidade de mensagens, o retorno pode levar um pouco, então conto com a sua paciência e compreensão. Vou cuidar para que o seu caso seja tratado com prioridade e o retorno venha o quanto antes.`,
    `O Dr. Wesley atende muitos casos por dia, por isso peço paciência e compreensão. Pode ter certeza de que ${trat} ${atendido} em breve e de que o seu caso terá prioridade aqui comigo.`,
  ]);
  return guardar(`${apresentacao(nome)} ${meio} ${fim}`);
}

// ===== Leads (decisão de 05/12) =====
// Primeira mensagem ao lead: curta, começa pelo assunto dele, apresentação em meia linha e UMA pergunta.
// Ex.: "Boa tarde, Sergio! Vi que o senhor nos chamou por causa do Proagro. Sou a Iara, da equipe do
// Dr. Wesley. Me conta: o senhor planta o quê?"
function assuntoDoLead(produtoOuOrigem?: string | null): string {
  const t = String(produtoOuOrigem || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (/proagro/.test(t)) return 'por causa do Proagro';
  if (/maquina/.test(t)) return 'por causa do seguro da máquina';
  if (/seguro/.test(t)) return 'por causa do seguro da lavoura';
  if (/leilao/.test(t)) return 'por causa do leilão da propriedade';
  if (/revis|cedula|financiamento|divida/.test(t)) return 'por causa do financiamento rural';
  return 'pelo nosso anúncio';
}
// Texto escolhido pelo Dr. Wesley em 22/12 (substitui o "tudo em paz por aí? Teve problemas com o Seguro na lavoura
// ou teria outra dúvida?" de 06/12, que muitos leads não respondiam). É igual para todo lead, a qualquer hora: diz de
// onde é, faz uma pergunta de "sim ou não" e deixa o áudio como opção. O emoji é dele e vale só neste texto.
// Desde 30/12 ele troca o texto ou põe um áudio no lugar em Central da Iara → Saudação (saudacao/lead.ts).
export const ABERTURA_LEAD = TEXTO_PADRAO;
export function recepcaoLead(_genero: Genero, _nome?: string | null, _produtoOuOrigem?: string | null): string {
  return guardar(saudacaoAtual());
}
// Mensagem inicial que o WhatsApp Web não conseguiu abrir: mesma abordagem, sem saber qual foi o anúncio
export function recepcaoLeadDeAnuncio(nome?: string | null): string { return recepcaoLead('N', nome, null); }

// Advogado ou escritório da parte contrária (contato sobre processo, proposta de acordo)
export function ehColegaDaParteContraria(texto: string): boolean {
  if (/^\[Mensagem encaminhada/i.test(String(texto || '').trim())) return false; // texto de terceiros repassado pelo cliente
  const t = String(texto || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const eEscritorio = /\b(escritorio|advogad[oa]s?|advocacia|departamento juridico|juridico d[oae]|assessoria juridica|representacao juridica|patron[oa]|procurador(a)? d[oae])\b/.test(t);
  const daOutraParte = /\b(representa(cao|mos|ndo|nte)?|responsavel pel[ao]|em nome d[oae]|atu(o|amos|ando) (para|pel[oa])|patrocin)\b[^.]{0,80}\b(banco|bradesco|itau|santander|caixa|sicredi|sicoob|cresol|cooperativa|seguradora|seguros|financeira|credor[a]?|exequente|requerid[oa]|re[u]?\b|empresa)\b/.test(t)
    || /\b(proposta de acordo|propor (um )?acordo|composicao amigavel|possibilidade de acordo|interesse em (um )?acordo|tratativas? de acordo)\b/.test(t)
    || /\b(dr\.?|doutor) ainda (os|o|a|as) representa\b|\bainda patrocina\b/.test(t);
  return eEscritorio && daOutraParte;
}
export function recepcaoColega(nome?: string | null): string {
  const meio = sortear('colega', [
    'Recebi a sua mensagem e já registrei os dados do processo.',
    'Sua mensagem foi recebida e anotei as informações do processo.',
    'Agradeço o contato. Já anotei os dados informados.',
  ]);
  const fim = sortear('colega_fim', [
    'Vou levar ao Dr. Wesley, que irá consultar o cliente sobre o interesse e dará o retorno.',
    'Vou repassar ao Dr. Wesley. Ele verificará com o cliente se há interesse e retornará o contato.',
    'Encaminho agora ao Dr. Wesley, que consultará o cliente quanto ao interesse e retornará em seguida.',
  ]);
  return guardar(`${apresentacao(nome)} ${meio} ${fim}`);
}

// A Iara já falou com este contato hoje?
export function iaraJaFalouHoje(phone: string): boolean {
  try {
    const dia = new Date().toLocaleDateString('en-CA', { timeZone: TZ });
    const ini = Math.floor(Date.parse(dia + 'T00:00:00-03:00') / 1000);
    return !!getDb().prepare("SELECT 1 FROM messages WHERE phone = ? AND role = 'iara' AND created_at >= ? LIMIT 1").get(phone, ini);
  } catch { return true; } // na dúvida, não repete a saudação
}

// Primeira resposta do dia a um contato: cumprimenta pelo período e se apresenta antes do recado.
export function comAberturaDoDia(phone: string, texto: string, nome?: string | null, opcoes: { lead?: boolean } = {}): string {
  const t = String(texto || '').trim();
  if (!t || ehTextoDeRecepcao(t)) return t;
  if (/aqui (é|e) a \*?iara|quem fala (é|e) a \*?iara|sou a \*?iara/i.test(t.slice(0, 160))) return t; // já se apresenta
  if (iaraJaFalouHoje(phone)) return t;
  const semSaudacao = t.replace(/^(?:bom\s*dia|boa\s*tarde|boa\s*noite|ol[áa]|oi)\b[^.!?\n]{0,40}[.!?,]\s*/i, '');
  const corpo = semSaudacao.charAt(0).toUpperCase() + semSaudacao.slice(1);
  // Lead: só o cumprimento com o nome (a apresentação foi feita na primeira mensagem), sem repetir "secretária do Dr."
  if (opcoes.lead) { const n = primeiroNome(nome); return guardar(`${saudacaoDoPeriodo()}${n ? ', ' + n : ''}! ${corpo}`); }
  return guardar(`${apresentacao(nome)} ${corpo}`);
}

// A Iara já escreveu alguma vez para este contato?
// "Já houve conversa do escritório com este contato?" — vale a Iara OU o Dr. Wesley.
export function iaraJaFalouAlgumaVez(phone: string): boolean {
  try { return !!getDb().prepare("SELECT 1 FROM messages WHERE phone = ? AND role IN ('iara', 'wesley') LIMIT 1").get(phone); } catch { return true; }
}

// ─── Abertura fixa de lead (ABERTURA_LEAD) ───────────────────────────────────────────────────────────────────
// Regra do Dr. Wesley (07/12): a abertura vai SÓ para lead novo, na primeira mensagem dele. Quem já teve
// qualquer conversa com o escritório (em qualquer direção, inclusive antiga) ou já recebeu a abertura alguma
// vez nunca mais a recebe. A marca de "abertura enviada" fica na tabela settings, no banco do volume
// (/app/data), e não é apagada com a limpeza das mensagens de 90 dias: sobrevive a reinício e a redeploy.
// Reconhece a abertura atual (22/12) e a anterior (06/12), que continua no histórico de quem já a recebeu. Os
// textos e áudios postos pelo painel são reconhecidos por ehSaudacaoConfigurada: o follow-up do anúncio depende disto.
const RE_ABERTURA_LEAD = /tudo em paz por a[ií]\?|teve proagro ou seguro negado\?/i;
export const ehAberturaDeLead = (texto: string | null | undefined): boolean => RE_ABERTURA_LEAD.test(String(texto || '')) || ehSaudacaoConfigurada(texto);
const JANELA_PRIMEIRA_MENSAGEM_S = 3 * 3600; // mensagens do próprio lead nas últimas 3 h contam como a 1ª mensagem
const chaveAbertura = (phone: string) => 'abertura_lead:' + String(phone).replace(/\D/g, '');

export function marcarAberturaDeLead(phone: string): void {
  try { getDb().prepare('INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, unixepoch())').run(chaveAbertura(phone), String(Date.now())); } catch { /* sem banco */ }
}

// Ao subir: quem recebeu a abertura (registro nas mensagens) ganha a marca permanente.
export function migrarMarcasDeAbertura(): number {
  try {
    const linhas = getDb().prepare("SELECT DISTINCT phone FROM messages WHERE role IN ('iara','wesley') AND (body LIKE '%tudo em paz por a%' OR body LIKE '%teve proagro ou seguro negado?%')").all() as Array<{ phone: string }>;
    for (const l of linhas) marcarAberturaDeLead(l.phone);
    return linhas.length;
  } catch { return 0; }
}

interface ContextoLead {
  sessaoCriadaEm?: number | null; // sessions.created_at (segundos), lida ANTES do upsert desta mensagem
  ficha?: { etapa?: { codigo: string } | null; resultado?: unknown; ligacoesENotas?: Array<{ tipo: string; autor: string | null }>;
            entrevista?: { respostas?: Record<string, unknown> } | null } | null;
  clienteConhecido?: boolean; // achado na base de clientes (Trello/Planilha) com processo
}

// Motivo para NÃO mandar a abertura; null = lead novo na primeira mensagem (pode mandar).
// Na dúvida (erro de banco), não manda.
export function motivoSemAberturaDeLead(phone: string, ctx: ContextoLead = {}): string | null {
  try {
    const db = getDb();
    const digitos = String(phone).replace(/\D/g, '');
    if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(chaveAbertura(phone))) return 'já recebeu a abertura antes';
    const variantes = Array.from(new Set([phone, digitos, digitos + '@c.us']));
    const marcas = variantes.map(() => '?').join(',');
    const daEquipe = db.prepare(`SELECT body FROM messages WHERE phone IN (${marcas}) AND role IN ('iara','wesley')`).all(...variantes) as Array<{ body: string }>;
    if (daEquipe.some(m => ehAberturaDeLead(m.body))) { marcarAberturaDeLead(phone); return 'já recebeu a abertura antes'; }
    if (daEquipe.length) return 'já conversou com o escritório (Iara ou Dr. Wesley)';
    const limite = Math.floor(Date.now() / 1000) - JANELA_PRIMEIRA_MENSAGEM_S;
    if (db.prepare(`SELECT 1 FROM messages WHERE phone IN (${marcas}) AND created_at < ? LIMIT 1`).get(...variantes, limite)) return 'tem mensagens antigas (não é a primeira mensagem)';
    if (ctx.sessaoCriadaEm && ctx.sessaoCriadaEm < limite) return 'contato já existia no sistema';
    if (ctx.clienteConhecido) return 'cliente conhecido (tem processo)';
    const f = ctx.ficha;
    if (f) {
      if (f.etapa?.codigo && f.etapa.codigo !== '01') return 'ficha do CRM já está na etapa ' + f.etapa.codigo;
      if (f.resultado) return 'ficha do CRM já tem resultado';
      if (f.entrevista?.respostas && Object.keys(f.entrevista.respostas).length) return 'ficha do CRM já tem entrevista';
      if ((f.ligacoesENotas || []).some(a => a.tipo === 'ligacao' || (a.autor && !/iara|motor|subagente|sistema|autom/i.test(a.autor)))) return 'ficha do CRM tem ligação ou nota da equipe';
    }
    return null;
  } catch { return 'erro ao conferir histórico'; }
}

// Formas de falar do prazo de retorno (substituem a frase única de antes)
export function avisoDePrazo(): string {
  return sortear('prazo', [
    'Entendo a preocupação. O Dr. Wesley atende muitos casos e clientes, por isso o retorno costuma levar até 1 dia útil. Peço um pouco de paciência e compreensão, e vou acompanhar internamente pedindo prioridade para o seu caso.',
    'O retorno costuma ocorrer em até 1 dia útil, mas pelo alto volume de mensagens pode demorar um pouco mais. Peço paciência e compreensão: vou cobrar internamente para que a resposta venha o quanto antes.',
    'Pelo grande volume de atendimentos, o retorno do Dr. Wesley costuma levar até 1 dia útil. Conto com a sua paciência; vou tratar o seu caso com prioridade e acompanhar até a resposta.',
  ]);
}
