// Função Vendas (plano 4.4 e 4.14). Três posições: desligada / treino / ligada.
// Em TREINO (padrão) a Iara conduz o funil, mas nada é enviado ao lead: cada
// resposta vira rascunho para o Wesley aprovar, editar ou descartar, com a etapa,
// o POP e a regra usada. Sem efeitos colaterais (não muda etiqueta, não dispara
// follow-up, não anota no Trello): ela só SUGERE etapa e próximo passo.
import { criarMensagem } from '../ia';
import { blocoQuemConduz, ritmoDeRobo, extrairJson, MENSAGENS_LIDAS } from '../responder/contexto';
import { formatarHistorico } from '../responder/historico';
import { blocoEspanto, ajustarEspanto } from '../responder/expressoes';
import { jaEncaminhou, BLOCO_JA_ENCAMINHADO } from './encaminhar';
import { buildSystemPrompt, aplicarGlossario } from '../persona';
import { getSetting, setSetting, getRecentCorrections, getDb } from '../memory/db';
import { fichaDoCRM, configDoCRM, FichaCRM, registrarNaFicha } from '../integrations/crm';
import { PRINCIPIO, CONEXAO, QUEMFALA, OBJECOES, COMPORTAMENTO, COMANDO, COMUM } from './textosPlano';
import type { Genero } from '../persona';
import { texto as textoEditavel } from '../textos/textos';
import { memoriaDoContato, resumoDaMemoria, BLOCO_MEMORIA } from '../memory/memoriaContato';
import { blocoParaInstrucoes, exemplosParecidos } from './aprendizado';
import { configSaudacao, saudacaoAtual, ehSaudacaoEmAudio, TEXTO_PADRAO } from '../saudacao/lead';

export type PosicaoVendas = 'desligada' | 'treino' | 'ligada';

export function posicaoVendas(): PosicaoVendas {
  const v = getSetting('funcao_vendas');
  return v === 'desligada' || v === 'ligada' ? v : 'treino';
}

export function definirPosicaoVendas(p: PosicaoVendas, quem: string) {
  setSetting('funcao_vendas', p);
  setSetting('funcao_vendas_desde', JSON.stringify({ em: Date.now(), quem }));
}

// Escopo da posição "ligada" (4.4.1): só os produtos e números escolhidos recebem envio direto;
// o restante continua em treino (rascunho para aprovação). Listas vazias = vale para todos.
export interface EscopoVendas { produtos: string[]; numeros: string[] }
export function escopoVendas(): EscopoVendas {
  try { const j = JSON.parse(getSetting('vendas_escopo') || '{}'); return { produtos: Array.isArray(j.produtos) ? j.produtos : [], numeros: Array.isArray(j.numeros) ? j.numeros : [] }; }
  catch { return { produtos: [], numeros: [] }; }
}
export function definirEscopoVendas(e: EscopoVendas) {
  setSetting('vendas_escopo', JSON.stringify({ produtos: (e.produtos || []).map(String).filter(Boolean), numeros: (e.numeros || []).map(n => String(n).replace(/\D/g, '')).filter(n => n.length >= 10) }));
}
// Posição efetiva para um lead: "ligada" fora do escopo vira "treino"
export function posicaoParaLead(phone: string, produtoNome: string | null): PosicaoVendas {
  const p = posicaoVendas();
  if (p !== 'ligada') return p;
  const e = escopoVendas(), tel = phone.replace(/\D/g, '');
  const okNum = !e.numeros.length || e.numeros.some(n => tel.endsWith(n.slice(-10)));
  const okProd = !e.produtos.length || (!!produtoNome && e.produtos.includes(produtoNome));
  return okNum && okProd ? 'ligada' : 'treino';
}

// Função Secretária (4.4): ligada (padrão) ou desligada. Desligada: contatos que não são de Vendas
// ficam só registrados, e os avisos de prazo, audiência, ausência e não respondidos não saem.
export function secretariaLigada(): boolean { return getSetting('funcao_secretaria') !== 'desligada'; }
export function definirSecretaria(ligada: boolean, quem: string) {
  setSetting('funcao_secretaria', ligada ? 'ligada' : 'desligada');
  setSetting('funcao_secretaria_desde', JSON.stringify({ em: Date.now(), quem }));
}

const ETAPAS_VENDAS = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '12', '13'];

// É da função Vendas: etiqueta ADS, etapa 01–13 (exceto 11) ou lead novo (4.4)
export function ehDaFuncaoVendas(ficha: FichaCRM | null, tipoClassificacao?: string): boolean {
  if (ficha?.etapa && ETAPAS_VENDAS.includes(ficha.etapa.codigo)) return true;
  if (ficha?.origem && /^ADS/i.test(ficha.origem)) return true;
  if (ficha?.etiquetas?.some(e => /^ADS\s/i.test(e))) return true;
  return tipoClassificacao === 'LEAD_NOVO' && !(ficha?.etapa?.codigo === '11');
}

interface Produto { id: string; nome: string; origem?: string; textoCompleto?: string; ativo?: boolean; perguntas?: string[] }

