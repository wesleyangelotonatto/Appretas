import { getCardsPrazos, extrairTelefoneDeTexto, getCardChecklists, getCardComentarios } from '../integrations/trello';
import { consultarDjen } from '../integrations/djen';
import { criarMensagem } from '../ia';
import { salvarAvisoPendente } from '../memory/db';
import { sendMessage, anotarNoTrelloAoConfirmar } from '../responder/send';
import { lookupSheets, lookupSheetsPorProcesso } from '../lookup/sheets';

// Prazos: verifica lista PRAZOS no Trello todos os dias úteis às 08h
// Envia aviso ao cliente no dia do prazo

export async function cronPrazos(): Promise<void> {
  if (!(await import('../vendas/vendas')).secretariaLigada()) return; // função Secretária desligada (4.4)
  const today = new Date(new Date().toLocaleString('en-US', { timeZone: process.env.TZ_APP || 'America/Sao_Paulo' }));

  const cards = await getCardsPrazos();

  for (const card of cards) {
    try {
      const prazoDateRaw = extractDueDateFromCard(card);
      if (!prazoDateRaw) continue;
      // Normaliza para o fuso de São Paulo antes de comparar — sem isso, comparar
      // getDate()/getMonth() de um Date com getters locais do servidor (UTC no Railway)
      // contra "today" (já em São Paulo) pode acusar prazo errado perto da meia-noite
      const prazoDate = new Date(prazoDateRaw.toLocaleString('en-US', { timeZone: process.env.TZ_APP || 'America/Sao_Paulo' }));

      // Verifica se o prazo é hoje
      const isToday =
        prazoDate.getDate() === today.getDate() &&
        prazoDate.getMonth() === today.getMonth() &&
        prazoDate.getFullYear() === today.getFullYear();

      if (!isToday) continue;

      let phone = extrairTelefoneDeTexto(card.desc || '');
      let clientName = '';
      // Usa o nome do card como label legível (partes + tipo de ação).
      // Remove número de processo se vier embutido no nome — o cliente não sabe o número.
      const processInfo = (card.name || '').replace(/\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}\s*[-–]?\s*/g, '').trim() || card.name;

      if (phone) {
        const contact = await lookupSheets(phone);
        clientName = contact?.name || '';
      } else {
        // Sem telefone no card — tenta encontrar pelo número do processo na planilha
        const processo = extractProcessFromCard(card);
        if (!processo) {
          console.warn(`[cron-prazos] card sem telefone e sem processo: "${card.name}"`);
          continue;
        }
        const contact = await lookupSheetsPorProcesso(processo);
        if (!contact?.phone) {
          console.warn(`[cron-prazos] processo ${processo} não encontrado na planilha — card: "${card.name}"`);
          continue;
        }
        phone = contact.phone;
        clientName = contact.name || '';
        console.log(`[cron-prazos] telefone via planilha para "${card.name}": ${phone} (${clientName})`);
      }

      // 4.13: identifica O QUE será cumprido cruzando DJEN + card do Trello (checklist e último comentário).
      // Com certeza → envia citando o ato; sem certeza → rascunho para aprovação no painel (Avisos).
      const processo = extractProcessFromCard(card);
      const ato = await identificarAto(card, processo);
      const base = `Olá, tudo bem? Aqui é a Iara, secretária do Dr. Wesley. Passando pra te avisar que hoje nós vamos cumprir um prazo no seu processo (${processInfo})`;
      const fim = `. Não é nada pra se preocupar: é só pra mostrar que estamos cuidando do processo e dando andamento nele. Qualquer dúvida fico à disposição.`;
      const msg = base + (ato.ato ? `: ${ato.ato}` : '') + fim;

      if (!ato.certo) {
        salvarAvisoPendente({
          tipo: 'prazo', cardId: card.id, cardNome: String(card.name || '').slice(0, 200), processo: processo || '',
          phone: phone || '', nome: clientName, datasJson: JSON.stringify([{ dataIso: prazoDateRaw.toISOString(), origem: 'card do Trello', trecho: 'Ato sugerido: ' + (ato.ato || '(não identificado)') + ' — ' + ato.motivo }]),
          mensagem: msg, cadastrado: !!phone, momento: 'dia',
        });
        console.log(`[cron-prazos] aviso de prazo para aprovação (${ato.motivo}): ${card.name}`);
        continue;
      }

      const resultado = await sendMessage(phone, msg, { rotulo: 'aviso de prazo', contexto: 'decidir', proativo: true });
      // Só anota no Trello depois que o WhatsApp confirmar que a mensagem saiu
      anotarNoTrelloAoConfirmar(phone, resultado, card.id, `[IARA] Aviso de prazo enviado ao cliente em ${today.toLocaleDateString('pt-BR')}${ato.ato ? ' (' + ato.ato + ')' : ''}`, 'aviso de prazo');

      console.log(`[cron-prazos] aviso para ${clientName || phone}: ${resultado.status}`);
    } catch (err) {
      console.error('[cron-prazos] erro ao processar card:', card.id, err);
    }
  }
}

