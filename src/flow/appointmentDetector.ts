import { criarMensagem } from '../ia';
import { createCalendarEvent } from '../integrations/calendar';
import { saveMessage } from '../memory/db';
import { sendMessage } from '../responder/send';


import { numero as numeroAjuste } from '../config/ajustes';

// Dedup: evita processar o mesmo (telefone+corpo) duas vezes em 2 minutos
const recentDetections = new Map<string, number>();
function isDuplicate(phone: string, body: string): boolean {
  const key = `${phone}::${body.slice(0, 60)}`;
  const now = Date.now();
  const last = recentDetections.get(key);
  if (last && now - last < 2 * 60_000) return true;
  recentDetections.set(key, now);
  if (recentDetections.size > 200) {
    const oldest = [...recentDetections.entries()].sort((a, b) => a[1] - b[1]).slice(0, 100);
    oldest.forEach(([k]) => recentDetections.delete(k));
  }
  return false;
}

export async function detectAppointment(
  phone: string,
  body: string,
  contactName: string | undefined,
  io: any
): Promise<void> {
  if (!body || body.length < 8) return;
  // "Ele volta amanhã às 9h" no aviso de ausência não é compromisso marcado com o cliente
  if ((await import('../ausencia/ausencia')).ehAvisoDeAusencia(body)) return;
  // Conversa com o robô agendador, com o número do escritório que marca compromissos ou com o próprio
  // Dr. Wesley não é atendimento de cliente: o que se escreve ali não vira compromisso.
  const chave = (n: string) => { const d = String(n || '').replace(/\D/g, ''); return d.slice(2, 4) + d.slice(-8); };
  if (['agenda', 'agendador', 'wesley'].some((k) => chave(numeroAjuste(k as any)) === chave(phone))) return;
  if (isDuplicate(phone, body)) return;

  const today = new Date().toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  const prompt = `Você analisa mensagens de um advogado (Wesley) para detectar agendamentos confirmados.

Hoje é: ${today}
Contato da conversa: ${contactName || phone} (o nome do contato NUNCA é Wesley; "Wesley Veiga:" no início da mensagem é só quem escreveu)
Mensagem: "${body}"

Detecte se a mensagem CONFIRMA ou MARCA um atendimento, reunião, consulta ou encontro com data E hora definidas.

Positivo: "te espero quinta às 14h", "reunião amanhã às 9", "pode vir segunda às 15h", "confirmado para 25/09 às 11h"
Negativo: "precisamos marcar", "quando você pode?", "vou ver minha agenda", "talvez na semana que vem"

Responda APENAS com JSON válido:
{"detected": true/false, "contactName": "nome ou null", "dateIso": "ISO 8601 em -03:00 ou null", "confidence": 0.0-1.0}`;

  let info: any;
  try {
    const message = await criarMensagem('rapido', {
      max_tokens: 200,
      messages: [{ role: 'user', content: prompt }],
    });
    const block = message.content[0];
    const text = block && block.type === 'text' ? block.text : '{}';
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    info = JSON.parse(jsonMatch ? jsonMatch[0] : text);
  } catch (err) {
    console.error('[agenda] erro na detecção:', err);
    return;
  }

  if (!info.detected || info.confidence < 0.80 || !info.dateIso) return;

  // Valida que a IA retornou uma data real e parseável antes de usar — evita salvar
  // "Invalid Date" no Calendar e mandar isso como notificação para o Wesley
  const dataValida = !isNaN(new Date(info.dateIso).getTime());
  if (!dataValida) {
    console.error('[agenda] data inválida retornada pela IA:', info.dateIso);
    return;
  }

  // O nome é o do CONTATO. Na mensagem enviada pelo escritório o texto vem com "Wesley Veiga: …" na frente,
  // e a IA às vezes devolvia o próprio Dr. Wesley como se fosse o contato.
  const doEscritorio = (n: any) => !n || /wesley|veiga|iara|escrit[oó]rio|^null$/i.test(String(n));
  const name = [contactName, info.contactName].find((n) => !doEscritorio(n)) || phone;

  const dateLabel = new Date(info.dateIso).toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  // 1. Google Calendar: DESLIGADO por padrão desde 04/12 (decisão do Dr. Wesley): o compromisso detectado
  // fica só na agenda interna; ele decide, pelo botão da Agenda, o que vai para o agendador.
  if ((await import('../memory/db')).getSetting('agenda_google') === '1') try {
    await createCalendarEvent({
      title: `Atendimento — ${name}`,
      startIso: info.dateIso,
      description: `Agendado automaticamente pela Iara.\nContato: ${phone}\nMensagem: "${body}"`,
    });
  } catch (err) {
    console.error('[agenda] erro ao salvar no Calendar:', err);
  }

  // 1b. Grava na agenda do CRM (decisão de 26/11); o CRM move o lead para "03 Agendado"
  try {
    const url = process.env.CRM_URL, chave = process.env.CRM_API_KEY;
    if (url && chave) {
      const r = await fetch(url.replace(/\/$/, '') + '/api/integracao/agenda', {
        method: 'POST', headers: { 'x-api-key': chave, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tel: phone, nome: name, inicio: info.dateIso, mensagem: body }), signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) console.error('[agenda] CRM recusou o agendamento:', r.status, await r.text());
    }
  } catch (err) {
    console.error('[agenda] erro ao gravar na agenda do CRM:', err);
  }

  // 2. Salva no histórico SQLite do contato
  const nota = `[Agendamento] Atendimento com ${name} para ${dateLabel}`;
  saveMessage(phone, 'iara', nota);

  // 3. Emite evento para o painel
  io?.emit('appointment', { phone, name, dateIso: info.dateIso, dateLabel, timestamp: Date.now() });
  console.log(`[agenda] atendimento registrado — ${name} — ${dateLabel}`);

  // 4. Agendador eletrônico externo (robô de lembretes por WhatsApp, de set/2026): DESLIGADO por padrão
  // desde 30/11 — a agenda oficial é a do CRM (passo 1b) e o Dr. Wesley não reconhece o número.
  // Só volta a avisar se ele ligar em Ajustes da Iara.
  if ((await import('../memory/db')).getSetting('avisar_agendador') !== '1') return;
  try {
    await sendMessage(numeroAjuste('agenda'), `Agendar compromisso com ${name} em ${dateLabel}`, { assinar: false, interno: true });
  } catch (err) {
    console.error('[agenda] erro ao notificar agendador:', err);
  }
}
