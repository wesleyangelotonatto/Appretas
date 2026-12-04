// Financeiro na Iara (9/12): (1) cobra os lançamentos que o Dr. Wesley marcou no CRM, pelo número dela;
// (2) quando o contato responde a uma cobrança, avisa o CRM (a cobrança pausa) e orienta a própria resposta;
// (3) identifica acertos de valor nas conversas e os propõe ao Dr. Wesley — nunca lança sozinha.
// É a única situação em que a Iara pode citar valores, e só o valor do lançamento aprovado.
import { getDb, savePendingApproval, saveMessage } from '../memory/db';
import { criarMensagem } from '../ia';
import { enviarProativo, descadastrado } from '../vendas/disparo';
import { modoCalibragem, sistemaPausado } from '../responder/send';
import { bloqueioDeLinha } from '../config/linhas';

const base = () => (process.env.CRM_URL || '').replace(/\/$/, ''), chave = () => process.env.CRM_API_KEY || '';
async function crm(caminho: string, corpo?: unknown): Promise<any> {
  if (!base() || !chave()) return null;
  try {
    const r = await fetch(base() + caminho, { method: corpo ? 'POST' : 'GET', headers: { 'x-api-key': chave(), 'Content-Type': 'application/json' }, body: corpo ? JSON.stringify(corpo) : undefined, signal: AbortSignal.timeout(20000) });
    return r.ok ? await r.json() : null;
  } catch (e) { console.error('[financeiro]', caminho, (e as Error).message); return null; }
}
const rs = (c: number) => 'R$ ' + (c / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const br = (d: string) => String(d || '').split('-').reverse().join('/');
function conversa(phone: string) {
  const t = phone.replace(/\D/g, ''), v = [t]; if (t.length === 13) v.push(t.slice(0, 4) + t.slice(5)); if (t.length === 12) v.push(t.slice(0, 4) + '9' + t.slice(4));
  return getDb().prepare(`SELECT role, body, created_at FROM messages WHERE phone IN (${v.map(() => '?').join(',')}) ORDER BY created_at`).all(...v) as any[];
}

export async function escreverCobranca(d: any, msgs: any[]): Promise<string | null> {
  const comoPagar = d.link ? `Link de pagamento (será colado depois do texto; não escreva link)` : d.pix ? `PIX: chave ${d.pix}${d.favorecido ? ' (favorecido: ' + d.favorecido + ')' : ''}. Escreva a chave exatamente assim, numa linha só dela.` : 'Não há link nem PIX cadastrado: peça que ele responda para combinar a forma de pagamento.';
  const pedido = `Escreva UMA mensagem de WhatsApp da Iara, pelo setor financeiro do escritório Wesley Veiga Advogados (Campo Mourão/PR), para este cliente.
Lançamento: ${d.descricao}${d.parcela ? ' — parcela ' + d.parcela : ''}. Valor: ${rs(d.valor)}. Vencimento: ${br(d.vencimento)}.
Situação: ${d.fase === 'antes' ? 'ainda vai vencer' : d.fase === 'dia' ? 'vence hoje' : 'vencido há ' + d.diasAtraso + ' dia(s); esta é a ' + d.numero + 'ª cobrança de no máximo ' + d.maximo}.
ORIENTAÇÃO DO DR. WESLEY (siga o sentido, com as suas palavras): ${d.orientacao}
Como pagar: ${comoPagar}
Regras:
- Identifique-se: Iara, do financeiro do escritório Wesley Veiga Advogados. Cite a descrição do lançamento para a pessoa reconhecer do que se trata.
- Informe o valor e o vencimento exatamente como acima. Não invente juros, multa, desconto nem outro valor.
- Tom respeitoso e profissional. Proibido ameaça, constrangimento, menção a protesto, negativação ou processo.
- Peça que, se já pagou, mande o comprovante por aqui.
- Curta (3 a 5 linhas). Não repita as palavras de cobranças anteriores.
Nome: ${d.nome || 'desconhecido (cumprimente sem nome)'}
Últimas mensagens (mais recente no fim):
${msgs.slice(-10).map(x => (x.role === 'client' ? 'Cliente' : 'Escritório') + ': ' + String(x.body || '').slice(0, 250)).join('\n') || '(sem conversa registrada)'}
Responda SOMENTE com o texto da mensagem.`;
  const r = await criarMensagem('resposta', { max_tokens: 400, essencial: false, messages: [{ role: 'user', content: pedido }] });
  const b = r.content[0]; const t = b && b.type === 'text' ? b.text.trim().replace(/^"+|"+$/g, '') : '';
  return t ? t + (d.link ? '\n\n' + d.link : '') : null;
}

// Uma cobrança por rodada
export async function rodarCobrancas(): Promise<{ status: string; id?: number; phone?: string }> {
  if (sistemaPausado()) return { status: 'pausado' };
  const agora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' })), h = agora.getHours(), ds = agora.getDay();
  if (h < 9 || h >= 18 || ds === 0 || ds === 6) return { status: 'fora_da_janela' };
  const r = await crm('/api/integracao/financeiro/devidos');
  if (!r || !r.config?.ligada) return { status: 'desligado' };
  for (const d of (r.devidos || []) as any[]) {
    try {
      if (descadastrado(d.tel)) continue;
      if (await bloqueioDeLinha(d.tel, 'cobranca')) return { status: 'sem_numero' };
      const texto = await escreverCobranca(d, conversa(d.tel)).catch(() => null);
      if (!texto) continue;
      if (d.aprovar || modoCalibragem()) {
        savePendingApproval(d.tel, texto, JSON.stringify({ funcao: 'cobranca', lancamento: d.id, regra: 'Financeiro: ' + d.descricao + ' — ' + rs(d.valor) + (d.fase === 'atraso' ? ' — cobrança ' + d.numero + ' de ' + d.maximo : d.fase === 'dia' ? ' — vence hoje' : ' — aviso antes do vencimento'), mensagemCliente: '' }));
        await crm('/api/integracao/financeiro/' + d.id + '/cobrado', { fase: d.fase, texto: '(enviada para aprovação) ' + texto });
        return { status: 'rascunho', id: d.id, phone: d.tel };
      }
      const s = await enviarProativo(d.tel, texto, { prioridade: 'posvenda', tipo: 'cobranca' });
      if (s.status === 'enviado' || s.status === 'na_fila') { saveMessage(d.tel, 'iara', texto); await crm('/api/integracao/financeiro/' + d.id + '/cobrado', { fase: d.fase, texto }); return { status: s.status, id: d.id, phone: d.tel }; }
      if (['freio', 'limite', 'aguardando_intervalo', 'fora_da_janela'].includes(s.status)) return { status: s.status };
    } catch (e) { console.error('[financeiro] cobrança', d.tel, (e as Error).message); }
  }
  return { status: 'nada' };
}

// O contato escreveu: se havia cobrança recente, o CRM pausa e devolve a orientação para a resposta da Iara
const instrucoes = new Map<string, { em: number; texto: string }>();
export async function aoReceber(phone: string, temArquivo: boolean): Promise<void> {
  const r = await crm('/api/integracao/financeiro/respondeu', { telefone: phone.replace(/\D/g, ''), arquivo: temArquivo });
  if (r?.instrucao) instrucoes.set(phone.replace(/\D/g, ''), { em: Date.now(), texto: r.instrucao });
}
export function instrucao(phone: string): string | null { const i = instrucoes.get(phone.replace(/\D/g, '')); return i && Date.now() - i.em < 12 * 3600000 ? i.texto : null; }

// Acerto de valor numa conversa → proposta para o Dr. Wesley aprovar no Financeiro
const GATILHO = /(r\$\s?\d|\d[\d.]*,\d{2}\b|\b\d+\s*(mil\b|reais\b)|\b\d+\s*x\s*(de\s*)?\d|\bparcel|\bhonor[aá]rio|\bentrada de\b|\breembols|\b[àa] vista\b|\bboleto\b)/i;
const ultima = new Map<string, number>();
export async function detectarCombinado(phone: string, texto: string, quem: 'wesley' | 'client'): Promise<void> {
  try {
    const p = phone.replace(/\D/g, ''), t = String(texto || '');
    if (p.length < 12 || t.length < 8 || t.length > 2500 || !GATILHO.test(t) || !/\d/.test(t)) return;
    if (Date.now() - (ultima.get(p) || 0) < 3 * 3600000) return;
    ultima.set(p, Date.now());
    const msgs = conversa(p).slice(-14).map(x => (x.role === 'client' ? 'Contato' : 'Escritório') + ': ' + String(x.body || '').slice(0, 300)).join('\n');
    const hoje = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    const r = await criarMensagem('rapido', { max_tokens: 500, essencial: false, messages: [{ role: 'user', content:
      `Conversa de WhatsApp de um escritório de advocacia com um contato. Hoje é ${hoje}.
Houve um ACERTO FECHADO de pagamento entre o escritório e o contato (os dois lados concordaram com valor e forma)? Exemplos: honorários em parcelas, entrada, valor de consulta, reembolso de custas, repasse ao cliente.
NÃO é acerto: proposta ainda em discussão, valor da dívida ou do processo do cliente, valor de indenização esperada, pergunta sobre preço, pagamento já feito e sem saldo.
Responda SOMENTE JSON: {"acerto": true|false, "trecho": "a frase que fecha o acerto, copiada", "itens": [{"direcao": "receber" (o contato paga ao escritório) | "pagar" (o escritório paga ao contato), "descricao": "curta", "categoria": "Honorários iniciais"|"Parcela de honorários"|"Honorários de êxito"|"Reembolso de custas"|"Repasse ao cliente"|"Consulta"|"Outro", "valor": número em reais de CADA parcela, "parcelas": número, "vencimento": "AAAA-MM-DD da 1ª parcela, ou null se não foi dito"}]}
Na dúvida, "acerto": false.
Conversa (mais recente no fim):
${msgs}
ÚLTIMA MENSAGEM (${quem === 'wesley' ? 'do escritório' : 'do contato'}): ${t.slice(0, 1000)}` }] });
    const b = r.content[0]; const j = JSON.parse(((b && b.type === 'text' ? b.text : '').match(/\{[\s\S]*\}/) || ['{}'])[0]);
    if (j.acerto !== true || !Array.isArray(j.itens) || !j.itens.length) return;
    await crm('/api/integracao/financeiro/proposta', { tel: p, trecho: String(j.trecho || t).slice(0, 500), itens: j.itens });
  } catch (e) { console.error('[financeiro] combinado:', (e as Error).message); }
}