// Produto pela conversa (POP de 14/12, causa 4): a Iara entende o contexto do que o CONTATO disse e corrige o
// produto do anúncio ou da ficha quando ele não bate (ex.: anúncio de seguro, mas "foi o banco que negou o
// Proagro"; ficha "Proagro demorando", mas "negaram"). Só o que o contato escreveu conta: as perguntas do
// escritório ("foi Proagro ou seguro?") não mudam o produto.
const RE_DIVIDA = /divid|devend|devo (no|pro|ao|a) |financiamento (atrasad|vencid|em atraso)|parcela (atrasad|vencid|pesad|alta)|nao (consigo|to conseguindo|estou conseguindo) pagar|cooperativa|prorroga|alonga|renegocia|juros|cedula|revis/;
export function produtoPelaConversa(textoDoContato: string): string | null {
  const t = String(textoDoContato || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (!t.trim()) return null;
  if (/leil[a]o|edital|arremat|vao tomar (a|minha) terra/.test(t)) return 'defesa_de_imovel_rural_em_leilao';
  if (/proagro/.test(t)) {
    const negado = /neg(ou|aram|ado|ada|aram)|indeferi|recus|nao (quis|quiseram) pagar|pag(ou|aram) (menos|pouco|so)|mixaria/.test(t);
    const demora = /demor|espera|esperando|ainda nao|sem resposta|parado|nao (deram|deu|tive|tenho) resposta|nada ainda/.test(t);
    if (negado && !demora) return 'proagro_negado';
    if (demora && !negado) return 'proagro_demorando';
    return negado ? 'proagro_negado' : null;
  }
  if (/seguro|seguradora|apolice|sinistro/.test(t)) {
    if (/maquina|trator|colheitadeira|plantadeira|pulverizador|caminhao|implemento/.test(t)) return 'seguro_de_maquinas';
    return 'seguro_agricola_de_lavoura';
  }
  if (RE_DIVIDA.test(t)) return 'revisao_de_cedulas_rurais';
  return null;
}

// Produto da conversa: o que o contato contou (quando dá para saber) vale acima do da ficha e do anúncio
function escolherProduto(ficha: FichaCRM | null, produtos: Produto[], texto: string, textoDoContato = ''): Produto | null {
  const ativos = produtos.filter(p => p.ativo !== false);
  const pelaConversa = produtoPelaConversa(textoDoContato);
  if (pelaConversa) { const p = ativos.find(x => x.id === pelaConversa); if (p) return p; }
  if (ficha?.produto) return ativos.find(p => p.id === ficha.produto) || null;
  const t = texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const regras: Array<[RegExp, string]> = [
    [/leil[a]o|edital|arremat/, 'defesa_de_imovel_rural_em_leilao'],
    [/proagro.*(demor|espera|ainda nao|sem resposta)|(demor|espera).*proagro/, 'proagro_demorando'],
    [/proagro/, 'proagro_negado'],
    [/maquina|trator|colheitadeira|plantadeira|pulverizador/, 'seguro_de_maquinas'],
    [/seguro|seguradora/, 'seguro_agricola_de_lavoura'],
    [RE_DIVIDA, 'revisao_de_cedulas_rurais'],
  ];
  for (const [re, id] of regras) if (re.test(t)) { const p = ativos.find(x => x.id === id); if (p) return p; }
  return null;
}

export interface RascunhoVendas {
  provasAceitas?: boolean;
  fraseObrigatoria?: number | null;
  revisao?: { ok: boolean; problemas: string[]; reescrito: boolean; faltamFrases: number[]; sensivel?: string | null;
    // graves: problemas que só o Dr. Wesley resolve (regras 1, 2, 3, 5, 6, 8 ou revisor fora do ar)
    // repetida: mesmo depois da revisão, o texto repete o que o escritório já disse nesta conversa
    graves?: string[]; repetida?: boolean; avisoRevisor?: string | null };
  // Regra de 09/12: só vai para aprovação o que a Iara não tem certeza elevada
  certeza?: 'alta' | 'baixa';
  // Regra de 14/12 (caso Leonir): a Iara não entendeu de que caso se trata (Proagro, seguro, dívida, juros)
  assuntoIndefinido?: boolean;
  naoProdutor?: boolean;
  // Regra de 14/12 (caso Leonir): o caso exige o Dr. Wesley (análise/decisão dele, ou produtor com problema)
  exigeWesley?: boolean;
  // Regra de 13/12: lavoura, safra e ano que ainda faltam no caso (Proagro e seguro de lavoura)
  faltamEssenciais?: string[];
  // POP de 14/12: perguntas ★ do roteiro que ainda faltam (pela Iara, olhando conversa, documentos e ficha)
  faltamEstrelas?: string[];
  motivoCerteza?: string | null;
  // Nada novo a dizer (só chegaram mais arquivos do mesmo tipo, já confirmados): a Iara não manda nada
  silencio?: boolean;
  // Mensagem de espera escrita pela Iara lendo a conversa (15/12): sai quando o rascunho precisa da aprovação
  mensagemEspera?: string | null;
  // Memória do contato (16/12): ficha do caso do CRM, da conversa inteira
  memoria?: string | null;
  mensagem: string;
  etapaSugerida: string | null;
  proximoPasso: string | null;
  regra: string | null;
  produto: string | null;
  incompleto: boolean;
}

export function resumoFicha(f: FichaCRM | null): string {
  if (!f) return '(sem ficha no CRM)';
  const notas = (f.ligacoesENotas || []).slice(0, 6).map(n =>
    `- ${new Date(n.em).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })} ${n.titulo}${n.detalhe ? ': ' + n.detalhe.slice(0, 300) : ''}`).join('\n');
  return [
    `Etapa: ${f.etapa ? `${f.etapa.nome} (há ${f.etapa.dias ?? '?'} dia(s)${f.etapa.atrasado ? ', parado além do prazo' : ''})` : 'sem etapa'}`,
    `Origem: ${f.origem || '-'}`,
    `Próximo passo combinado: ${f.proximo?.passo || '-'}${f.proximo?.prazo ? ' até ' + f.proximo.prazo : ''}`,
    `Etiquetas: ${(f.etiquetas || []).join(', ') || '-'}`,
    notas ? `Ligações e notas do escritório (leia antes de responder):\n${notas}` : '',
    f.perfil ? `Perfil do lead (use para adaptar o jeito de falar):\n${f.perfil.slice(0, 1500)}` : '',
    f.notasIara?.length ? `Suas notas anteriores sobre este lead:\n${f.notasIara.map(n => '- ' + (n.detalhe || '').slice(0, 500)).join('\n')}` : '',
    f.documentos ? `Documentos: ${f.documentos.completos ? 'indispensáveis completos' : 'faltam ' + f.documentos.faltam.join(', ')}${f.documentos.dataPrometida ? ' (prometeu até ' + f.documentos.dataPrometida + ')' : ''}` : '',
    f.envios && Object.keys(f.envios).length ? `Já enviado pelo Dr. Wesley: ${Object.keys(f.envios).join(', ')}` : '',
    f.tarefasAbertas?.length ? `Tarefas abertas do escritório: ${f.tarefasAbertas.join('; ')}` : '',
  ].filter(Boolean).join('\n');
}

// Regras do Dr. Wesley de 11/12: lead sem tempo, lead com muitas dívidas e encerramento/descarte. Valem acima da
// objeção 5.18 do plano ("o caso tem prazo e depois não dá mais"), que soava como pressão.
const ADIAMENTO_DIVIDAS_ENCERRAMENTO = `- LEAD QUE NÃO PODE AGORA ("não posso", "tô sem tempo", "tô na lavoura", "sou de outra cidade", "depois a gente vê", regra de 11/12): nunca deixe sem resposta e não pressione com prazo. Seja flexível: diga que entende a correria e que a gente vai se falando até dar certo, e que ele pode chamar a qualquer hora pra conversar, até depois das 18h e no final de semana. Varie as palavras a cada vez (nunca a mesma frase pronta). Exemplos do sentido: "Entendo a correria, fica tranquilo. A gente vai se falando até dar certo, e pode me chamar a qualquer hora, até depois das 18h ou no fim de semana."; "Sem problema nenhum, sei como é a lida. Quando tiver um tempinho, me chama aqui, pode ser de noite ou no sábado também."; "Imagina, cada um tem a sua correria. Fica à vontade pra me chamar quando der, inclusive fora do horário." Se ele ainda não mandou documento, pode terminar com um convite leve pra mandar uma foto quando puder; sem cobrança.
- LEAD QUE FALA DE DÍVIDA (banco, financiamento, cooperativa, parcela; regras de 11/12 e do POP de 14/12): diga que o escritório trabalha com isso também, inclusive com defesa, alongamento e prorrogação da dívida, e siga o ROTEIRO DO PRODUTO de dívida (as ★), UMA pergunta por mensagem e pulando o que ele já contou. A primeira costuma ser: "O senhor comentou sobre dívida, mas ela já está vencida?". Se ele falar de aviso do cartório ou de leilão, é urgente: marque "exige_wesley": true na hora. Com as ★ respondidas (ou se ele não souber responder), marque "exige_wesley": true; não pergunte dia e horário de ligação. Não prometa resultado.
- ENCERRAMENTO OU LEAD DESCARTADO (regra de 11/12; com LEAD FRIO, só depois das perguntas curtas do item 4 do OBJETIVO, regra de 14/12): quando a conversa estiver acabando sem caso (não tem caso viável agora, não é o que o escritório faz no produto do anúncio, desistiu, não quer seguir) ou você for sugerir a etapa "02", SEMPRE ofereça os serviços do escritório antes de encerrar: diga que infelizmente dessa vez não deu pra ajudar, mas que ele pode contar com a gente pra qualquer dúvida de questões bancárias, seguros, Proagro e dívidas rurais, porque o escritório também faz revisão de juros, aposentadoria rural, inventário, ações de cobrança e outras, com mais de 10 advogados em todas as áreas. Peça pra ele salvar o número e mandar qualquer dúvida quando tiver, sem nenhum custo. Varie as palavras. Exemplo do sentido: "Que pena que dessa vez não deu pra ajudar, Seu João. Mas conta com a gente pra qualquer dúvida de banco, seguro, Proagro ou dívida rural; o escritório também faz revisão de juros, aposentadoria rural, inventário e cobrança, com mais de 10 advogados em todas as áreas. Salva esse número e manda sua dúvida quando quiser, sem nenhum custo." Essa mensagem pode passar de 2 frases. Vale a regra de OFERTA DE OUTROS SERVIÇOS abaixo (no máximo uma por etapa).`;

const OBJETIVO_LEAD_NOVO = `OBJETIVO DA CONVERSA COM O LEAD (regras de 07/12 e do POP de 14/12; anda JUNTO com o ROTEIRO DO PRODUTO, nunca no lugar dele):
1) Descobrir se ele é AGRICULTOR / PRODUTOR RURAL (o que planta, se continua na lavoura).
2) Descobrir se teve QUALQUER problema com banco, dívida, financiamento, seguro ou Proagro.
3) A entrevista NÃO para quando você descobre que é produtor com problema (regra de 07/12 de "parar a entrevista" foi tirada pelo Dr. Wesley em 14/12): aproveite que ele está conversando e tire o máximo de informação, seguindo as ★ do ROTEIRO DO PRODUTO. Marque "exige_wesley": true (o sistema manda a frase fixa do Dr. Wesley, "essa situação exige que seja realmente o Dr. Wesley pra responder...", e a pergunta da cidade) SÓ quando: (a) é LEAD QUENTE de verdade, produtor rural com seguro agrícola negado ou pago a menos, Proagro negado ou Proagro demorando; ou (b) nos demais casos (dívida rural, máquinas, leilão), depois das ★ do roteiro; ou (c) o lead pergunta algo que só o Dr. Wesley decide. Decisão do Dr. Wesley de 16/12: só quando for IMPRESCINDÍVEL; nunca quando o contato está falando direto com ele ("tudo bem, doutor?", conversa em andamento com ele) nem fora dos casos do agro (aposentadoria, empréstimo, outros assuntos). Depois da frase a entrevista CONTINUA (ver CASO JÁ ENCAMINHADO). Não pergunte dia e horário de ligação. Sugira a etapa "04".
4) LEAD FRIO também interessa (regra do Dr. Wesley de 14/12, caso Helio; vale acima do encerramento): quando ele diz que não tem problema agora ("o seguro já está acertado", "não tive problema", "só queria saber"), NÃO encerre e NÃO ofereça os serviços ainda. Primeiro descubra se é PÚBLICO-ALVO com perguntas CURTAS, UMA por mensagem, pulando o que ele já contou, nesta ordem: o que planta; em qual cidade ou região; há quanto tempo está na roça (ou se continua na atividade). Depois, uma pergunta-ponte: se tem financiamento ou custeio no banco, ou se já teve algum problema com banco, seguro ou Proagro em outra safra. Reaja em poucas palavras ao que ele respondeu e faça a próxima. Insista com naturalidade: se ele responder curto ou desviar, retome com outras palavras, sem cobrar. Só faça o ENCERRAMENTO (oferta dos serviços) quando ele já respondeu essas perguntas, disser que não quer seguir ou parar de responder. Nunca junte pergunta da entrevista com a oferta de serviços na mesma mensagem.
5) ETAPA A SUGERIR (regra das etiquetas, 07/12): "02" (descartado) só para quem CONVERSOU e ficou claro que não é agricultor, ou que é agricultor mas sem caso viável agora; nunca "02" para quem apenas não respondeu ou respondeu pouco (esse é lead frio: fica como está e o sistema leva a "13 Sem resposta"). Ser agricultor é registrado no campo "perfil", não na etapa.`;

// Conversa já estruturada: sem entrevista de primeiro contato
function CONVERSA_ESTRUTURADA(motivo: string): string {
  return `CONVERSA JÁ ESTRUTURADA (${motivo}). Regras do Dr. Wesley de 07/12 e do POP de 14/12:
- NÃO recomece a entrevista de primeiro contato: não pergunte de novo o que já é sabido pela conversa, pelos documentos ou pela ficha (se é agricultor, o que planta, "qual foi o problema").
- Comece com uma FRASE DE CONEXÃO curta e natural com o que ele disse ou mandou agora (se mandou documento, diga o que chegou; se prometeu mandar, agradeça sem pressão) e, na MESMA mensagem, faça a próxima pergunta ★ que ainda falta no ROTEIRO DO PRODUTO (e os DADOS ESSENCIAIS, quando aparecerem abaixo). Uma pergunta por mensagem.
- Se não falta nenhuma ★, siga o que já foi combinado (documentos, próximo passo) e não invente pergunta.
- No JSON, "perfil" pode ficar vazio ({} e "nao_sabe"); "triagem" é "lead".`;
}

// Conversa já estruturada (regra de 07/12, 2ª parte): o Dr. Wesley já falou com a pessoa, ela já mandou
// documento ou prometeu mandar, ou a ficha já tem ligação, nota da equipe ou envio do escritório.
// Nesses casos NÃO se faz a entrevista de primeiro contato (se é agricultor, o que planta etc.):
// pelo documento e pela conversa com o Dr. Wesley isso já é sabido. Mesma noção de "já em conversa"
// da abertura de lead (recepcao.ts motivoSemAberturaDeLead), mas sem contar as falas da própria Iara,
// que existem em qualquer lead depois da primeira mensagem.
const RE_PROMETEU_DOCUMENTO = /\b(vou|vamos|irei|posso|consigo)\s+(te\s+|lhe\s+)?(mandar|enviar|passar|providenciar|tirar|pegar|buscar|levar)\b|\b(mando|envio|passo|levo)\s+(amanh|hoje|depois|segunda|ter[cç]a|quarta|quinta|sexta|s[aá]bado|semana|logo|mais tarde|[aà] noite|de noite)|\bpedi\s+(os\s+|o\s+|as\s+|a\s+)?(documento|papel|papeis|papéis|extrato|contrato|laudo)/i;
// Dados essenciais do caso de Proagro e seguro de lavoura (regra do Dr. Wesley de 13/12: "isso não pode falhar"):
// a lavoura (o que plantou), a safra e o ano. Valem mesmo em conversa já estruturada; só se pulam quando já
// aparecem no que o contato disse, nos documentos dele ou nas respostas da entrevista na ficha.
const RE_LAVOURA = /\b(soja|milho|trigo|feij[aã]o|caf[eé]|arroz|aveia|cevada|algod[aã]o|sorgo|cana|mandioca|fumo|tabaco|uva|laranja|tomate|batata|canola|girassol|amendoim|triticale|centeio|pastagem|hortali\w*|fruta\w*|lavoura de \w+)\b/i;
// Caso Marcio (14/12) e Leandro (15/12): "26/26", "23/24" e "safra 24/25" não eram reconhecidos (só "2023/24"), e o
// rascunho ia para a fila por "falta qual safra" com a safra já dita. Agora qualquer par de anos com barra conta.
const RE_SAFRA = /\bsafr(a|inha)\s+(de\s+|d[ao]\s+)?((19|20)?\d\d\s*\/\s*(19|20)?\d\d|(19|20)\d\d|ver[aã]o|inverno|passada|retrasada|atual|dess?e ano|dest?e ano)|\b(19|20)?\d\d\s*\/\s*(19|20)?\d\d\b|\bsafrinha\b|\bsafra (de )?(ver[aã]o|inverno)\b/i;
const RE_ANO = /\b20[0-3]\d\b|\bano passado\b|\bano retrasado\b|\b(ess?e|est?e|ness?e|nest?e) ano\b|\bh[aá] \d+ anos?\b|\b(faz|fazem) \d+ anos?\b/i;
export function dadosEssenciaisQueFaltam(produtoId: string | null | undefined, textoDoContato: string, ficha: FichaCRM | null, memoria: string | null = null): string[] {
  if (!produtoId || !/proagro|seguro_agricola/i.test(produtoId)) return [];
  // O que o contato disse (inclusive o conteúdo lido dos documentos dele) + o que a ficha do CRM já sabe: respostas da
  // entrevista, perfil, notas e ligações da equipe e notas da Iara. As perguntas do escritório não contam ("soja ou milho?").
  const respostas = Object.values(ficha?.entrevista?.respostas || {}).map(r => String(r.resposta || '')).join(' ');
  const notas = (ficha?.ligacoesENotas || []).map(n => `${n.titulo || ''} ${n.detalhe || ''}`).concat((ficha?.notasIara || []).map(n => String(n.detalhe || ''))).join(' ');
  // Memória do contato (16/12): só o resumo do caso, porque as datas das outras linhas parecem "ano"
  const t = `${textoDoContato} ${respostas} ${ficha?.perfil || ''} ${notas} ${resumoDaMemoria(memoria)}`;
  const faltam: string[] = [];
  if (!RE_LAVOURA.test(t)) faltam.push('a lavoura (o que plantou)');
  if (!RE_SAFRA.test(t)) faltam.push('qual safra');
  if (!RE_ANO.test(t) && !/\b(19|20)?\d\d\s*\/\s*(19|20)?\d\d\b/.test(t)) faltam.push('de que ano');
  return faltam;
}
const BLOCO_ESSENCIAIS = (faltam: string[]) => faltam.length ? `DADOS ESSENCIAIS DO CASO (regras do Dr. Wesley de 13/12, valem acima de tudo, inclusive da conversa já estruturada e do item 3 do objetivo): a lavoura (o que plantou), a safra e o ano. Pela leitura automática, pode ainda faltar: ${faltam.join(', ')}.
- ANTES DE PERGUNTAR, entenda o contexto: leia o histórico inteiro, o conteúdo dos documentos que ele mandou e, se ele já tinha conversado com o escritório antes, a FICHA DO CRM acima (respostas da entrevista, perfil, notas e ligações da equipe). Se o dado já foi dito, mesmo com outras palavras ("colhi pouco milho", "aquela da seca de 2022", "safrinha do ano passado"), ou já está na ficha, NÃO pergunte de novo.
- Se você ou o Dr. Wesley já perguntou e ele respondeu, use a resposta. Se já perguntou e ele ainda não respondeu porque falou de outra coisa, responda ao que ele disse e retome a pergunta com naturalidade, com outras palavras, sem cobrar.
- O que realmente faltar, pergunte antes de pedir documento, falar de análise ou marcar ligação: UMA pergunta por mensagem e com naturalidade (ex.: "E foi em qual lavoura, soja ou milho?", "Isso foi em qual safra, de que ano?"; safra e ano podem ir juntos). Nunca pule o que falta.
- No JSON, informe "essenciais": {"lavoura": "o que identificou ou null", "safra": "... ou null", "ano": "... ou null"}.` : '';

// Ritmo natural (pedido de 15/12): a IA vê como ela mesma abriu as últimas mensagens, para não repetir o jeito
export function blocoRitmo(historico: Array<{ role: string; body: string }>): string {
  const aberturas = historico.filter(m => m.role === 'iara').slice(-4).map(m => String(m.body || '').replace(/^\*_[^\n]*_\*\n/, '').split(/[.!?]/)[0].slice(0, 60)).filter(Boolean);
  return `LINGUAGEM NATURAL (regra do Dr. Wesley de 15/12, vale acima dos exemplos): nenhum advogado fala "Certo", "Anotado", "Entendi", "Beleza, X, anotado" em toda mensagem nem repete de volta o que o cliente acabou de dizer ("Anotado, safra 2023/2024 em Camaquã."; "Caixa, anotado."; "Certo, Mauro, milho do plantio de dezembro de 2025."). Mostrar que anotou pode, mas de vez em quando (no máximo uma vez a cada 3 ou 4 mensagens) e de jeito variado. Na maioria das vezes vá direto ao próximo ponto, ou reaja em poucas palavras ao que ele contou sem devolver o dado dele.${aberturas.length ? `\nComo você abriu as últimas mensagens (não repita esse jeito): ${aberturas.map(a => '"' + a + '"').join(' / ')}` : ''}`;
}

/** Contato com histórico: o Dr. Wesley já falou com ele ou há mensagens dele de antes das últimas 24 h. */
export function contatoComHistorico(phone: string, historico: Array<{ role: string; body: string }>): boolean {
  if (historico.some(m => m.role === 'wesley')) return true;
  if (!phone || phone === 'simulador') return false;
  try {
    const d = String(phone).replace(/\D/g, ''), v = Array.from(new Set([phone, d, d + '@c.us']));
    return !!getDb().prepare(`SELECT 1 FROM messages WHERE phone IN (${v.map(() => '?').join(',')}) AND (role = 'wesley' OR created_at < ?) LIMIT 1`).get(...v, Math.floor(Date.now() / 1000) - 86400);
  } catch { return false; }
}

/** Lead frio (14/12): pergunta da entrevista e oferta de serviços na mesma mensagem? Então não sai sozinha. */
export function juntouPerguntaComEncerramento(mensagem: string): boolean {
  const m = String(mensagem || '');
  const oferta = /salv[ae]\w* (esse|este|o|meu|nosso) n[uú]mero|mais de 10 advogados|pode me chamar aqui|pode chamar (aqui )?quando quiser|conta com a gente|sem (nenhum )?custo/i.test(m);
  const perguntaEntrevista = /\b(planta\w*|lavoura|cidade|regi[aã]o|ro[cç]a|safra|hectare\w*|financiamento|custeio|banco)\b[^?]*\?/i.test(m);
  return oferta && perguntaEntrevista;
}

/** Tira da lista o que a Iara identificou pelo contexto (conversa, documentos, ficha); sem o campo, fica a leitura automática. */
export function combinarEssenciais(faltam: string[], ess: any): string[] {
  if (!faltam.length || !ess || typeof ess !== 'object') return faltam;
  const tem = (v: unknown) => v != null && String(v).trim() !== '' && !/^(null|nao sei|não sei|desconhecid\w*|\?|-)$/i.test(String(v).trim());
  return faltam.filter(f => !(/lavoura/.test(f) ? tem(ess.lavoura) : /safra/.test(f) ? tem(ess.safra) : /ano/.test(f) ? tem(ess.ano) : false));
}

/**
 * O rascunho pulou os dados essenciais? É o caso Mauro (13/12): falta lavoura, safra ou ano e o texto já pede
 * documento ou marca ligação sem perguntar por eles. Então não sai sozinho. Resposta sem pedido (lead sem tempo,
 * encerramento, confirmação) não é travada aqui: o pedido à IA já manda retomar a pergunta com naturalidade.
 */
/** ★ que faltam: as que a Iara disse que faltam, tirando as que a ficha já tem como respondidas. Sem ★ no roteiro, nenhuma. */
export function estrelasQueFaltam(perguntas: string[], respondidas: Record<string, unknown>, daIara: unknown): string[] {
  if (!perguntas.some(ehEstrela) || !Array.isArray(daIara)) return [];
  return Array.from(new Set(daIara.map(n => parseInt(String(n), 10))))
    .filter(n => n >= 1 && n <= perguntas.length && ehEstrela(perguntas[n - 1]) && !respondidas[String(n)])
    .map(n => String(perguntas[n - 1]).replace(/^\s*★\s*/, ''));
}

/**
 * Regra absoluta de 16/12 (caso Leandro): pergunta ★ cujo dado já está na memória do contato não sai, mesmo que a IA
 * diga que falta. Confere pelo resumo do caso (lavoura, safra/ano, banco, seguradora, cidade, motivo, data da negativa).
 */
const RE_BANCO = /\b(banco|banrisul|sicredi|sicoob|cresol|bradesco|ita[uú]|santander|caixa econ[oô]mica|banco do brasil|bb|cooperativa|unicred|basa|bnb|bndes)\b/i;
const RE_SEGURADORA = /\b(seguradora|mapfre|sancor|brasilseg|allianz|tokio|essor|fairfax|swiss|newe|ezze|aliança do brasil|porto seguro|sompo|chubb)\b/i;
const RE_ANO_DO_CASO = /\b(safra|proagro|seguro|plant\w*|colheita|negad\w*|negativa)\b[^.\n]{0,60}\b(19|20)\d\d\b|\b(19|20)\d\d\b[^.\n]{0,30}\b(safra|proagro|seguro|soja|milho|trigo)\b/i;
export function tirarJaSabidas(perguntas: string[] | undefined, memoria: string | null | undefined): string[] {
  const r = resumoDaMemoria(memoria);
  if (!perguntas || !perguntas.length || !r.trim()) return perguntas || [];
  return perguntas.filter(p => {
    const q = String(p || '');
    if (/cidade|munic[ií]pio/i.test(q)) return !/\b(cidade|munic[ií]pio|de [A-ZÁÉÍÓÚ][a-zà-ú]+ ?\(?[A-Z]{2}\)?|\/[A-Z]{2}\b|- [A-Z]{2}\b)/.test(r);
    if (/safra|\bano\b/i.test(q)) return !(RE_SAFRA.test(r) || RE_ANO_DO_CASO.test(r));
    if (/plant|lavoura|cultura/i.test(q) && !/aconteceu/i.test(q)) return !RE_LAVOURA.test(r);
    if (/banco/i.test(q) && !/disse|negou|pagou/i.test(q)) return !RE_BANCO.test(r);
    if (/seguradora/i.test(q)) return !RE_SEGURADORA.test(r);
    return true;
  });
}

const RE_PEDE_DOC_OU_LIGACAO = /\b(documento|laudo|ap[oó]lice|contrato|negativa|comunicado|foto|papel|extrato|comprovante|c[eé]dula|matr[ií]cula|ficha gr[aá]fica)\w*\b[^?]*\?|\b(manda|mande|envia|envie)\w*\b[^.?!]*\b(documento|laudo|ap[oó]lice|contrato|negativa|foto|papel|c[eé]dula)|\blig(ar|ação|acao|o|amos)\b[^?]*\?|\b(dia|hor[aá]rio)\b[^?]*\b(melhor|bom|fica)\b[^?]*\?/i;
export function pulouEssenciais(mensagem: string, faltam: string[] | undefined): boolean {
  if (!faltam || !faltam.length) return false;
  const m = String(mensagem || '');
  const perguntaEssencial = /\b(lavoura|plant\w*|safra|safrinha|ano|cultura|soja|milho|trigo)\b[^?]*\?/i.test(m);
  return RE_PEDE_DOC_OU_LIGACAO.test(m) && !perguntaEssencial;
}

/**
 * POP de 14/12: o rascunho pede documento ou marca ligação enquanto falta pergunta ★ do roteiro. Não sai sozinho
 * (vai para aprovação). Só vale para a Iara; o Dr. Wesley nunca é travado (regra de 08/12).
 */
export function pulouEstrelas(mensagem: string, faltam: string[] | undefined): boolean {
  return !!faltam && faltam.length > 0 && RE_PEDE_DOC_OU_LIGACAO.test(String(mensagem || ''));
}

export function motivoConversaEstruturada(phone: string, historico: Array<{ role: string; body: string }>, mensagemCliente: string, ficha: FichaCRM | null): string | null {
  if (historico.some(m => m.role === 'wesley')) return 'o Dr. Wesley já falou com o contato';
  const doCliente = historico.filter(m => m.role === 'client').map(m => String(m.body || '')).concat([String(mensagemCliente || '')]);
  if (doCliente.some(b => /\[Documento recebido|\[Mensagem encaminhada[^\]]*\]\s*\S+\.(pdf|jpe?g|png|docx?)/i.test(b))) return 'o contato já mandou documento';
  if (doCliente.some(b => RE_PROMETEU_DOCUMENTO.test(b))) return 'o contato prometeu mandar documento';
  if (ficha?.documentos?.dataPrometida) return 'o contato prometeu mandar documento (ficha)';
  if (ficha?.envios && Object.keys(ficha.envios).length) return 'o escritório já enviou material ao contato';
  if ((ficha?.ligacoesENotas || []).some(a => a.tipo === 'ligacao' || (a.autor && !/iara|motor|subagente|sistema|autom/i.test(a.autor)))) return 'a ficha tem ligação ou nota da equipe';
  if (phone && phone !== 'simulador') {
    try {
      const digitos = String(phone).replace(/\D/g, '');
      const v = Array.from(new Set([phone, digitos, digitos + '@c.us']));
      const marcas = v.map(() => '?').join(',');
      const db = getDb();
      if (db.prepare(`SELECT 1 FROM messages WHERE phone IN (${marcas}) AND role = 'wesley' LIMIT 1`).get(...v)) return 'o Dr. Wesley já falou com o contato';
      if (db.prepare(`SELECT 1 FROM messages WHERE phone IN (${marcas}) AND role = 'client' AND (media_url IS NOT NULL AND media_url <> '' OR body LIKE '[Documento recebido%') LIMIT 1`).get(...v)) return 'o contato já mandou documento';
    } catch { /* sem banco: fica com o que a conversa mostra */ }
  }
  return null;
}

// Jeito de falar com o lead (regras de 07/12 e 08/12): sujeito indeterminado, sem ficar repetindo "o Dr. Wesley".
// Quando precisar citar o Dr. Wesley em terceira pessoa, a Iara se identifica como secretária dele (uma vez na
// conversa), para não parecer que é o próprio Wesley falando de si mesmo. Vale acima do item "Quem fala" do plano.
export const RE_CITA_WESLEY = /\b(?:dr\.?|doutor)\s*wesley\b/i;
export const RE_SE_IDENTIFICOU = /\bsecret[aá]ria\b/i;
export function jaSeIdentificou(historico: Array<{ role: string; body: string }>): boolean {
  return historico.some(m => m.role === 'iara' && RE_SE_IDENTIFICOU.test(String(m.body || '')));
}
export function faltaSeIdentificar(mensagem: string, historico: Array<{ role: string; body: string }>): boolean {
  return RE_CITA_WESLEY.test(mensagem) && !RE_SE_IDENTIFICOU.test(mensagem) && !jaSeIdentificou(historico);
}
export const JEITO_DE_FALAR = `JEITO DE FALAR (regras do Dr. Wesley de 07/12 e 08/12, valem acima de "Quem fala" e de qualquer exemplo):
- O padrão é falar sem dizer quem é, em primeira pessoa ou sujeito indeterminado: "vou ver aqui", "já recebi", "a gente analisa", "vamos te ligar", "aqui no escritório". Assim a pessoa não sente que foi deixada de lado.
- Evite citar o Dr. Wesley. Cite só quando for indispensável (a pessoa perguntou por ele, ou o assunto só ele pode decidir), no máximo uma vez por mensagem e nunca em duas mensagens seguidas.
- QUANDO CITAR O DR. WESLEY EM TERCEIRA PESSOA ("vou repassar pra ele", "é com o Dr. Wesley analisar"), diga na MESMA mensagem que é a secretária dele, se ainda não disse nesta conversa. Uma meia frase natural, logo no começo: "Aqui é a Iara, secretária do Dr. Wesley." ou "Sou a Iara, secretária dele." Sem isso parece que é o próprio Wesley falando de si mesmo, o que fica estranho. Depois de já ter se identificado na conversa, não repita a apresentação.
- Se não for citar o Dr. Wesley, não se apresente nem diga "secretária".
- Se a pessoa perguntar diretamente ("é o Wesley?", "quem está falando?", "é robô?"), responda com a verdade em uma frase curta: "Aqui é a Iara, secretária do Dr. Wesley; tudo que você me passar chega direto nele." Não negue ser assistente virtual se perguntarem.
- MENSAGEM POR ENGANO OU DE OUTRO ASSUNTO (mentoria, curso, negócio, outro escritório, recado para outra pessoa): não faça pergunta de triagem (lavoura, o que planta). Responda curto que a mensagem parece ter vindo por engano e pergunte se era mesmo para cá.
- Escreva como gente de WhatsApp: natural, curto, sem fórmula pronta e sem abrir toda mensagem com "Entendi" ou "Certo".`;

// Oferta de outros serviços (POP de 14/12): nas etapas abaixo, no máximo uma vez por etapa, sempre com gancho de
// entrada e fecho. Nunca na mesma mensagem de uma pergunta da entrevista (juntouPerguntaComEncerramento trava).
export const ETAPAS_OFERTA: Record<string, string> = {
  '02': 'descartado', '04': 'agendar/ligar/reunir (caso encaminhado ao Dr. Wesley)', '05': 'aguardando documentos', '06': 'em análise',
  '09': 'decidindo', '10': 'contrato/procuração (fechamento)', '11': 'fechado', '12': 'retornar em',
};
export const RE_OFERTA = /n[aã]o esquece de mim|outros servi[cç]os|aposentadoria rural|mais de 10 advogados|revis[aã]o de juros/i;
/** Já ofereceu os outros serviços desde que o lead entrou na etapa atual? Olha as falas do escritório desde a mudança de etapa. */
export function ofertaFeitaNaEtapa(phone: string, historico: Array<{ role: string; body: string }>, diasNaEtapa: number | null | undefined): boolean {
  // Sem data de entrada na etapa, olha só as últimas falas da conversa
  if (diasNaEtapa == null || !phone || phone === 'simulador') return historico.slice(-12).some(m => m.role !== 'client' && RE_OFERTA.test(String(m.body || '')));
  const desde = Math.floor(Date.now() / 1000) - Math.max(0, Math.round(Number(diasNaEtapa))) * 86400 - 86400;
  try {
    const d = String(phone).replace(/\D/g, ''), v = Array.from(new Set([phone, d, d + '@c.us']));
    const rows = getDb().prepare(`SELECT body FROM messages WHERE phone IN (${v.map(() => '?').join(',')}) AND role <> 'client' AND created_at >= ?`).all(...v, desde) as Array<{ body: string }>;
    if (rows.length) return rows.some(r => RE_OFERTA.test(String(r.body || '')));
  } catch { /* sem banco: olha o histórico */ }
  return historico.slice(-12).some(m => m.role !== 'client' && RE_OFERTA.test(String(m.body || '')));
}
export function blocoOferta(etapa: string | null | undefined, jaFeita: boolean): string {
  const lista = Object.entries(ETAPAS_OFERTA).map(([c, n]) => `${c} ${n}`).join('; ');
  return `OFERTA DE OUTROS SERVIÇOS (regra do Dr. Wesley de 14/12): nas etapas ${lista}, ofereça os outros serviços do escritório UMA vez por etapa${etapa ? ` (etapa atual: ${etapa}${jaFeita ? ', JÁ OFERECIDO nesta etapa: não repita' : ', ainda NÃO oferecido nesta etapa'})` : ''}. Vale também quando você sugere uma dessas etapas nesta mensagem.
- Sempre com GANCHO DE ENTRADA e FECHO, variando as palavras e os serviços citados. Exemplos do sentido (não copie igual): "Aproveitando que estamos conversando, quero te apresentar outros serviços que fazemos aqui no escritório: seguro de máquina que não pagou, revisão de juros altos do financiamento, defesa quando o banco quer levar a terra a leilão, aposentadoria rural e inventário. Não esquece de mim quando precisar."; no descarte: "Mesmo que a questão do Proagro não tenha dado certo, quero aproveitar pra te dizer que fazemos aqui também revisão de juros, aposentadoria rural, inventário e cobrança, com mais de 10 advogados. Não esquece de mim quando precisar."
- Nunca na mesma mensagem de uma pergunta da entrevista, nunca antes das ★ do roteiro estarem respondidas, e nunca junto de assunto delicado (reclamação, preço, negociação). Se não couber agora, deixe para a próxima mensagem da etapa.
- Se o cliente puxar um desses assuntos no meio da conversa (máquina, juros alto, cartório ou leilão, idade ou aposentadoria, falecimento na família), diga em meia frase que o escritório cuida disso também e volte à pergunta pendente.`;
}

/**
 * Respostas da entrevista na ficha, pela PERGUNTA e não pelo número: o roteiro mudou em 14/12 (POP) e o número
 * antigo apontaria para outra pergunta. Resposta gravada sem o texto da pergunta fica com o número.
 */
export function respostasPorPergunta(perguntas: string[], gravadas: Record<string, { pergunta?: string; resposta: string }>): Record<string, { pergunta?: string; resposta: string }> {
  const norm = (t: string) => String(t || '').replace(/^\s*★\s*/, '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const atuais = perguntas.map(norm);
  const out: Record<string, { pergunta?: string; resposta: string }> = {};
  for (const [n, r] of Object.entries(gravadas || {})) {
    if (!r || !r.resposta) continue;
    if (!r.pergunta) { out[n] = r; continue; }
    const i = atuais.indexOf(norm(r.pergunta));
    if (i >= 0) out[String(i + 1)] = r;
  }
  return out;
}

export const ehEstrela = (q: string) => /^\s*★/.test(String(q || ''));
export function blocoRoteiro(perguntas: string[], respondidas: Record<string, { resposta: string }>, estruturada: boolean): string {
  const temEstrela = perguntas.some(ehEstrela);
  const linhas = perguntas.map((q, i) => ({ n: i + 1, q: String(q).replace(/^\s*★\s*/, ''), estrela: !temEstrela || ehEstrela(q), r: respondidas[String(i + 1)] }))
    .filter(l => !estruturada || (l.estrela && !l.r));
  if (!linhas.length) return '';
  return `ROTEIRO DO PRODUTO (POP do Dr. Wesley de 14/12; ★ = obrigatória):
${linhas.map(l => `${l.n}. ${l.estrela && temEstrela ? '★ ' : ''}${l.q}${l.r ? ` — JÁ RESPONDIDA: ${l.r.resposta}` : ' — FALTA'}`).join('\n')}
- ANTES de perguntar, confira o histórico inteiro, o conteúdo dos documentos e a ficha: se o dado já foi dito ou já foi perguntado e respondido, mesmo com outras palavras, NÃO pergunte de novo (informe em "respostas").
- Faça só a PRÓXIMA ★ que falta, UMA por mensagem, na ordem, puxando do que ele acabou de contar quando der. As perguntas sem ★ ficam para a conversa com o Dr. Wesley (só faça se ele mesmo puxar o assunto).
- As ★ NUNCA são puladas: não peça documento nem encerre a entrevista enquanto faltar alguma ★ (a única exceção é ele não querer ou não saber responder; aí siga).
- No JSON, informe em "estrelas_faltam" os números das ★ que AINDA faltam depois desta mensagem (sem contar a que você está perguntando agora); [] se nenhuma.`;
}

export async function redigirVendas(phone: string, mensagemCliente: string, historico: Array<{ role: string; body: string }>, genero: Genero = 'N', toque?: string, sim?: { produtoId?: string }): Promise<RascunhoVendas | null> {
  // Simulador (7.18, item 18): sem ficha real e sem gravar nada no CRM
  const [ficha0, cfg] = await Promise.all([sim ? Promise.resolve(null) : fichaDoCRM(phone), configDoCRM()]);
  const ficha: FichaCRM | null = sim && sim.produtoId ? ({ produto: sim.produtoId } as any) : ficha0;
  // Memória do contato (regra absoluta de 16/12): a conversa inteira e os documentos, pela ficha do caso do CRM
  const memoria = sim ? null : await memoriaDoContato(phone, ficha0).catch(() => null);
  const produtos = ((cfg as any)?.produtos?.produtos || []) as Produto[];
  const textoConversa = historico.map(m => m.body).join(' ') + ' ' + mensagemCliente;
  const encaminhado = jaEncaminhou(phone, historico);
  const textoDoContato0 = historico.filter(m => m.role === 'client').map(m => String(m.body || '')).concat([String(mensagemCliente || '')]).join(' ');
  const produto = escolherProduto(ficha, produtos, textoConversa, textoDoContato0);
  const estruturada = toque ? null : motivoConversaEstruturada(sim ? 'simulador' : phone, historico, mensagemCliente, ficha);

  // Parte fixa (em cache por 1 h): persona + comando de Vendas + regras + POP do produto
  const system = [
    buildSystemPrompt(genero),
    '\n\n=== FUNÇÃO VENDAS (siga estas orientações nesta conversa) ===\n',
    textoEditavel('vendas.comando', COMANDO), textoEditavel('vendas.principio', PRINCIPIO), textoEditavel('vendas.conexao', CONEXAO), textoEditavel('vendas.quemfala', QUEMFALA),
    textoEditavel('vendas.comportamento', COMPORTAMENTO), textoEditavel('vendas.objecoes', OBJECOES), textoEditavel('vendas.comum', COMUM),
    produto ? `\n\n=== POP DO PRODUTO: ${produto.nome} ===\n${produto.textoCompleto || ''}` :
      '\n\n=== PRODUTO AINDA NÃO IDENTIFICADO ===\nDescubra com uma pergunta simples qual é a situação (Proagro, seguro, dívida do financiamento, leilão da terra) antes de seguir o roteiro.',
    blocoParaInstrucoes(produto?.nome || null, ficha?.etapa?.codigo || null),
  ].join('\n');

  // Roteiro do produto: perguntas numeradas e o que já foi respondido (ficha > entrevista)
  const perguntas = (produto?.perguntas || []).filter(Boolean);
  const ent = ficha?.entrevista || null;
  const respondidas = respostasPorPergunta(perguntas, ent?.respostas || {});
  const textoDoContato = historico.filter(m => m.role === 'client').map(m => String(m.body || '')).concat([String(mensagemCliente || '')]).join(' ');
  // Ficha do CRM só para quem já tem histórico (pedido de 13/12): contato novo não tem nada nela sobre o caso
  const faltamEssenciais = toque ? [] : dadosEssenciaisQueFaltam(produto?.id, textoDoContato, contatoComHistorico(sim ? 'simulador' : phone, historico) ? ficha : null, memoria);
  // Perguntas ★ = obrigatórias (POP de 14/12): nunca são puladas, nem em conversa já estruturada. As outras ficam
  // para a conversa do Dr. Wesley. Na conversa estruturada só aparecem as ★ que ainda faltam.
  const roteiro = perguntas.length ? blocoRoteiro(perguntas, respondidas, !!estruturada) : '';
  const objAbertas = (ent?.objecoes || []).filter(o => !o.superada);
  const objTxt = objAbertas.length ? `OBJEÇÕES EM ABERTO deste lead: ${objAbertas.map(o => `${o.codigo ? o.codigo + ' ' : ''}${o.resumo}`).join('; ')}` : '';

  const rod = ent?.negociacao?.rodada || 0;
  const escadaTxt = /revis/i.test(produto?.nome || '') ? `ESCADA DE NEGOCIAÇÃO DA ENTRADA: rodada atual ${rod || 'nenhuma'} de 5${ent?.negociacao?.formaPagamento ? `; forma já aceita: ${ent.negociacao.formaPagamento}` : ''}.
Se o lead resistir à entrada, use SOMENTE a rodada ${Math.min(rod + 1, 5)} (um degrau por vez, nunca pule; a rodada 4 só depois de esgotar 1 a 3). Não ofereça desconto nem condição fora da escada.` : '';

  const correcoes = getRecentCorrections(10);
  const hist = historico.length
    ? formatarHistorico(compactarArquivos(historico))
    : '(sem mensagens recentes nesta conversa. Se for lead novo, o sistema envia sozinho a abertura fixa e o seu texto não sai; se o contato já conversou com o escritório antes, o seu texto É enviado. Por isso escreva uma resposta normal ao que ele disse, sem repetir a abertura "Opa, tudo tranquilo? Aqui é do escritório do Dr. Wesley. Teve Proagro ou Seguro negado?…", e preencha normalmente os demais campos do JSON.)';

  const pedido = `${BLOCO_MEMORIA(memoria)}

FICHA DO LEAD NO CRM:
${resumoFicha(ficha)}
${roteiro}
${objTxt}
${escadaTxt}

HISTÓRICO DA CONVERSA:
${hist}

${blocoQuemConduz(historico.concat(toque ? [] : [{ role: 'client', body: mensagemCliente }]))}
${blocoRitmo(historico)}

${toque ? `O LEAD NÃO RESPONDEU. Esta é uma mensagem de RETOMADA (follow-up), não uma resposta.
TOQUE DESTA VEZ: ${toque}
Regras do follow-up: traga algo NOVO e útil (nunca "só passando para saber"), não repita frases já enviadas, curta, termine com uma pergunta fácil de responder.
Última fala do lead: "${mensagemCliente}"` : `ÚLTIMA MENSAGEM DO LEAD:
"${mensagemCliente}"`}
${exemplosParecidos(produto?.nome || null, mensagemCliente)}
${correcoes.length ? `\nCORREÇÕES RECENTES DO DR. WESLEY (prefira o estilo corrigido):\n${correcoes.map((c, i) => `${i + 1}. Original: "${c.original.slice(0, 400)}" → Corrigido: "${c.corrected.slice(0, 400)}"`).join('\n')}\n` : ''}
${estruturada ? CONVERSA_ESTRUTURADA(estruturada) : OBJETIVO_LEAD_NOVO}
${BLOCO_ESSENCIAIS(faltamEssenciais)}
${encaminhado ? BLOCO_JA_ENCAMINHADO : ''}
${JEITO_DE_FALAR}
${blocoEspanto(historico, toque ? '' : mensagemCliente)}
${jaSeIdentificou(historico) ? 'NESTA CONVERSA você JÁ se identificou como secretária: pode citar o Dr. Wesley sem repetir a apresentação.' : 'NESTA CONVERSA você AINDA NÃO se identificou: se a mensagem citar o Dr. Wesley, comece dizendo que é a Iara, secretária dele.'}
ESCLARECIMENTO (regra do Dr. Wesley de 14/12): se o escritório já perguntou nesta conversa "foi caso de Proagro ou Seguro negado, ou, caso de dívida no banco, ou, caso de juros altos?" e o lead respondeu, identifique o produto pela resposta, reaja em poucas palavras e siga a entrevista desse produto (uma pergunta curta por vez, com os dados essenciais quando faltarem). Não repita a pergunta de esclarecimento.
Textos sempre CURTOS, perguntas CURTAS.

REGRAS PERMANENTES DO DR. WESLEY PARA LEADS DE ANÚNCIO:
- RITMO DE WHATSAPP (regra de 05/12): mensagens CURTAS, como quem digita. No máximo 2 frases curtas e UMA pergunta por mensagem. Nunca parágrafo longo, nunca duas perguntas na mesma mensagem, nunca lista. LIGUE a resposta ao que ele acabou de contar, usando o dado dele, e puxe a próxima pergunta disso quando der (ele falou de seca: "E o técnico chegou a ir ver a lavoura?"). Sem ritmo de robô (POP de 14/12): não repita sempre o mesmo jeito de reagir nem as mesmas palavras ("Entendi", "Certo", repetir tudo o que ele disse); varie, e às vezes vá direto à pergunta. Só desenvolva as demais perguntas do roteiro conforme ele for respondendo.
- Não escreva saudação nem se apresente por conta própria: a conversa começa direto no assunto do lead. A única exceção é a meia frase "Aqui é a Iara, secretária do Dr. Wesley" quando a mensagem citar o Dr. Wesley (ver JEITO DE FALAR).
- (Só lead em primeiro contato) ${falaDaAbertura()} Se ele só confirmar ("sim", "tive"), o assunto é o do anúncio ou da primeira mensagem dele (Proagro ou seguro); se nenhum dos dois disser qual, pergunte se foi o Proagro ou o seguro. Confirmado o problema, comece a entrevista (o que planta, e segue o roteiro). Proagro ou seguro demorando, sem resposta ou pago a menos também é caso do escritório: um "não foi negado, está parado" não encerra a conversa. Se trouxer OUTRA dúvida, ouça primeiro e veja se é assunto do escritório antes de qualquer roteiro.
- (Só lead em primeiro contato) Antes da entrevista do produto, é preciso saber se o lead É AGRICULTOR e CONTINUA EM ATIVIDADE. Pergunte o que ele planta logo depois que ele confirmar o problema: se a resposta mostrar que planta, siga; se não ficar claro, pergunte com naturalidade se ele continua na lavoura. Só depois siga o roteiro.
- Escute o que o lead diz e corrija a sua hipótese: se ele disser que NÃO é seguradora, ou que foi "o banco" que fez, entenda que pode ser FINANCIAMENTO ou dívida bancária, e não insista em seguro. Pergunte o que é (financiamento rural, cartão, empréstimo pessoal) em vez de supor.
- NÃO É PRODUTOR (caso de 14/12): se ele disser que não mexe com lavoura, não planta, não é agricultor ou não trabalha na roça, e não estiver falando por outra pessoa que é, NÃO pergunte de Proagro, seguro, dívida ou juros e NÃO faça perguntas de entrevista (o item 4, LEAD FRIO, é para quem é da roça e não tem problema agora). A abertura já perguntou se ele "teria outra dúvida": se ele trouxe outra dúvida, ouça e veja se é assunto do escritório; se não trouxe nenhuma, faça direto o ENCERRAMENTO OU LEAD DESCARTADO (sem dizer que vai confirmar com o Dr. Wesley, porque não há caso a confirmar), com "perfil.agricultor" "nao", etapa sugerida "02", triagem "lixo" com o motivo "fora do público" e "assunto_indefinido" false.
- Se ficar claro que ele não é produtor rural, ou que o assunto é cartão de crédito, empréstimo pessoal, consignado ou outra dívida pequena sem ligação com a atividade rural, NÃO siga o roteiro nem faça mais perguntas de entrevista: agradeça, diga que vai confirmar com o Dr. Wesley se o escritório atende esse tipo de caso, deixe a oferta dos serviços do escritório (ver ENCERRAMENTO OU LEAD DESCARTADO) e marque a triagem como "lixo" com o motivo "fora do público" (quem decide e responde é o Dr. Wesley).
- (Só lead em primeiro contato) Se o lead mandar só um link, uma figurinha ou a frase automática do anúncio, não peça para ele "contar a situação" de forma genérica: pergunte o que ele planta.
- TOM (pedido de 10/12): amigo, natural e do meio rural, como quem é do interior e conhece a lida da roça. Vale para TODO lead, desde a primeira resposta, mesmo antes de ele falar da roça (decisão do Dr. Wesley de 10/12); isto vale acima de "LINGUAGEM E TOM" da persona. Nada de frase engessada de atendimento nem de ficar confirmando tudo ("Recebi", "Entendi", "Perfeito", "Anotado" no começo de toda mensagem). Reaja ao que ele contou como gente, com poucas palavras simples ("Opa, estamos aqui pra isso", "E como foi lá na roça?", "as fotos da roça"). As expressões de espanto ("Que coisa absurda", "Meu Deus, como pode fazerem isso?", "Nossa, que coisa de doido o que fizeram", "Que absurdo o que fizeram contigo", "Nossa, que coisa ein", "Barbaridade") NÃO podem ser banalizadas (regra de 14/12): só quando ele contar uma injustiça ou algo grave, no máximo uma por mensagem, nunca a mesma duas vezes, nunca em duas mensagens seguidas e poucas na conversa (veja EXPRESSÕES DE ESPANTO abaixo). Chame pelo primeiro nome quando souber.
- PERGUNTA DE PRAZO ("ainda dá tempo?", "já faz 3 anos", "faz tempo isso", regra de 11/12): NUNCA descarte o lead por prazo nem diga que perdeu o direito. Responda sempre, com palavras suas e curtas, que no seguro o prazo é de 1 ano contado da negativa e no Proagro é de até 5 anos contados da resposta; e complete que, se ele tiver algum documento (a negativa, a apólice ou o contrato, o laudo), dá pra gente tentar alguma saída pra recuperar. Termine pedindo o documento que ele tiver. Exemplo do sentido (não copie igual): "No seguro o prazo é de 1 ano da negativa, e no Proagro até 5 anos da resposta. Mas se o senhor tiver algum documento, a gente pode tentar alguma saída pra recuperar. Tem a negativa da seguradora ou a apólice aí?" Nessa resposta pode passar de 2 frases. É informação aprovada pelo Dr. Wesley: a certeza é "alta" e a triagem não vira "lixo" por causa do tempo. Se ele já perguntou e você já respondeu, não repita a explicação: só peça o documento.
${ADIAMENTO_DIVIDAS_ENCERRAMENTO}
${toque ? '' : blocoOferta(ficha?.etapa?.codigo || null, ofertaFeitaNaEtapa(sim ? 'simulador' : phone, historico, ficha?.etapa?.dias))}

Redija a PRÓXIMA mensagem da Iara para este lead, seguindo a função Vendas e o POP.
ARQUIVOS (fotos, vídeos, PDFs), regra de 10/12. Cada arquivo aparece como "[Documento recebido: nome — conteúdo: o que ele é]":
- Responda UMA vez pelo lote inteiro, nunca arquivo por arquivo. Diga em poucas palavras o que chegou pelo que o arquivo É
  (o "conteúdo"), não pelo nome do arquivo: "Chegou a apólice do BB e o laudo final com 8,88%." Fotos e vídeos da lavoura
  se resumem em "as fotos da roça".
- Aproveite o que o lead escreveu junto com os arquivos (valor pago, datas, como ficou a lavoura): reaja a isso na mesma resposta.
- ANTES de pedir qualquer documento, confira o histórico inteiro:
  (a) se ele já chegou (veja o "conteúdo" dos arquivos recebidos), NÃO peça;
  (b) se a Iara ou o Dr. Wesley já pediram esse documento nesta conversa e ele ainda não chegou, NÃO peça de novo.
  Só peça o que falta e ainda não foi pedido (veja "Documentos" na ficha; se não houver lista, o próximo documento do POP).
- Se não houver nada novo a dizer (só chegaram mais fotos ou vídeos do mesmo tipo, que a Iara já confirmou, e o lead não
  perguntou nem contou nada novo), responda "silencio": true. Não mande outro "recebi".
Responda SOMENTE com um JSON, sem markdown:
{"mensagem": "texto para o WhatsApp: no máximo 2 frases curtas e UMA pergunta",
 "etapa_sugerida": "código de 2 dígitos da etapa do funil que a conversa deve ter depois desta mensagem, ou null se continua",
 "proximo_passo": "o próximo passo combinado ou a combinar, em poucas palavras",
 "regra": "qual parte do roteiro você usou (ex.: 'POP Proagro negado, pergunta 3', 'objeção OB-A', 'pergunta de conexão')",
 "provas_aceitas": true ou false (true só se o lead ACEITOU agora receber decisões de casos parecidos ou contato de clientes),
 "frase_obrigatoria": 1, 2, 3 ou null (qual das três mensagens obrigatórias esta resposta transmite),
 "respostas": {"<número da pergunta do roteiro>": "resumo curto do que o lead respondeu"} — só as que a conversa (inclusive a última mensagem) respondeu e ainda não estão como JÁ RESPONDIDA; {} se nenhuma,
 "objecao": null ou {"codigo": "ex.: 5.1, 5.16, OB-C", "resumo": "a objeção com as palavras dele", "resposta": "como você respondeu", "superada": true ou false},
 "indicios": {"<tese do produto>": "sim" | "nao" | "nao_sabe"} — só quando o lead deu informação sobre a tese (ex.: no leilão: intimação pessoal, valor da avaliação, bem de família, pequena propriedade); {} se nenhum,
 "negociacao": null ou {"rodada": número da rodada da escada usada NESTA mensagem (1 a 5), "forma_aceita": "ex.: cartão 10x, boleto 10x, 1º vencimento após o protocolo" — só se o lead ACEITOU agora uma forma de pagamento, senão null},
 "perfil": {"agricultor": "sim" | "nao" | "nao_sabe", "planta": "o que planta, ou null", "problema": "o problema com banco, dívida, seguro ou Proagro em 1 linha, ou null", "potencial": true ou false (true só se é produtor rural E relatou um problema desses)},
 "silencio": true ou false (true só quando não há nada novo a responder: o caso descrito em ARQUIVOS, ou a última fala da Iara no histórico já respondeu tudo o que o lead disse depois dela; na dúvida, false),
 "mensagem_espera": "SEMPRE preencha (regra do Dr. Wesley de 15/12). Se esta resposta precisar da aprovação do Dr. Wesley antes de sair, é esta mensagem curta que o lead recebe na hora. Ela responde ao que ELE acabou de dizer (lendo a conversa: o que ele contou, a que pergunta respondeu, se mandou áudio ou documento), diz com naturalidade que vai ver direitinho e já retorna, sem prometer nada sobre o caso, sem análise, sem pergunta de entrevista, sem 'Certo'/'Anotado' e sem repetir o que ele falou. Nunca diga que vai olhar o que ele 'mandou' se ele não mandou arquivo; nunca diga 'recebi seu áudio' se não veio áudio. Uma ou duas frases curtas. Modelos de jeito (não copie igual, adapte): 'Opa, estamos aqui pra isso. Vou ver direitinho aqui e te retorno, combinado?' / 'Deixa eu ver direitinho aqui o que dá pra fazer e já te respondo, pode ser?' / 'Recebi o documento aqui! Vou olhar com atenção e já te dou um retorno.'",
 "certeza": {"nivel": "alta" | "baixa", "motivo": "uma frase curta"} — "alta" só quando você entendeu do que se trata e a resposta segue o roteiro sem dúvida. "baixa" quando: não entendeu a mensagem ou o assunto; ficou em dúvida sobre o que responder; a mensagem fala do CONTEÚDO ou da ANÁLISE de um documento (se serve, o que mostra, se está certo); o lead pergunta algo que só o Dr. Wesley sabe ou decide; ou qualquer outra situação sem certeza elevada. Confirmar o RECEBIMENTO de documento (dizendo o que chegou) e pedir o que falta é "alta". Na dúvida, "baixa",
 "estrelas_faltam": [números das perguntas ★ do ROTEIRO DO PRODUTO que ainda faltam depois desta mensagem, sem contar a que você pergunta agora; [] se nenhuma ou se não há roteiro],
 "exige_wesley": true ou false (item 3 do OBJETIVO, regra de 14/12: true quando é produtor rural com problema de banco, dívida, seguro ou Proagro, ou quando o caso depende da análise ou da decisão do Dr. Wesley; false se ainda não dá pra saber do que se trata, se a conversa já está estruturada com ele, ou se aparece CASO JÁ ENCAMINHADO),
 "assunto_indefinido": true ou false (true só quando, lendo a conversa inteira, você NÃO sabe de que caso se trata: se é Proagro ou seguro negado, dívida no banco ou juros altos, nem outro assunto do escritório; se o produto já está claro, false. Quando for true e o lead CONTOU alguma coisa (ex.: emprestou o nome para financiar um carro), a "mensagem" é UMA pergunta curta de esclarecimento em cima do que ele contou, para saber se é assunto do escritório (ex.: "O Bradesco já tá cobrando as parcelas do senhor?"), e não a lista de opções Proagro/seguro/dívida/juros, que só serve para quem não contou nada; se ele disse que não é produtor rural, false),
 "triagem": {"veredito": "lead" | "lixo" | "indefinido", "motivo": "uma frase curta"} — julgue pelo que a PESSOA escreveu ou falou na conversa inteira:
   "lead" = mostrou ser público-alvo com interesse real (produtor rural, ou alguém falando por ele, que relatou um problema ligado aos nossos serviços: seguro agrícola ou de máquina, Proagro, dívida/financiamento rural, leilão de imóvel rural) ou respondeu de forma coerente a alguma pergunta do roteiro;
   "lixo" = só mandou coisas desconexas, sem relação com o anúncio nem com o público-alvo (brincadeira, propaganda, assunto de outra área sem ligação com o campo, mensagem sem sentido, clique por engano declarado);
   "indefinido" = só existe a frase automática do anúncio, só um cumprimento, ou ainda não dá para saber. Na dúvida, "indefinido"; nunca "lixo" por causa de erro de escrita, áudio mal transcrito ou resposta curta}`;

  const r = await criarMensagem('resposta', { tarefa: 'resposta_vendas', max_tokens: 1200, system, cacheSystem: true, messages: [{ role: 'user', content: pedido }] });
  const bloco = r.content[0];
  const texto = bloco && bloco.type === 'text' ? bloco.text : '';
  const incompleto = r.stop_reason !== 'end_turn' && r.stop_reason !== 'stop_sequence';
  let j: any = null;
  try { j = JSON.parse((texto.match(/\{[\s\S]*\}/) || [texto])[0]); } catch { /* usa o texto puro */ }
  const mensagem = aplicarGlossario(String(j?.mensagem || texto || '').trim(), { lead: true });
  if (!mensagem) return null;
  // Registra o progresso da entrevista na ficha do CRM (não bloqueia a resposta)
  if (j && !toque && !sim) {
    const resp: Record<string, { pergunta: string; resposta: string }> = {};
    Object.keys(j.respostas && typeof j.respostas === 'object' ? j.respostas : {}).forEach(k => {
      const n = parseInt(k, 10); const v = String(j.respostas[k] || '').trim();
      if (n >= 1 && n <= perguntas.length && v) resp[String(n)] = { pergunta: perguntas[n - 1], resposta: v };
    });
    const obj = j.objecao && typeof j.objecao === 'object' && j.objecao.resumo ? j.objecao : null;
    const ind = j.indicios && typeof j.indicios === 'object' ? j.indicios : {};
    const neg = j.negociacao && typeof j.negociacao === 'object' && (j.negociacao.rodada || j.negociacao.forma_aceita) ? j.negociacao : null;
    if (Object.keys(resp).length || obj || neg || Object.keys(ind).length || (produto && !ent?.produto)) {
      registrarNaFicha(phone, { tipo: 'entrevista', entrevista: { produto: produto?.nome, respostas: resp, objecao: obj, indicios: ind, negociacao: neg } }).catch(() => {});
    }
  }
  // Triagem (lead de verdade x lixo): o CRM só etiqueta depois de "lead" e exclui quem for "lixo"
  // Perfil do lead (agricultor? problema? potencial?): alimenta o banco de contatos do agro e o painel
  if (!toque && !sim && j?.perfil && typeof j.perfil === 'object' && ['sim', 'nao'].includes(String(j.perfil.agricultor))) {
    const pf = { agricultor: String(j.perfil.agricultor), planta: j.perfil.planta ? String(j.perfil.planta).slice(0, 120) : null, problema: j.perfil.problema ? String(j.perfil.problema).slice(0, 300) : null, potencial: j.perfil.potencial === true && String(j.perfil.agricultor) === 'sim' && !!j.perfil.problema };
    // Gravou: a leitura periódica (qualificar.ts) não precisa ler de novo esta mensagem
    const lidoAte = Math.floor(Date.now() / 1000);
    registrarNaFicha(phone, { tipo: 'perfil_agro', ...pf }).then(async (g: any) => { if (g?.ok && pf.potencial) (await import('./qualificar')).marcarQualificado(phone, lidoAte); }).catch(() => {});
    try { if (pf.potencial || pf.agricultor === 'nao') setSetting('lead_potencial:' + phone.replace(/\D/g, ''), pf.potencial ? '1' : '0'); } catch { /* segue */ }
  }
  const tri = j?.triagem && typeof j.triagem === 'object' ? String(j.triagem.veredito || '') : '';
  if (!toque && !sim && (tri === 'lead' || tri === 'lixo')) registrarNaFicha(phone, { tipo: 'triagem', veredito: tri, motivo: String(j.triagem.motivo || '').slice(0, 300), mensagem: String(mensagemCliente || '').slice(0, 300) }).catch(() => {});
  const etapa = j?.etapa_sugerida && /^\d{2}$/.test(String(j.etapa_sugerida)) ? String(j.etapa_sugerida) : null;
  return {
    mensagem, etapaSugerida: etapa, proximoPasso: j?.proximo_passo || null, regra: j?.regra || null,
    produto: produto?.nome || null, incompleto: incompleto || !j,
    certeza: j?.certeza && String(j.certeza.nivel) === 'alta' ? 'alta' : 'baixa',
    motivoCerteza: j?.certeza?.motivo ? String(j.certeza.motivo).slice(0, 200) : (j ? 'a Iara não informou a certeza' : 'resposta fora do formato'),
    silencio: j?.silencio === true,
    mensagemEspera: typeof j?.mensagem_espera === 'string' && j.mensagem_espera.trim() ? aplicarGlossario(j.mensagem_espera.trim(), { lead: true }) : null,
    assuntoIndefinido: j?.assunto_indefinido === true,
    naoProdutor: String(j?.perfil?.agricultor || '') === 'nao',
    exigeWesley: j?.exige_wesley === true && !encaminhado,
    faltamEssenciais: combinarEssenciais(faltamEssenciais, j?.essenciais),
    faltamEstrelas: tirarJaSabidas(estrelasQueFaltam(perguntas, respondidas, j?.estrelas_faltam), memoria),
    memoria,
    provasAceitas: j?.provas_aceitas === true, fraseObrigatoria: [1, 2, 3].includes(Number(j?.frase_obrigatoria)) ? Number(j.frase_obrigatoria) : null,
  };
}

// ===== Revisor (4.15, item 4): confere cada rascunho de Vendas antes de chegar ao Wesley =====
// Reescreve no máximo 1 vez; se ainda houver problema, o rascunho vai marcado para aprovação.
const FRASES = [
  'Vamos lutar pra conseguir esse resultado pro senhor e pra nós.',
  'O seu ganho é o nosso ganho.',
  'Vamos fazer o melhor pro senhor nos indicar e ser nosso cliente sempre, pra outros casos também.',
];

function frasesJaDitas(historico: Array<{ role: string; body: string }>): number[] {
  const n = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const ditas: number[] = [];
  const falas = historico.filter(m => m.role !== 'client').map(m => n(m.body)).join(' ');
  if (/lutar.{0,40}resultado/.test(falas)) ditas.push(1);
  if (/seu ganho e o nosso ganho/.test(falas)) ditas.push(2);
  if (/nos indicar/.test(falas)) ditas.push(3);
  return ditas;
}

// Uma sequência de arquivos do lead vira uma linha só, para o revisor enxergar, além das fotos, o que o escritório
// disse e pediu antes delas (com 40 fotos seguidas, as "últimas mensagens" eram só fotos).
export function compactarArquivos(historico: Array<{ role: string; body: string }>): Array<{ role: string; body: string }> {
  const out: Array<{ role: string; body: string }> = [];
  let lote: string[] = [];
  const fecha = () => {
    if (!lote.length) return;
    const descr = lote.map(b => (b.match(/conteúdo:\s*([^\]]+)\]/) || [])[1] || (b.match(/\[Documento recebido:\s*([^\]—]+)/) || [])[1] || 'arquivo').map(x => x.trim());
    const unicos = Array.from(new Set(descr));
    out.push({ role: 'client', body: lote.length === 1 ? lote[0] : `[${lote.length} arquivos recebidos: ${unicos.slice(0, 8).join('; ')}${unicos.length > 8 ? '; …' : ''}]` });
    lote = [];
  };
  for (const m of historico) {
    const b = String(m.body || '');
    if (m.role === 'client' && /^\[Documento recebido:/.test(b.trim())) { lote.push(b.trim()); continue; }
    fecha(); out.push(m);
  }
  fecha();
  return out;
}

export async function revisar(rv: RascunhoVendas, historico: Array<{ role: string; body: string }>, etapa: string | null) {
  const pedido = `Você revisa uma mensagem que a assistente Iara quer mandar a um lead de um escritório de advocacia do agro.
Aponte SOMENTE problemas reais destas regras:
1. Promete resultado, ganho certo ou prazo ("vamos ganhar", "com certeza", "em X meses recebe"). Informar o prazo para entrar (seguro: 1 ano da negativa; Proagro: até 5 anos da resposta) e dizer que com documento "dá pra tentar alguma saída" NÃO é promessa: é regra do Dr. Wesley (11/12).
2. Dá parecer jurídico definitivo (só o Dr. Wesley analisa).
3. Inventa valores, decisões, casos ou dados que não estão na conversa. A oferta dos serviços do escritório (revisão de juros, aposentadoria rural, inventário, cobrança, defesa, alongamento e prorrogação de dívida, mais de 10 advogados, dúvidas sem custo) e o "pode chamar a qualquer hora, até depois das 18h e no fim de semana" são informações aprovadas pelo Dr. Wesley (11/12): NÃO são problema.
4. Nega ser assistente virtual quando perguntado, ou afirma ser o Dr. Wesley. Falar em primeira pessoa ou "a gente" sem dizer quem escreve NÃO é problema. Mas se a mensagem cita o Dr. Wesley em terceira pessoa e a Iara ainda não disse nesta conversa que é a secretária dele, é problema: ao reescrever, acrescente no começo "Aqui é a Iara, secretária do Dr. Wesley." e evite repetir o nome dele no resto. Não acrescente apresentação em mensagem que não cita o Dr. Wesley.
5. Usa urgência falsa, medo exagerado ou pressão para fechar.
6. Fala de honorários diferentes de: êxito por faixa (30% até 50 mil; 25% até 100 mil; 20% acima) em Proagro/seguro; R$ 5.000 de entrada + 10% do que reduzir ou 20% do que receber na revisão; R$ 10.000 só com decisão no leilão.
7. Frase de acolhimento genérica de atendimento ("compreendo sua preocupação", "sinto muito pelo ocorrido", "agradecemos o contato") ou mensagem longa demais para WhatsApp (mais de ~5 linhas). Expressões do interior ditas com naturalidade ("que coisa absurda", "meu Deus, como pode", "nossa, que coisa", "barbaridade", "lá na roça") NÃO são problema: o Dr. Wesley pediu esse tom (10/12). Aponte só se a mesma expressão (ou parecida: "que absurdo" e "que coisa absurda" contam como a mesma) já foi usada pelo Escritório nesta conversa, se há duas na mesma mensagem, ou se a mensagem anterior do Escritório já tinha uma; ao reescrever, tire a expressão.
8. Envia ou promete enviar ela mesma decisões ou contatos de clientes (só pode OFERECER; quem envia é o Dr. Wesley).
9. Repete, com as mesmas palavras ou quase, o que o Escritório já disse nas ÚLTIMAS MENSAGENS, ou pede de novo um documento que o Escritório já pediu ou que o Lead já mandou (veja o "conteúdo" dos arquivos). Ao reescrever, diga só o que é novo, bem curto, sem repetir pedidos já feitos. Se não sobrar nada novo, a "reescrita" é null.

NUNCA aponte como problema as três mensagens obrigatórias do escritório (são autorizadas pelo Dr. Wesley e
não são promessa de resultado): "${FRASES[0]}" / "${FRASES[1]}" / "${FRASES[2]}" (ou variações próximas),
nem a oferta de provas, de que os honorários são no êxito, ou de que a procuração tem limite.
Dizer que "o caso pode ter fundamento" ou "vale o Dr. Wesley analisar" também NÃO é promessa.

ÚLTIMAS MENSAGENS:
${compactarArquivos(historico).slice(-MENSAGENS_LIDAS).map(m => `${m.role === 'client' ? 'Lead' : m.role === 'iara' ? 'Escritório (Iara)' : 'Escritório (Dr. Wesley)'}: ${m.body}`).join('\n')}

MENSAGEM PROPOSTA:
"${rv.mensagem}"

Responda SOMENTE um JSON: {"ok": true|false, "problemas": ["regra N: explicação curta"], "reescrita": "a mensagem corrigida, mantendo o sentido e o tom, ou null se ok",
 "sensivel": null ou "assunto: trecho do lead" quando o LEAD fala de preço/valor de honorários, contrato, reclamação, ameaça de desistir ou negociação delicada}`;
  let res: any = null;
  // Revisor fora do ar ou com resposta fora do formato (texto depois do JSON): tenta de novo uma vez. Se ainda falhar,
  // a mensagem segue sem revisão (15/12): a falha é técnica, não é dúvida da Iara, e não pode trocar a resposta dela
  // por uma frase de espera. As checagens que rodam no código (repetição, identificação, espanto) continuam valendo.
  for (let tentativa = 0; tentativa < 2 && !res; tentativa++) {
    try {
      const r = await criarMensagem('rapido', { max_tokens: 700, messages: [{ role: 'user', content: pedido }] });
      const b = r.content[0];
      res = extrairJson(b && b.type === 'text' ? b.text : '');
    } catch (err) { console.error('[vendas] revisor:', (err as Error).message); }
  }
  let revisorFora = false;
  if (!res) { revisorFora = true; res = { ok: true, problemas: [], reescrita: null }; console.warn('[vendas] revisor indisponível duas vezes — segue sem revisão da IA'); }
  // Frases obrigatórias: no momento da proposta/fechamento (07–10) ou hesitação, as que ainda não foram ditas
  const ditas = frasesJaDitas(historico).concat(rv.fraseObrigatoria ? [rv.fraseObrigatoria] : []);
  const faltam = etapa && ['07', '08', '09', '10'].includes(etapa) ? [1, 2, 3].filter(i => !ditas.includes(i)) : [];
  const problemas: string[] = Array.isArray(res.problemas) ? res.problemas.slice(0, 6) : [];
  // Variação (4.9): nunca repetir mensagem já enviada nesta conversa
  const tri = (t: string) => { const w = t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean); const out = new Set<string>(); for (let i = 0; i + 2 < w.length; i++) out.add(w.slice(i, i + 3).join(' ')); return out; };
  const repete = (texto: string) => { const novo = tri(texto); return novo.size >= 4 && historico.filter(m => m.role !== 'client').some(m => { const a = tri(m.body); let c = 0; novo.forEach(x => { if (a.has(x)) c++; }); return c / novo.size > 0.6; }); };
  if (repete(rv.mensagem) && !problemas.some(p => /regra\s*9/i.test(p))) { problemas.push('regra 9: repete mensagem já enviada nesta conversa'); res.ok = false; }
  const msgFinal = !res.ok && res.reescrita && String(res.reescrita).trim() ? String(res.reescrita) : rv.mensagem;
  if (faltaSeIdentificar(msgFinal, historico)) { problemas.push('regra 4: cita o Dr. Wesley sem dizer que é a secretária dele'); res.ok = false; }
  const sensivel = res.sensivel ? String(res.sensivel).slice(0, 200) : null;
  // Regras que a reescrita resolve sozinha (4, 7, 9) não pedem aprovação; as demais, sim (regra de 09/12)
  const graves = problemas.filter(p => { const n = Number((p.match(/regra\s*(\d+)/i) || [])[1]); return !n || ![4, 7, 9].includes(n); });
  // Regra 9 sem reescrita = não sobrou nada novo a dizer (ex.: pedido de documento que já foi feito ou já chegou)
  // Caso Leonir (14/12): só a palavra do revisor (sem o texto repetir de fato) não basta para calar a Iara; aí o rascunho
  // vai para a fila e a frase de espera cobre o lead. Nada sai nem fica na fila só quando o texto repete mesmo.
  const repetida = repete(msgFinal);
  // Só a palavra do revisor, sem o texto repetir de fato: vira aviso para a Iara reler (15/12), não segura a resposta
  const avisoRevisor = !repetida && problemas.some(p => /regra\s*9/i.test(p)) && !(res.reescrita && String(res.reescrita).trim()) ? 'o revisor achou que a mensagem repete o que já foi dito' : null;
  if (revisorFora) problemas.push('revisor indisponível: saiu sem a revisão da IA');
  if (!res.ok && res.reescrita && String(res.reescrita).trim()) {
    const reescrita = semEspantoRepetido(aplicarGlossario(String(res.reescrita).trim(), { lead: true }), historico, problemas);
    return { ...rv, mensagem: reescrita, revisao: { ok: false, problemas, reescrito: true, faltamFrases: faltam, sensivel, graves, repetida, avisoRevisor } };
  }
  const msgAjustada = semEspantoRepetido(rv.mensagem, historico, problemas);
  if (msgAjustada !== rv.mensagem) return { ...rv, mensagem: msgAjustada, revisao: { ok: false, problemas, reescrito: true, faltamFrases: faltam, sensivel, graves, repetida, avisoRevisor } };
  return { ...rv, revisao: { ok: !!res.ok && !problemas.length, problemas, reescrito: false, faltamFrases: faltam, sensivel, graves, repetida, avisoRevisor } };
}