function extractDueDateFromCard(card: any): Date | null {
  if (card.due) return new Date(card.due);

  const desc = card.desc || card.name || '';
  const dateMatch = desc.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (dateMatch) {
    // Meio-dia em São Paulo (15h UTC): "AAAA-MM-DD" puro vira meia-noite UTC, que em
    // São Paulo ainda é o dia anterior — o aviso saía um ou dois dias antes
    return new Date(Date.UTC(parseInt(dateMatch[3], 10), parseInt(dateMatch[2], 10) - 1, parseInt(dateMatch[1], 10), 15, 0, 0));
  }
  return null;
}


function extractProcessFromCard(card: any): string | null {
  const combined = `${card.name} ${card.desc}`;
  const match = combined.match(/\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}/);
  return match ? match[0] : null;
}


// Descobre o ato do prazo de hoje (ex.: "a contestação", "o recurso") pelo DJEN e pelo Trello.
// certo=false quando as fontes não batem ou não dizem o ato: aí o Wesley aprova antes do envio.
async function identificarAto(card: any, processo: string | null): Promise<{ ato: string | null; certo: boolean; motivo: string }> {
  try {
    const [djen, checklist, comentarios] = await Promise.all([
      processo ? consultarDjen(processo) : Promise.resolve(null),
      getCardChecklists(card.id).catch(() => [] as string[]),
      getCardComentarios(card.id).catch(() => [] as string[]),
    ]);
    const fontes = [
      `Card: ${card.name || ''}\n${String(card.desc || '').slice(0, 800)}`,
      checklist.length ? `Checklist: ${checklist.slice(0, 15).join('; ')}` : '',
      comentarios.length ? `Último comentário: ${String(comentarios[0]).slice(0, 500)}` : '',
      djen ? `DJEN (última comunicação, ${djen.dataAndamento}): ${djen.ultimoAndamento}` : 'DJEN: sem comunicação encontrada',
    ].filter(Boolean).join('\n');
    const r = await criarMensagem('rapido', { max_tokens: 200, essencial: false, messages: [{ role: 'user', content:
      `Um escritório de advocacia tem um prazo HOJE neste processo. Pelas fontes abaixo, diga qual ato será cumprido, em linguagem simples para um produtor rural (ex.: "vamos apresentar a nossa resposta ao que o banco alegou", "vamos entrar com o recurso"). Nunca cite número de processo nem prometa resultado.
Responda SOMENTE JSON: {"ato": "frase curta começando com 'vamos'" ou null, "certo": true só se as fontes indicam claramente o mesmo ato, "motivo": "curto"}
${fontes}` }] });
    const b = r.content[0]; const t = b && b.type === 'text' ? b.text : '';
    const j = JSON.parse((t.match(/\{[\s\S]*\}/) || ['{}'])[0]);
    return { ato: j.ato ? String(j.ato).slice(0, 200) : null, certo: j.certo === true && !!j.ato, motivo: String(j.motivo || '') };
  } catch (err) {
    return { ato: null, certo: false, motivo: 'falha ao identificar: ' + (err as Error).message };
  }
}
