// Mensagem urgente avisa na hora: alerta no painel e WhatsApp no número particular do Dr. Wesley (pedido dele, 30/12).
// Sai quando a mensagem chega, sem esperar a janela de 30 ou 60 min da resposta ao contato, com ou sem ausência ligada e
// a qualquer hora. É aviso interno: a pausa da Iara não o segura. Número em Ajustes ("WhatsApp pessoal do Dr. Wesley").
import { getSetting, setSetting } from '../memory/db';
import { idWhatsapp } from '../config/linhas';
import { NUMEROS, numero } from '../config/ajustes';

// Palavra inteira: "presa" dentro de "empresa" disparava urgência falsa. "mandado" só como mandado judicial
// ("foi mandado embora" disparou urgência falsa em 09/12).
const RE_URGENTE = /(?<![\p{L}])(urgente|urgência|preso|presa|mandado de (?:prisão|busca|penhora|despejo|intimação|citação|reintegração)|busca e apreensão|acidente|socorro|emergência)(?![\p{L}])/iu;
const RE_NEGADA = /(?<![\p{L}])(?:(?:não|nao|nem)\s+(?:é|e|era|está|tem|tenho|há|precisa ser)?\s*(?:nada\s+|tão\s+|nenhuma\s+)?|sem\s+(?:nenhuma\s+)?|nada\s+(?:de\s+)?|(?:tutela|liminar|pedido)\s+de\s+)(?:urgente|urgência|emergência)(?![\p{L}])/giu;
// "Urgente não é, mas gostaria que ele soubesse" avisou o Dr. Wesley à toa (31/12)
const RE_NEGADA_DEPOIS = /(?<![\p{L}])(?:urgente|urgência|emergência)\s*,?\s+(?:não|nao)\s+(?:é|e|era|seria|está|tem)(?![\p{L}])/giu;
/** Fala de urgência ("não é urgente" e "tutela de urgência" não contam). */
export function ehUrgente(t: string): boolean { return RE_URGENTE.test(String(t || '').replace(RE_NEGADA, ' ').replace(RE_NEGADA_DEPOIS, ' ')); }

const MINUTOS_ENTRE_AVISOS = 60; // o mesmo contato insistindo não gera um WhatsApp por mensagem
const fim8 = (t: string) => String(t).replace(/\D/g, '').slice(-8);

export function textoDoAviso(phone: string, nome: string | null | undefined, mensagem: string): string {
  const d = phone.replace(/\D/g, '');
  return `🚨 Mensagem URGENTE de ${nome ? nome + ' (' + d + ')' : d}:\n\n"${mensagem.trim().slice(0, 600)}"\n\nAbrir a conversa: https://wa.me/${String(idWhatsapp(phone) || d).replace(/\D/g, '')}`;
}

/** Devolve true se o WhatsApp de aviso saiu (ou ficou na fila de reenvio). */
export async function avisarUrgencia(phone: string, nome: string | null | undefined, mensagem: string, io: any, agora = Date.now()): Promise<boolean> {
  if (!ehUrgente(mensagem) || phone.includes('@g.us')) return false;
  if ((Object.keys(NUMEROS) as Array<keyof typeof NUMEROS>).some(k => fim8(numero(k)) === fim8(phone))) return false; // ele mesmo
  io?.emit('urgent_alert', { phone, body: mensagem, timestamp: agora });
  const chave = 'urgencia_avisada:' + phone.replace(/\D/g, '');
  if (agora - Number(getSetting(chave) || 0) < MINUTOS_ENTRE_AVISOS * 60000) return false;
  setSetting(chave, String(agora)); // antes do envio: duas mensagens juntas geram um aviso só
  try {
    const { sendMessage } = await import('../responder/send');
    const r = await sendMessage(numero('wesley'), textoDoAviso(phone, nome, mensagem), { assinar: false, interno: true, rotulo: 'aviso de urgência' });
    if (r.status === 'enviado' || r.status === 'na_fila') return true;
    console.error(`[urgencia] aviso ao Dr. Wesley não saiu (${r.status}) — ${phone}`);
  } catch (err) { console.error('[urgencia] aviso ao Dr. Wesley falhou:', (err as Error).message); }
  setSetting(chave, null); // não saiu: a próxima mensagem urgente tenta de novo
  return false;
}
