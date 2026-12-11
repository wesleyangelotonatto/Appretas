// Histórico que vai para os modelos de resposta (Sonnet), com custo contido (pedido de 11/12):
// as últimas MENSAGENS_INTEIRAS vão completas; as anteriores entram encurtadas, como um resumo
// do restante da conversa, sem nenhuma chamada extra à IA.
export const MENSAGENS_INTEIRAS = Number(process.env.HISTORICO_MENSAGENS_INTEIRAS) || 15;
export const CORTE_ANTIGAS = 160; // caracteres de cada mensagem antiga

type Msg = { role: string; body: string };

function quem(role: string): string {
  return role === 'client' ? 'Cliente' : role === 'iara' ? 'Iara' : 'Dr. Wesley';
}

function encurtar(texto: string, max: number): string {
  const t = String(texto || '').replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : t.slice(0, max - 1).trimEnd() + '…';
}

// Texto do histórico pronto para o prompt. Vazio quando não há mensagens.
export function formatarHistorico(historico: Msg[], inteiras = MENSAGENS_INTEIRAS): string {
  if (!historico.length) return '';
  const corte = Math.max(0, historico.length - inteiras);
  const antigas = historico.slice(0, corte), recentes = historico.slice(corte);
  const linhas: string[] = [];
  if (antigas.length) {
    linhas.push(`(Resumo das ${antigas.length} mensagens anteriores, encurtadas:)`);
    for (const m of antigas) linhas.push(`${quem(m.role)}: ${encurtar(m.body, CORTE_ANTIGAS)}`);
    linhas.push('(Últimas mensagens, completas:)');
  }
  for (const m of recentes) linhas.push(`${quem(m.role)}: ${m.body}`);
  return linhas.join('\n');
}