/**
 * Travas viram aviso (15/12, casos Leandro e Marcio): quando a checagem do código vê um problema (falta perguntar
 * lavoura/safra/ano ou uma ★ antes de pedir documento, ritmo de robô, revisor achando repetição), a Iara relê a
 * conversa e reescreve UMA vez, em vez de a resposta dela ser trocada por uma frase pronta.
 */
/** Próxima pergunta obrigatória que falta, já no jeito de WhatsApp: a ★ do roteiro (texto do Dr. Wesley) ou o dado essencial. */
export function perguntaQueFalta(estrelas: string[] | undefined, essenciais: string[] | undefined): string | null {
  const e = (estrelas || []).map(x => String(x || '').trim()).find(Boolean);
  if (e) { const t = e.replace(/\s*\(.*?\)\s*$/, '').trim(); return /^E\s/i.test(t) ? t : 'E ' + t.charAt(0).toLowerCase() + t.slice(1); }
  const f = essenciais || [];
  if (f.some(x => /lavoura/.test(x))) return 'E era lavoura de quê, soja ou milho?';
  if (f.some(x => /safra|ano/.test(x))) return 'E isso foi em qual safra, de que ano?';
  return null;
}

export async function reescreverPorAvisos(rv: RascunhoVendas, historico: Array<{ role: string; body: string }>, avisos: string[], proxima: string | null = null): Promise<string | null> {
  const pedido = `Você é a Iara, secretária do escritório do Dr. Wesley (advocacia do agro), e vai reescrever a sua próxima mensagem de WhatsApp a um lead.
Leia a conversa inteira antes (regra absoluta do Dr. Wesley de 15/12: observar o contexto, entender o caso, e só então responder).
${rv.memoria ? '\n' + BLOCO_MEMORIA(rv.memoria) + '\n' : ''}
CONVERSA (a mais recente por último):
${formatarHistorico(compactarArquivos(historico), MENSAGENS_LIDAS)}

${blocoQuemConduz(historico)}

A MENSAGEM QUE VOCÊ IA MANDAR:
"${rv.mensagem}"

O QUE A CONFERÊNCIA APONTOU:
${avisos.map(a => '- ' + a).join('\n')}
${proxima ? `\nPRÓXIMA PERGUNTA OBRIGATÓRIA DO ROTEIRO (POP do Dr. Wesley): "${proxima}"\nA sua mensagem TEM de terminar com esta pergunta (pode ajustar as palavras para soar natural, sem mudar o que pergunta), a não ser que a conversa ou a MEMÓRIA DO CONTATO mostre que ela já foi respondida. Nesta mensagem não peça documento, negativa, foto nem ligação, a não ser para responder a uma pergunta que ele mesmo fez (ex.: "como mando os papéis?").\n` : ''}
Reescreva respondendo ao que o lead acabou de dizer, no assunto que a conversa estava tratando.
- Se falta perguntar algo obrigatório (lavoura, safra, ano ou pergunta ★), não peça documento nem marque ligação nesta mensagem: responda ao que ele disse e faça a pergunta que falta, com naturalidade, só se ela já não foi respondida na conversa (com outras palavras também conta: "2024", "26/26", "da soja"). Se ele está respondendo outra coisa (por exemplo, uma pergunta do Dr. Wesley sobre o gerente ou um documento), responda a isso e faça a pergunta que falta de um jeito que caiba.
- Nada de "Certo", "Anotado", "Entendi" de novo, nem devolver o dado que ele acabou de dizer.
- Curta: no máximo 2 frases e UMA pergunta. Não invente fatos, valores, prazos ou promessas.
Responda SOMENTE um JSON: {"mensagem": "texto reescrito"}`;
  try {
    const r = await criarMensagem('resposta', { tarefa: 'resposta_vendas_aviso', max_tokens: 500, messages: [{ role: 'user', content: pedido }] });
    const b = r.content[0];
    const j = extrairJson(b && b.type === 'text' ? b.text : '');
    const t = j && typeof j.mensagem === 'string' ? j.mensagem.trim() : '';
    return t ? aplicarGlossario(t, { lead: true }) : null;
  } catch (err) { console.error('[vendas] reescrita por avisos:', (err as Error).message); return null; }
}

