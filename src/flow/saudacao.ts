// "Boa tarde", "Bom dia", "Oi" sozinhos: chegada ou despedida? (pedido do Dr. Wesley, 13/12)
// Caso de 13/12, 14h55: lead clicou no anúncio e mandou só "Boa tarde"; a Iara tomou por encerramento e ficou
// calada. A regra do Dr. Wesley: entender o contexto pelas 15 mensagens anteriores, e lead nunca fica sem resposta.
import { criarMensagem } from '../ia';
import { getHistory } from '../memory/db';

export type TipoSaudacao = 'inicial' | 'final';

// Só cumprimento, sem outro conteúdo (o que tiver assunto já segue o atendimento normal)
const SO_CUMPRIMENTO = /^\s*(boa\s*(tarde|noite)|bom\s*dia|ol[áa]|oi+e?|opa|e\s*a[ií]|al[ôo])[\s!.,]*((tudo\s*(bem|bom|certo|em\s*paz)|como\s*(vai|est[áa]))\s*\??)?[\s!.,?]*(dr\.?|doutor|iara)?[\s!.,?]*$/i;
export const ehSoCumprimento = (texto: string) => SO_CUMPRIMENTO.test(String(texto || '').trim());

// Sem conversa nas últimas HORAS_NOVA_CONVERSA horas, o cumprimento abre uma conversa nova
const HORAS_NOVA_CONVERSA = 4;

export interface MsgHist { role: string; body: string; created_at: number }

/** As 15 mensagens anteriores ao bloco que acabou de chegar (o bloco do cliente já está salvo no fim do histórico). */
export function mensagensAnteriores(historico: MsgHist[], textoDoBloco: string, n = 15): MsgHist[] {
  const h = historico.slice();
  const bloco = String(textoDoBloco || '');
  while (h.length && h[h.length - 1].role === 'client' && bloco.includes(String(h[h.length - 1].body || '').trim())) h.pop();
  return h.slice(-n);
}

/** Decide sem IA quando dá: sem conversa antes ou conversa parada há horas = chegada. null = depende do contexto. */
export function saudacaoPelaRegra(anteriores: MsgHist[], agoraSeg = Math.floor(Date.now() / 1000)): TipoSaudacao | null {
  if (!anteriores.length) return 'inicial';
  const ultima = anteriores[anteriores.length - 1];
  if (agoraSeg - Number(ultima.created_at || 0) > HORAS_NOVA_CONVERSA * 3600) return 'inicial';
  return null;
}

const quem = (r: string) => (r === 'client' ? 'Contato' : r === 'wesley' ? 'Dr. Wesley' : 'Iara');

/**
 * Lê as 15 mensagens anteriores e diz se o cumprimento é de chegada (pede resposta) ou de despedida (não pede).
 * Em dúvida ou erro, 'inicial': é melhor responder a um "boa noite" de despedida do que deixar um lead no vácuo.
 */
export async function saudacaoInicialOuFinal(phone: string, texto: string): Promise<TipoSaudacao> {
  const anteriores = mensagensAnteriores(getHistory(phone, 90) as MsgHist[], texto);
  const pelaRegra = saudacaoPelaRegra(anteriores);
  if (pelaRegra) return pelaRegra;
  try {
    const conversa = anteriores.map(m => `${quem(m.role)}: ${String(m.body || '').slice(0, 300)}`).join('\n');
    const prompt = `Atendimento de um escritório de advocacia no WhatsApp.

AS ÚLTIMAS MENSAGENS DA CONVERSA (da mais antiga para a mais recente):
${conversa}

AGORA O CONTATO MANDOU SÓ: "${String(texto).slice(0, 200)}"

Esse cumprimento é de CHEGADA (ele está começando ou retomando a conversa e espera atendimento) ou de DESPEDIDA (está encerrando, respondendo a um "boa noite"/"até mais" do escritório ou agradecendo no fim)?
Na dúvida, responda "inicial".

APENAS JSON: {"tipo": "inicial" ou "final"}`;
    const r = await criarMensagem('rapido', { max_tokens: 30, messages: [{ role: 'user', content: prompt }] });
    const b = r.content[0];
    const bruto = b && b.type === 'text' ? b.text : '{}';
    const m = bruto.match(/\{[\s\S]*\}/);
    return JSON.parse(m ? m[0] : bruto).tipo === 'final' ? 'final' : 'inicial';
  } catch (err) {
    console.error('[saudacao] IA indisponível, tratado como chegada:', (err as Error).message);
    return 'inicial';
  }
}
