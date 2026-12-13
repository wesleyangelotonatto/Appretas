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
const RE_CONFUSO = /[aá]udio|transcri|confus|n[aã]o (est[aá]|ficou) claro|n[aã]o entendi|dif[ií]cil de entender/i;

export function tipoDeEspera(textoDoLead: string, motivoAprovacao: string, veioAudio: boolean): TipoEspera {
  const t = String(textoDoLead || '');
  if (RE_PEDE_CONTATO.test(t)) return 'contato';
  if (/\[Documento recebido/i.test(t)) return 'documento';
  if (veioAudio || RE_CONFUSO.test(String(motivoAprovacao || ''))) return 'confuso';
  return 'geral';
}

/** Escolhe a frase, sem repetir a última usada com o mesmo contato. */
export function fraseDeEspera(phone: string, tipo: TipoEspera, veioAudio: boolean): string {
  let opcoes = FRASES_ESPERA[tipo].slice();
  if (tipo === 'confuso' && !veioAudio) opcoes = opcoes.slice(1); // "Recebi seu áudio" só quando veio áudio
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