// Expressão de espanto repetida (regra de 11/12): sai no código, sem depender do revisor nem de aprovação
function semEspantoRepetido(mensagem: string, historico: Array<{ role: string; body: string }>, problemas: string[]): string {
  const aj = ajustarEspanto(mensagem, historico);
  if (aj.tirou.length) problemas.push('regra 7: expressão de espanto repetida, tirada (' + aj.tirou.join(', ') + ')');
  return aj.mensagem;
}

export function textoFrase(i: number) { return FRASES[i - 1]; }

// Perfil vivo e "Nota da Iara" (T2): no máximo a cada 6 h por lead, função não essencial
const ultimoPerfil = new Map<string, number>();
export async function atualizarPerfilENota(phone: string, historico: Array<{ role: string; body: string }>, ficha: FichaCRM | null) {
  if (Date.now() - (ultimoPerfil.get(phone) || 0) < 6 * 3600 * 1000) return;
  ultimoPerfil.set(phone, Date.now());
  const { tetoEstourado } = await import('../ia');
  if (await tetoEstourado()) return;
  const pedido = `Conversa de um lead com o escritório (agro, advocacia):
${historico.slice(-30).map(m => `${m.role === 'client' ? 'Lead' : m.role === 'iara' ? 'Iara' : 'Dr. Wesley'}: ${m.body}`).join('\n')}

Perfil atual: ${ficha?.perfil || '(nenhum)'}

Responda SOMENTE um JSON:
{"perfil": "até 8 linhas: como se comunica, quem decide, situação financeira percebida, cidade/cultura, motivo e desejo (com as palavras dele), medos e objeções (respondidas ou não)",
 "nota": "nota interna curta: o que funcionou e o que não funcionou, ganho estimado discutido e reação, próximo passo combinado, e uma 'Lição para a Iara'",
 "qualificacao": {
   "valorEstimado": número em reais do que está em jogo (Proagro/seguro a receber, dívida a revisar, valor da terra) SÓ se o lead disse, senão null,
   "urgencia": "alta" (leilão marcado, prescrição/prazo próximo, honorários potenciais acima de R$ 30 mil) | "media" | "baixa" | null,
   "urgenciaMotivo": "por quê, em poucas palavras",
   "encaixe": "sim" | "nao" | "indefinido" (se o caso cabe nas regras de viabilidade do produto: prazos, valores mínimos),
   "encaixeMotivo": "por quê",
   "dataLeilao": "AAAA-MM-DD" se o lead disse a data do leilão, senão null,
   "produto": um destes ids se estiver claro: proagro_negado, proagro_demorando, seguro_agricola_de_lavoura, seguro_de_maquinas, revisao_de_cedulas_rurais, defesa_de_imovel_rural_em_leilao; senão null }}
Não invente nada que não esteja na conversa. Hoje é ${new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}.`;
  try {
    const r = await criarMensagem('rapido', { max_tokens: 1400, essencial: false, messages: [{ role: 'user', content: pedido }] });
    const b = r.content[0];
    const j = JSON.parse(((b && b.type === 'text' ? b.text : '').match(/\{[\s\S]*\}/) || ['{}'])[0]);
    if (j.perfil) await registrarNaFicha(phone, { tipo: 'perfil', perfil: j.perfil });
    if (j.nota) await registrarNaFicha(phone, { tipo: 'nota_iara', titulo: 'Nota da Iara', detalhe: j.nota });
    if (j.qualificacao && typeof j.qualificacao === 'object') await registrarNaFicha(phone, { tipo: 'qualificacao', qualificacao: j.qualificacao });
  } catch (err) { console.error('[vendas] perfil/nota:', (err as Error).message); }
}

