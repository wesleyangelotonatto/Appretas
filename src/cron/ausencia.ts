import { getAusenciasPendentes, marcarAusenciaEnviada, houveRespostaDeWesley } from '../memory/db';
import { avisoEmVigor, enviarAviso, limparPendencia } from '../ausencia/ausencia';
import { motivoSemAusencia } from '../flow/ausenciaLead';
import { fichaDoCRM } from '../integrations/crm';
import { io } from '../server';

// Roda às 07h: entrega o aviso de ausência aos contatos que mandaram mensagem
// fora da janela 07h-22h e ainda não foram avisados
export async function cronAusenciaPendentes(): Promise<void> {
  if (!(await import('../vendas/vendas')).secretariaLigada()) return; // função Secretária desligada (4.4)
  const pendentes = getAusenciasPendentes();
  if (!pendentes.length) {
    console.log('[cron-ausencia] nenhum aviso pendente');
    return;
  }

  const hojeStr = new Date().toLocaleDateString('sv-SE', { timeZone: process.env.TZ_APP || 'America/Sao_Paulo' });
  let enviados = 0;

  const minutosAtividade = parseInt(process.env.MINUTOS_ATIVIDADE_WESLEY || '') || 90;

  for (const phone of pendentes) {
    try {
      // Mesma trava do fluxo ao vivo: se Wesley já assumiu a conversa, o aviso
      // represado perdeu o sentido e fica só para o dia em que ele não atender
      if (houveRespostaDeWesley(minutosAtividade, phone)) {
        console.log(`[cron-ausencia] suprimido — Wesley já respondeu ${phone}`);
        marcarAusenciaEnviada(phone, hojeStr); // limpa a pendência para não sair fora de contexto amanhã
        continue;
      }
      // O aviso represado só faz sentido se a pessoa AINDA está sem resposta e escreveu nas últimas 12 horas.
      // Antes saía mesmo com a conversa já respondida ou encerrada dias antes (caso de 05/12).
      const { getDb } = await import('../memory/db');
      const ult = getDb().prepare('SELECT role, created_at FROM messages WHERE phone = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(phone) as any;
      const agoraS = Math.floor(Date.now() / 1000);
      if (!ult || ult.role !== 'client' || agoraS - Number(ult.created_at) > 12 * 3600) {
        console.log(`[cron-ausencia] suprimido — ${phone} já foi respondido ou a mensagem é antiga`);
        marcarAusenciaEnviada(phone, hojeStr);
        continue;
      }
      // O aviso que vale agora de manhã. Se a ausência já terminou, não há o que avisar: a resposta de 1 h cuida dele
      const aviso = avisoEmVigor();
      if (!aviso) { limparPendencia(phone); continue; }
      // Virou lead durante a noite, ou a triagem o reconheceu depois: não recebe
      if (motivoSemAusencia(phone, await fichaDoCRM(phone).catch(() => null))) { limparPendencia(phone); continue; }
      if (!(await enviarAviso(phone, aviso.texto, io))) {
        console.log(`[cron-ausencia] não saiu — ${phone} continua pendente`);
        continue;
      }
      marcarAusenciaEnviada(phone, hojeStr);
      enviados++;
    } catch (err) {
      console.error(`[cron-ausencia] erro ao enviar para ${phone}:`, err);
    }
  }

  console.log(`[cron-ausencia] ${enviados} aviso(s) pendente(s) entregue(s)`);
}
