// Frase de espera (pedido do Dr. Wesley, 13/12): quando a resposta ao lead vai para a aprovação dele, o lead não
// pode ficar sem resposta. Sai na hora uma destas frases (textos dele, escolhidos em 13/12) e o rascunho espera.
import { getSetting, setSetting } from '../memory/db';

export type TipoEspera = 'geral' | 'contato' | 'confuso' | 'documento';

export const FRASES_ESPERA: Record<TipoEspera, string[]> = {
  geral: [
    'Opa, recebi aqui. Vou olhar com calma o seu caso e te dou um retorno em seguida, pode ser?',
    'Entendi, mas deixa eu ver direitinho aqui e pensar no que podemos fazer e te respondo. Pode ser?',
    'Opa, estamos aqui pra isso. Vou dar uma olhada com calma no que você mandou e te retorno. Combinado?',
  ],
  // Pediu áudio ou ligação
  contato: [
    'Opa, sem problema nenhum. Vamos combinar o dia e horário que fica melhor pra você, tá bom?',
    'Claro, pode deixar! Liberando aqui te ligo pra conversar melhor.',
  ],
  // Áudio ou relato confuso (a 1ª só quando veio áudio)
  confuso: [
    'Recebi seu áudio. Vou escutar com calma aqui e pensar no que podemos fazer e te respondo. Combinado?',
    'Entendi, que coisa absurda. Vou ver direitinho o que você contou e te retorno. Pode ser?',
  ],
  documento: [
    'Recebi o documento aqui! Vou olhar com atenção e já te dou um retorno. Pode ser assim?',
  ],
};

// No máximo uma frase de espera a cada HORAS_ENTRE_ESPERAS por contato (vários rascunhos seguidos = uma frase só)
export const HORAS_ENTRE_ESPERAS = 3;

const RE_PEDE_CONTATO = /\b(mand[ae]\w*|envi[ae]\w*|grav[ae]\w*|fal[ae]\w*)\s+(um\s+|por\s+)?[aá]udio\b|\bme\s+lig[au]\w*|\blig(a|ue|ar|ação|acao)\s+(pra|para)\s+mim\b|\bpode\s+(me\s+)?ligar\b|\bligação\b|\bligacao\b|\btelefon\w*/i;
// "Entendi, que coisa absurda" só quando o lead contou uma injustiça (caso Leonir, 14/12: ele disse que pagou
// tudo e recebeu "que coisa absurda", que não fazia sentido). Sem isso, relato confuso usa uma frase geral.
export const RE_INJUSTICA = /\b(negad[oa]s?|negaram|negou|n[aã]o pag(ou|aram|a)|n[aã]o quer(em)? pagar|cancelad[oa]|cancelaram|engan(ad[oa]|aram|ou)|absurd|injust|roub|golpe|errad[oa]|cobra(ram|ndo) a mais|cobran[cç]a indevida|me ferr|preju[ií]z|perd(i|emos) tudo|recusad[oa]|recusaram|n[aã]o cobriu|n[aã]o cobre)/i;

const RE_CONFUSO = /[aá]udio|transcri|confus|n[aã]o (est[aá]|ficou) claro|n[aã]o entendi|dif[ií]cil de entender/i;

export function tipoDeEspera(textoDoLead: string, motivoAprovacao: string, veioAudio: boolean): TipoEspera {
  const t = String(textoDoLead || '');
  if (RE_PEDE_CONTATO.test(t)) return 'contato';
  if (/\[Documento recebido/i.test(t)) return 'documento';
  if (veioAudio || RE_CONFUSO.test(String(motivoAprovacao || ''))) return 'confuso';
  return 'geral';
}

/** Escolhe a frase, sem repetir a última usada com o mesmo contato. */
export function fraseDeEspera(phone: string, tipo: TipoEspera, veioAudio: boolean, textoDoLead = ''): string {
  let opcoes = FRASES_ESPERA[tipo].slice();
  if (tipo === 'confuso') {
    opcoes = opcoes.filter((f, i) => (i === 0 ? veioAudio : RE_INJUSTICA.test(String(textoDoLead || ''))));
    if (!opcoes.length) opcoes = FRASES_ESPERA.geral.slice(0, 2); // nem áudio nem injustiça: frase geral
  }
  const ultima = getSetting('espera_ultima_frase:' + phone.replace(/\D/g, '')) || '';
  const livres = opcoes.filter(f => f !== ultima);
  const lista = livres.length ? livres : opcoes;
  return lista[Math.floor(Math.random() * lista.length)];
}

export function podeMandarEspera(phone: string, agora = Date.now()): boolean {
  const em = Number(getSetting('espera_em:' + phone.replace(/\D/g, '')) || 0);
  return !em || agora - em >= HORAS_ENTRE_ESPERAS * 3600 * 1000;
}

export function registrarEspera(phone: string, frase: string, agora = Date.now()) {
  const d = phone.replace(/\D/g, '');
  setSetting('espera_em:' + d, String(agora));
  setSetting('espera_ultima_frase:' + d, frase);
}

// Pergunta de esclarecimento (regra do Dr. Wesley de 14/12, caso Leonir): quando a Iara não entendeu de que caso se
// trata, ela diz que não entendeu e pergunta com o texto dele. Uma vez por conversa; depois da resposta ela identifica
// o produto e segue a entrevista. Se ele já foi perguntado e mesmo assim não deu para entender, volta a frase de espera.
export const PERGUNTA_ESCLARECIMENTO = 'Opa, acho que não peguei bem o que aconteceu. Mas só pra eu entender direito: foi caso de Proagro ou Seguro negado, ou, caso de dívida no banco, ou, caso de juros altos?';
const RE_JA_PERGUNTOU = /foi caso de proagro ou seguro negado/i;

export function podeEsclarecer(phone: string, historico: { role: string; body: string }[] = []): boolean {
  if (getSetting('esclarecimento_em:' + phone.replace(/\D/g, ''))) return false;
  return !historico.some(m => m.role !== 'client' && RE_JA_PERGUNTOU.test(String(m.body || '')));
}

export function registrarEsclarecimento(phone: string, agora = Date.now()) {
  setSetting('esclarecimento_em:' + phone.replace(/\D/g, ''), String(agora));
}