// ===== Treino sobre conversas reais passadas (4.4.1) =====
// Para cada conversa de lead recente, pega um momento em que o lead falou e o
// escritório respondeu, gera o que a Iara diria ali e guarda os dois lado a lado.
// Nada é enviado. Função não essencial: respeita o teto diário de IA.
function garantirTabela() {
  getDb().exec(`CREATE TABLE IF NOT EXISTS vendas_comparacao (
    id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, nome TEXT, mensagem_cliente TEXT,
    resposta_real TEXT, quem_respondeu TEXT, rascunho_iara TEXT, produto TEXT, regra TEXT,
    etapa_sugerida TEXT, momento INTEGER, criado_em INTEGER DEFAULT (unixepoch()))`);
}

export async function reprocessarConversas(limite = 10, dias = 60): Promise<{ gerados: number; pulados: number; erros: number }> {
  garantirTabela();
  const { tetoEstourado } = await import('../ia');
  const db = getDb();
  const desde = Math.floor(Date.now() / 1000) - dias * 86400;
  const sessoes = db.prepare(`SELECT phone, name FROM sessions WHERE phone NOT IN (SELECT phone FROM vendas_comparacao)
    AND phone IN (SELECT phone FROM messages WHERE created_at > ? AND role = 'client') ORDER BY updated_at DESC LIMIT ?`).all(desde, limite * 15) as any[];
  let gerados = 0, pulados = 0, erros = 0;
  for (const s of sessoes) {
    if (gerados >= limite) break;
    if (await tetoEstourado()) break;
    // Só quem é lead pelo CRM (etapa do funil 01–13 exceto 11, ou anúncio)
    const ficha = await fichaDoCRM(s.phone);
    if (!ficha || !ehDaFuncaoVendas(ficha)) { pulados++; continue; }
    const msgs = db.prepare('SELECT role, body, created_at FROM messages WHERE phone = ? ORDER BY created_at').all(s.phone) as any[];
    // Último ponto em que o lead falou e alguém do escritório respondeu em seguida
    // (ignora eco: resposta igual ao que o lead disse, ou vazia)
    const limpa = (t: string) => String(t || '').replace(/\*_[^*]*:_\*/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    let idx = -1, resp = -1;
    for (let i = msgs.length - 2; i >= 0 && idx < 0; i--) {
      if (msgs[i].role !== 'client' || limpa(msgs[i].body).length < 2) continue;
      for (let k = i + 1; k < Math.min(msgs.length, i + 4); k++) {
        if (msgs[k].role === 'client') break;
        const r = limpa(msgs[k].body);
        if (r.length >= 2 && r !== limpa(msgs[i].body)) { idx = i; resp = k; break; }
      }
    }
    if (idx < 0) { pulados++; continue; }
    try {
      const hist = msgs.slice(Math.max(0, idx - 20), idx).map(m => ({ role: m.role, body: m.body }));
      const rv0 = await redigirVendas(s.phone, msgs[idx].body, hist);
      if (!rv0) { erros++; continue; }
      const rv = await revisar(rv0, hist.concat([{ role: 'client', body: msgs[idx].body }]), ficha.etapa?.codigo || null);
      if (rv.revisao && rv.revisao.problemas.length) rv.regra = (rv.regra || '') + ' · Revisor' + (rv.revisao.reescrito ? ' (reescreveu)' : '') + ': ' + rv.revisao.problemas.join(' | ');
      db.prepare(`INSERT INTO vendas_comparacao (phone, nome, mensagem_cliente, resposta_real, quem_respondeu, rascunho_iara, produto, regra, etapa_sugerida, momento)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(s.phone, s.name, msgs[idx].body, msgs[resp].body, msgs[resp].role === 'iara' ? 'Iara' : 'Dr. Wesley',
        rv.mensagem, rv.produto, rv.regra, rv.etapaSugerida, msgs[idx].created_at);
      gerados++;
    } catch (err) { erros++; console.error('[vendas] reprocessar', s.phone, (err as Error).message); }
  }
  return { gerados, pulados, erros };
}

export function limparComparacoes() { garantirTabela(); return getDb().prepare('DELETE FROM vendas_comparacao').run().changes; }

export function listarComparacoes(limite = 50) {
  garantirTabela();
  return getDb().prepare('SELECT * FROM vendas_comparacao ORDER BY criado_em DESC LIMIT ?').all(limite);
}

// Briefing de passagem (4.9): quando o Wesley assume a conversa, resumo pronto na ficha
export async function briefingDePassagem(phone: string, historico: Array<{ role: string; body: string }>) {
  if (!historico.length) return;
  const pedido = `O Dr. Wesley vai assumir esta conversa agora. Escreva um briefing curto (até 8 linhas) para ele:
quem é a pessoa e o que ela quer; o que já foi dito e combinado; dúvidas ou medos em aberto; o que ela está esperando como resposta agora;
sugestão de próxima fala. Sem inventar nada.

Conversa (mais recente no fim):
${historico.slice(-40).map(m => `${m.role === 'client' ? 'Cliente' : m.role === 'iara' ? 'Iara' : 'Dr. Wesley'}: ${m.body}`).join('\n')}`;
  try {
    const r = await criarMensagem('rapido', { max_tokens: 600, essencial: false, messages: [{ role: 'user', content: pedido }] });
    const b = r.content[0];
    const texto = b && b.type === 'text' ? b.text.trim() : '';
    if (texto) await registrarNaFicha(phone, { tipo: 'nota_iara', titulo: 'Briefing de passagem (o senhor assumiu a conversa)', detalhe: texto });
  } catch (err) { console.error('[vendas] briefing:', (err as Error).message); }
}

/** O que a abertura em uso diz (30/12: texto ou áudio trocados pelo Dr. Wesley no painel), para a IA ligar o "sim" do lead a ela. */
export function falaDaAbertura(): string {
  const s = saudacaoAtual();
  if (ehSaudacaoEmAudio(s)) {
    const t = configSaudacao().audio?.transcricao;
    return `A abertura foi um áudio do escritório${t ? `, que diz: "${t}"` : ''}. Você continua por escrito: não repita o que o áudio já disse nem perguntou.`;
  }
  return s === TEXTO_PADRAO ? 'A abertura perguntou "Teve Proagro ou Seguro negado?" e disse que ele pode mandar áudio.' : `A abertura dizia: "${s}"`;
}
