// Triagem antes da abertura de lead (regra do Dr. Wesley, 08/12): a Iara LÊ a primeira mensagem, entende o
// contexto e só então decide se manda a saudação de lead ("tudo em paz por aí? Teve problemas com o Seguro ou o
// Proagro…"). Caso de 08/12, 17h27: um contato perguntou ao "Coelho" sobre "o nosso processo" (placas solares) e
// recebeu a abertura só porque o WhatsApp mandou um aviso de sistema que era lido como "veio de anúncio".
//
// Lead = contato novo + origem confirmada ou assunto do escritório + nenhuma trava.
// Travas: fala de processo/caso que já existe, chama por outro nome (engano), assunto fora do escritório,
// classificador diz processo/negócio/amigo/instituição.
import { criarMensagem } from '../ia';
import { getSetting, setSetting } from '../memory/db';

export interface VereditoLead {
  lead: boolean;
  motivo: string;
  // true = não é lead e o Dr. Wesley precisa ver (sem resposta automática; alerta + tarefa no CRM)
  encaminhar: boolean;
}

const norm = (t: string) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// Assuntos do escritório (produtos de Vendas)
const RE_ASSUNTO = /\bproagro|\bseguro|seguradora|\blavoura|\bsafra|plantac|plantio|sinistro|apolice|\bcedula|credito rural|divida rural|financiamento (rural|agricola|da lavoura|de custeio)|\bcusteio|\bpronaf|leil[a]o|leiloar|arremat|maquina agricola|\btrator|colheitadeira|plantadeira|pulverizador|granizo|estiagem|\bgeada|perdi (a |minha )?(safra|lavoura|plantacao|colheita)/;
export const falaDoAssuntoDoEscritorio = (texto: string) => RE_ASSUNTO.test(norm(texto));

// Frase de anúncio ("vi o anúncio")
export const RE_FRASE_ANUNCIO = /\bvi (o|seu|um|esse|este|a) (anuncio|propaganda|publicacao|video)\b|\bpelo anuncio\b|\bno anuncio\b/;

// Mensagem sem assunto nenhum: "oi", "bom dia", "quero informações", um link
export function soCumprimento(texto: string): boolean {
  const t = norm(texto)
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\b(oi+|ola|opa|bom dia|boa tarde|boa noite|e ai|tudo bem|tudo bom|td bem|blz|beleza|ok|doutor|dr|wesley|iara|pessoal|por favor|pf|gostaria de|quero|queria|saber|mais|informac(ao|oes)|info|como funciona|vi o anuncio|vi seu anuncio|pelo anuncio|no anuncio|sobre|isso|o|a|de|do|da|e)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, '');
  return t.length === 0;
}

// Nomes com que o contato pode chamar o escritório sem indicar engano
const NOMES_DO_ESCRITORIO = new Set(['wesley', 'veiga', 'iara', 'doutor', 'doutora', 'dr', 'dra', 'senhor', 'senhora', 'sr', 'sra', 'amigo', 'amiga',
  'pessoal', 'tudo', 'td', 'bem', 'tranquilo', 'beleza', 'blz', 'gente', 'galera', 'moco', 'moca', 'querido', 'querida', 'chefe', 'patrao', 'advogado', 'dotor']);

// Travas que valem mesmo sem IA: retorna o motivo, ou null
export function travaDeNaoLead(texto: string, tipoClassificacao?: string | null): string | null {
  const bruto = String(texto || '').trim();
  const t = norm(bruto);
  // 1. Processo, caso ou contrato que já existe
  if (/\bnosso (processo|caso|contrato)\b/.test(t)
    || /como (e que |que )?(ta|esta|anda|vai|ficou) (o |a )?(meu |minha |nosso |nossa )?(processo|caso|acao)\b/.test(t)
    || /\b(andamento|novidade|noticia)s? d[oa] (meu |nosso )?(processo|caso|acao)\b/.test(t)
    || /\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}/.test(t))
    return 'fala de um processo ou caso que já existe';
  // 2. Chama por outro nome, logo no cumprimento ("Boa tarde, Coelho, tudo bem?"): número errado ou confundiu a pessoa
  const m = bruto.match(/^\s*(?:[Oo]i+|[Oo]l[áa]|[Oo]pa|[Ff]ala|[Ee] a[íi]|[Bb]om [Dd]ia|[Bb]oa [Tt]arde|[Bb]oa [Nn]oite)[\s,!.]+(?:[Ss]eu |[Ss]r\.? |[Dd]ona |[Dd]r\.? )?([A-ZÁÉÍÓÚÂÊÔÃÕÇ][a-zà-ÿ]{2,})\s*(?:[,!.?]|\s+tudo\b|\s+td\b|\s+bom\b|\s+blz\b|$)/);
  // (se a mensagem fala de seguro/Proagro/dívida rural, quem decide é a leitura com IA)
  if (m && !NOMES_DO_ESCRITORIO.has(norm(m[1])) && !falaDoAssuntoDoEscritorio(bruto)) return `chama por outro nome ("${m[1]}"): pode ser engano`;
  // 3. Classificador: processo, negócio, amigo ou instituição — salvo se fala de seguro/Proagro/dívida rural
  if (tipoClassificacao && ['PROCESSO_ATIVO', 'NOVO_CASO_CLIENTE_ANTIGO', 'NEGOCIO_PARTICULAR', 'AMIGO_PESSOAL', 'INSTITUCIONAL'].includes(tipoClassificacao)
    && !falaDoAssuntoDoEscritorio(bruto))
    return 'a mensagem foi classificada como ' + tipoClassificacao.toLowerCase().replace(/_/g, ' ');
  return null;
}

