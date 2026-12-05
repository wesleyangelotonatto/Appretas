// Recepção e abertura das conversas (regra permanente definida pelo Dr. Wesley em 04/12):
// - a mensagem de recepção geral NUNCA é sempre igual: mesma ideia, com saudação do período (bom dia, boa
//   tarde, boa noite) e variação de palavras e frases, sempre com acolhimento sério, pedindo compreensão e
//   paciência e dizendo que logo a pessoa será atendida e o caso tratado com prioridade;
// - na primeira resposta do dia a um contato, a Iara cumprimenta e se apresenta;
// - advogado ou escritório da parte contrária (proposta de acordo): recebe e informa que o cliente será consultado.
// Os textos são montados com frases escritas aqui (não por IA), para nunca sair nada fora do combinado.
import type { Genero } from './persona';
import { getDb } from './memory/db';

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

// Lead que chegou por anúncio, mas cuja primeira mensagem o WhatsApp Web não conseguiu abrir: abordagem de
// lead (não a recepção de cliente). Como não dá para saber qual anúncio foi, pergunta o assunto junto.
export function recepcaoLeadDeAnuncio(nome?: string | null): string {
  const meio = sortear('lead_meio', [
    'Recebi o seu contato pelo nosso anúncio e vou cuidar do seu atendimento.',
    'Vi que o senhor nos chamou pelo anúncio do escritório, e sou eu quem inicia o atendimento.',
    'Seu contato chegou pelo nosso anúncio, e já começo o atendimento por aqui.',
  ]);
  const fim = sortear('lead_fim', [
    'Para eu entender o seu caso: o senhor é agricultor e continua em atividade na lavoura? E a situação é de Proagro, seguro da lavoura, dívida do financiamento ou leilão da terra?',
    'Me conte, por favor: o senhor é produtor rural e segue plantando? E o problema é com Proagro, seguro agrícola, financiamento rural ou leilão da propriedade?',
    'Para começar, duas perguntas rápidas: o senhor é agricultor e está em atividade na lavoura? E do que se trata: Proagro, seguro da lavoura, dívida do financiamento ou leilão da terra?',
  ]);
  return guardar(`${apresentacao(nome)} ${meio} ${fim}`);
}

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
export function comAberturaDoDia(phone: string, texto: string, nome?: string | null): string {
  const t = String(texto || '').trim();
  if (!t || ehTextoDeRecepcao(t)) return t;
  if (/aqui (é|e) a \*?iara|quem fala (é|e) a \*?iara|sou a \*?iara/i.test(t.slice(0, 160))) return t; // já se apresenta
  if (iaraJaFalouHoje(phone)) return t;
  const semSaudacao = t.replace(/^(?:bom\s*dia|boa\s*tarde|boa\s*noite|ol[áa]|oi)\b[^.!?\n]{0,40}[.!?,]\s*/i, '');
  const corpo = semSaudacao.charAt(0).toUpperCase() + semSaudacao.slice(1);
  return guardar(`${apresentacao(nome)} ${corpo}`);
}

// Formas de falar do prazo de retorno (substituem a frase única de antes)
export function avisoDePrazo(): string {
  return sortear('prazo', [
    'Entendo a preocupação. O Dr. Wesley atende muitos casos e clientes, por isso o retorno costuma levar até 1 dia útil. Peço um pouco de paciência e compreensão, e vou acompanhar internamente pedindo prioridade para o seu caso.',
    'O retorno costuma ocorrer em até 1 dia útil, mas pelo alto volume de mensagens pode demorar um pouco mais. Peço paciência e compreensão: vou cobrar internamente para que a resposta venha o quanto antes.',
    'Pelo grande volume de atendimentos, o retorno do Dr. Wesley costuma levar até 1 dia útil. Conto com a sua paciência; vou tratar o seu caso com prioridade e acompanhar até a resposta.',
  ]);
}