// Leitura com IA: entende o contexto da mensagem. 'indefinido' quando a IA não responde.
async function lerComIA(texto: string): Promise<{ veredito: 'lead' | 'nao_lead' | 'indefinido'; motivo: string }> {
  if (!process.env.ANTHROPIC_API_KEY) return { veredito: 'indefinido', motivo: 'sem IA' };
  const prompt = `Você faz a triagem da PRIMEIRA mensagem de um contato novo no WhatsApp do escritório do Dr. Wesley Veiga, advogado do produtor rural.
O escritório atende: seguro agrícola de lavoura, seguro de máquinas agrícolas, Proagro (negado ou demorando), dívida rural e revisão de cédulas/financiamentos rurais, leilão de imóvel rural.

Mensagem do contato (pode ser transcrição de áudio, com erros):
"""${String(texto).slice(0, 1500)}"""

Responda "lead" se a pessoa procura ajuda num desses assuntos, ou só cumprimentou / pediu informação sem dizer o assunto.
Responda "nao_lead" se: fala de um processo, caso ou contrato que JÁ existe ("o nosso processo", "como está o caso"); chama a pessoa por outro nome que não Wesley/Iara (sinal de número errado ou confusão); o assunto é outro (energia solar, empresa, cobrança, fornecedor, venda, assunto pessoal, outra área do direito sem relação com o agro).
Na dúvida entre os dois, responda "nao_lead".

Responda APENAS com JSON: {"veredito": "lead" | "nao_lead", "motivo": "uma frase curta"}`;
  try {
    const r = await criarMensagem('rapido', { max_tokens: 150, messages: [{ role: 'user', content: prompt }] });
    const b = r.content[0];
    const txt = b && b.type === 'text' ? b.text : '{}';
    const j = JSON.parse((txt.match(/\{[\s\S]*\}/) || ['{}'])[0]);
    if (j.veredito === 'lead' || j.veredito === 'nao_lead') return { veredito: j.veredito, motivo: String(j.motivo || '').slice(0, 200) };
    return { veredito: 'indefinido', motivo: 'resposta da IA sem veredito' };
  } catch (err) {
    console.error('[triagem-lead] IA:', (err as Error).message);
    return { veredito: 'indefinido', motivo: 'IA indisponível' };
  }
}

const chave = (phone: string) => 'triagem_lead:' + String(phone).replace(/\D/g, '');
const VALIDADE_MS = 3 * 3600 * 1000;

// Contato que a Iara já viu que não é lead (marca permanente; o Dr. Wesley pode cadastrá-lo à mão no CRM)
export function jaMarcadoComoNaoLead(phone: string): boolean {
  try { const v = JSON.parse(getSetting(chave(phone)) || 'null'); return !!(v && v.lead === false && v.encaminhar); } catch { return false; }
}

export async function avaliarLeadNovo(phone: string, texto: string, opcoes: { origemConfirmada?: boolean; tipoClassificacao?: string | null; cadastradoPeloEscritorio?: boolean } = {}): Promise<VereditoLead> {
  // O Dr. Wesley pôs o contato no funil à mão: a decisão dele vale (regra "avisar, não bloquear")
  if (opcoes.cadastradoPeloEscritorio) return { lead: true, motivo: 'cadastrado no funil pelo escritório', encaminhar: false };
  try {
    const v = JSON.parse(getSetting(chave(phone)) || 'null');
    if (v && v.lead === false && v.encaminhar) return { lead: false, motivo: 'já marcado como não-lead: ' + v.motivo, encaminhar: false };
    if (v && Date.now() - Number(v.em || 0) < VALIDADE_MS) return { lead: !!v.lead, motivo: v.motivo, encaminhar: false };
  } catch { /* sem banco: avalia de novo */ }
  const veredito = await decidir(texto, opcoes);
  try { setSetting(chave(phone), JSON.stringify({ ...veredito, em: Date.now() })); } catch { /* sem banco */ }
  return veredito;
}

async function decidir(texto: string, opcoes: { origemConfirmada?: boolean; tipoClassificacao?: string | null }): Promise<VereditoLead> {
  const trava = travaDeNaoLead(texto, opcoes.tipoClassificacao);
  if (trava) return { lead: false, motivo: trava, encaminhar: true };
  const assunto = falaDoAssuntoDoEscritorio(texto);
  const cumprimento = soCumprimento(texto);
  // Só "oi"/"vi o anúncio" com origem confirmada: lead (não há o que ler)
  if (cumprimento && opcoes.origemConfirmada) return { lead: true, motivo: 'cumprimento vindo de anúncio', encaminhar: false };
  const ia = await lerComIA(texto);
  if (ia.veredito === 'lead' && (assunto || opcoes.origemConfirmada || cumprimento)) return { lead: true, motivo: 'IA: ' + ia.motivo, encaminhar: false };
  if (ia.veredito === 'nao_lead') return { lead: false, motivo: 'IA: ' + ia.motivo, encaminhar: true };
  // IA fora do ar: só o assunto do escritório garante
  if (ia.veredito === 'indefinido' && assunto) return { lead: true, motivo: 'fala de seguro/Proagro/dívida rural', encaminhar: false };
  // Sem assunto do escritório e sem origem: não é lead de anúncio; segue a recepção comum da secretária
  return { lead: false, motivo: 'sem assunto do escritório e sem origem de anúncio confirmada', encaminhar: false };
}
