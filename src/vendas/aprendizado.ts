// Aprendizado contínuo (4.12) e roteiros vivos (4.15, item 2). Nada entra sozinho:
// a destilação noturna (Haiku, 2h) só PROPÕE; o Wesley aprova, edita ou rejeita na tela
// Aprendizado. Só as aprovadas do produto (e as gerais) entram nas instruções da Iara.
import { getDb, getSetting, setSetting } from '../memory/db';
import { criarMensagem } from '../ia';
import { fichaDoCRM } from '../integrations/crm';

export const TIPOS = ['tom', 'pergunta', 'objecao', 'documento', 'proibicao', 'faq'];

export function tabelas() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS licoes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, produto TEXT, etapa TEXT, tipo TEXT, texto TEXT NOT NULL,
      exemplo TEXT, motivo TEXT, origem TEXT, status TEXT NOT NULL DEFAULT 'proposta',
      motivo_rejeicao TEXT, quem TEXT, versao_de INTEGER, usos INTEGER DEFAULT 0,
      criado_em INTEGER DEFAULT (unixepoch()), decidido_em INTEGER);
    CREATE TABLE IF NOT EXISTS roteiros (
      id INTEGER PRIMARY KEY AUTOINCREMENT, situacao TEXT NOT NULL, produto TEXT, aplica_quando TEXT,
      conteudo TEXT NOT NULL, origem TEXT, status TEXT NOT NULL DEFAULT 'proposta', motivo_rejeicao TEXT, quem TEXT,
      usos INTEGER DEFAULT 0, criado_em INTEGER DEFAULT (unixepoch()), decidido_em INTEGER);`);
}

const anonimizar = (t: string) => String(t || '')
  .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, '[CPF]').replace(/\+?\d[\d\s().-]{9,}\d/g, '[telefone]')
  .replace(/\b(seu|dona|sr\.?|sra\.?)\s+[A-ZÁÉÍÓÚÂÊÔÃÕ][a-záéíóúâêôãõç]+/g, '$1 [nome]');

// ===== Destilação noturna =====
export async function destilar(): Promise<{ propostas: number; roteiros: number }> {
  tabelas();
  const db = getDb();
  const desde = Number(getSetting('aprendizado_ultimo') || 0);
  const agora = Math.floor(Date.now() / 1000);
  // Fontes: placar do treino (aprovado/editado/descartado), correções, comparações com o que o humano respondeu
  const trein = db.prepare("SELECT phone, tipo, contexto, texto_original o, texto_final f FROM treinamento WHERE tipo LIKE 'vendas%' AND created_at > ? ORDER BY created_at LIMIT 200").all(desde) as any[];
  const corr = db.prepare("SELECT phone, original o, corrected f, context contexto FROM corrections WHERE created_at > ? ORDER BY created_at LIMIT 200").all(desde) as any[];
  let comp: any[] = [];
  try { comp = db.prepare("SELECT phone, mensagem_cliente c, resposta_real r, quem_respondeu q, rascunho_iara i, produto FROM vendas_comparacao WHERE criado_em > ? LIMIT 100").all(desde) as any[]; } catch { /* sem tabela */ }
  const itens: Array<{ produto: string; texto: string; phone: string }> = [];
  const prod = (ctx: string) => { try { return JSON.parse(ctx || '{}').produto || 'geral'; } catch { return 'geral'; } };
  const cli = (ctx: string) => { try { return JSON.parse(ctx || '{}').mensagemCliente || ''; } catch { return ''; } };
  trein.forEach(t => itens.push({ phone: t.phone, produto: prod(t.contexto), texto: (t.tipo === 'vendas_descartado' ? 'DESCARTADO' : t.o === t.f ? 'APROVADO SEM EDIÇÃO' : 'EDITADO') +
    `\nLead: ${cli(t.contexto)}\nIara: ${t.o}` + (t.o !== t.f && t.f ? `\nWesley deixou: ${t.f}` : '') + (t.tipo === 'vendas_descartado' ? `\nMotivo: ${(() => { try { return JSON.parse(t.contexto).motivoDescarte || '-'; } catch { return '-'; } })()}` : '') }));
  corr.forEach(c => { if (!trein.some(t => t.o === c.o)) itens.push({ phone: c.phone, produto: prod(c.contexto), texto: `CORREÇÃO\nIara: ${c.o}\nWesley: ${c.f}` }); });
  comp.forEach(c => itens.push({ phone: c.phone, produto: c.produto || 'geral', texto: `COMPARAÇÃO (conversa real)\nLead: ${c.c}\n${c.q} respondeu: ${c.r}\nIara teria dito: ${c.i}` }));
  if (!itens.length) { setSetting('aprendizado_ultimo', String(agora)); return { propostas: 0, roteiros: 0 }; }

  // Resultado da conversa (etapa atual no CRM), para saber o que deu certo
  const etapaDe: Record<string, string> = {};
  for (const ph of [...new Set(itens.map(i => i.phone))].slice(0, 60)) {
    const f = await fichaDoCRM(ph).catch(() => null); etapaDe[ph] = f?.etapa?.nome || 'sem etapa';
  }
  const porProduto: Record<string, typeof itens> = {};
  itens.forEach(i => { (porProduto[i.produto] = porProduto[i.produto] || []).push(i); });
  let propostas = 0, nRot = 0;
  for (const [produto, lista] of Object.entries(porProduto)) {
    const existentes = db.prepare("SELECT texto, status FROM licoes WHERE (produto = ? OR produto = 'geral') AND status IN ('aprovada','rejeitada','proposta')").all(produto) as any[];
    const pedido = `Você analisa conversas de venda de um escritório de advocacia do agro (Iara = secretária virtual; Wesley = advogado). Produto: ${produto}.
Compare o que a Iara disse, o que o Wesley corrigiu/respondeu e o resultado (etapa atual do lead), e proponha LIÇÕES OBJETIVAS e gerais (não sobre um cliente específico), no máximo 6.
Cada lição: uma regra curta e acionável. Ex.: "Proagro: quando o banco negou por perda fora do zoneamento, perguntar a data do plantio antes de pedir documentos."
Não proponha nada que já exista abaixo (aprovada, proposta ou rejeitada) nem que contradiga regras fixas: não negar ser IA, não dar parecer jurídico, não prometer resultado, honorários e escada de negociação só conforme a tabela, LGPD.
Se houver 3 ou mais exemplos de uma mesma situação difícil que deu certo, proponha também um ROTEIRO da situação.
LIÇÕES JÁ EXISTENTES:
${existentes.map(e => `- [${e.status}] ${e.texto}`).join('\n') || '(nenhuma)'}
EXEMPLOS:
${lista.slice(0, 40).map((i, k) => `#${k + 1} (resultado: ${etapaDe[i.phone] || '?'})\n${anonimizar(i.texto).slice(0, 900)}`).join('\n\n')}
Responda SOMENTE JSON: {"licoes":[{"etapa":"código 2 dígitos ou null","tipo":"${TIPOS.join('|')}","texto":"...","exemplo":"trecho curto anonimizado","motivo":"por que, citando o exemplo"}],
"roteiros":[{"situacao":"nome curto","aplica_quando":"...","conteudo":"o que perguntar, o que dizer, objeções e como superar"}]}`;
    try {
      const r = await criarMensagem('rapido', { max_tokens: 2500, essencial: false, messages: [{ role: 'user', content: pedido }] });
      const b = r.content[0]; const t = b && b.type === 'text' ? b.text : '';
      const j = JSON.parse((t.match(/\{[\s\S]*\}/) || ['{}'])[0]);
      const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9à-ú ]/g, '').trim();
      const ja = new Set(existentes.map(e => norm(e.texto)));
      for (const l of (j.licoes || []).slice(0, 6)) {
        if (!l.texto || ja.has(norm(l.texto))) continue;
        db.prepare('INSERT INTO licoes (produto, etapa, tipo, texto, exemplo, motivo, origem) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(produto, /^\d{2}$/.test(String(l.etapa)) ? l.etapa : null, TIPOS.includes(l.tipo) ? l.tipo : 'tom', anonimizar(l.texto).slice(0, 500), anonimizar(l.exemplo || '').slice(0, 600), String(l.motivo || '').slice(0, 500), 'destilação ' + new Date().toLocaleDateString('pt-BR'));
        propostas++;
      }
      for (const rt of (j.roteiros || []).slice(0, 2)) {
        if (!rt.situacao || !rt.conteudo) continue;
        db.prepare('INSERT INTO roteiros (situacao, produto, aplica_quando, conteudo, origem) VALUES (?, ?, ?, ?, ?)').run(String(rt.situacao).slice(0, 120), produto, String(rt.aplica_quando || '').slice(0, 400), anonimizar(rt.conteudo).slice(0, 3000), 'destilação ' + new Date().toLocaleDateString('pt-BR'));
        nRot++;
      }
    } catch (err) { console.error('[aprendizado] destilação', produto, (err as Error).message); }
  }
  setSetting('aprendizado_ultimo', String(agora));
  return { propostas, roteiros: nRot };
}

// ===== Uso nas instruções (só aprovadas; produto da conversa + gerais) =====
export function blocoParaInstrucoes(produtoNome: string | null, etapa: string | null): string {
  try {
    tabelas();
    const db = getDb();
    const ls = db.prepare("SELECT id, tipo, texto, etapa FROM licoes WHERE status = 'aprovada' AND (produto = 'geral' OR produto = ?) ORDER BY id").all(produtoNome || 'geral') as any[];
    const rel = ls.filter(l => !l.etapa || !etapa || l.etapa === etapa);
    const rs = db.prepare("SELECT id, situacao, aplica_quando, conteudo FROM roteiros WHERE status = 'aprovada' AND (produto = 'geral' OR produto = ?)").all(produtoNome || 'geral') as any[];
    if (rel.length) db.prepare(`UPDATE licoes SET usos = usos + 1 WHERE id IN (${rel.map(() => '?').join(',')})`).run(...rel.map(l => l.id));
    return [
      rel.length ? '\n\n=== LIÇÕES APROVADAS PELO DR. WESLEY (siga) ===\n' + rel.map(l => `- (${l.tipo}) ${l.texto}`).join('\n') : '',
      rs.length ? '\n\n=== ROTEIROS DE SITUAÇÃO APROVADOS (use só se a conversa for desta situação; orientam, não são texto fixo) ===\n' + rs.map(r => `## ${r.situacao}\nQuando: ${r.aplica_quando}\n${r.conteudo}`).join('\n\n') : '',
    ].join('');
  } catch { return ''; }
}

export function listar() {
  tabelas();
  const db = getDb();
  return {
    licoes: db.prepare("SELECT * FROM licoes WHERE status IN ('proposta','aprovada') ORDER BY status = 'aprovada', produto, id DESC LIMIT 500").all(),
    roteiros: db.prepare("SELECT * FROM roteiros WHERE status IN ('proposta','aprovada') ORDER BY status = 'aprovada', id DESC LIMIT 200").all(),
    rejeitadas: (db.prepare("SELECT COUNT(*) n FROM licoes WHERE status = 'rejeitada'").get() as any).n,
    ultimo: Number(getSetting('aprendizado_ultimo') || 0),
  };
}

// aprovar / editar / rejeitar / arquivar (desfazer). Edição cria nova versão e arquiva a anterior.
export function decidir(tabela: 'licoes' | 'roteiros', id: number, acao: string, quem: string, dados: any = {}) {
  tabelas();
  const db = getDb();
  const x = db.prepare(`SELECT * FROM ${tabela} WHERE id = ?`).get(id) as any;
  if (!x) return { erro: 'não encontrado' };
  const agora = Math.floor(Date.now() / 1000);
  if (acao === 'rejeitar') db.prepare(`UPDATE ${tabela} SET status = 'rejeitada', motivo_rejeicao = ?, quem = ?, decidido_em = ? WHERE id = ?`).run(String(dados.motivo || '').slice(0, 300), quem, agora, id);
  else if (acao === 'arquivar') db.prepare(`UPDATE ${tabela} SET status = 'arquivada', quem = ?, decidido_em = ? WHERE id = ?`).run(quem, agora, id);
  else if (acao === 'aprovar') {
    const novoTexto = String(dados.texto || '').trim();
    if (tabela === 'licoes' && novoTexto && novoTexto !== x.texto) {
      db.prepare(`UPDATE licoes SET status = 'arquivada', decidido_em = ? WHERE id = ?`).run(agora, id);
      db.prepare("INSERT INTO licoes (produto, etapa, tipo, texto, exemplo, motivo, origem, status, quem, versao_de, decidido_em) VALUES (?, ?, ?, ?, ?, ?, ?, 'aprovada', ?, ?, ?)")
        .run(x.produto, x.etapa, x.tipo, novoTexto.slice(0, 500), x.exemplo, x.motivo, x.origem, quem, id, agora);
    } else if (tabela === 'roteiros' && novoTexto && novoTexto !== x.conteudo) {
      db.prepare(`UPDATE roteiros SET status = 'aprovada', conteudo = ?, quem = ?, decidido_em = ? WHERE id = ?`).run(novoTexto.slice(0, 3000), quem, agora, id);
    } else db.prepare(`UPDATE ${tabela} SET status = 'aprovada', quem = ?, decidido_em = ? WHERE id = ?`).run(quem, agora, id);
  } else return { erro: 'ação inválida' };
  return { ok: true };
}

export function criarManual(d: { produto?: string; etapa?: string; tipo?: string; texto: string }, quem: string) {
  tabelas();
  if (!String(d.texto || '').trim()) return { erro: 'texto vazio' };
  getDb().prepare("INSERT INTO licoes (produto, etapa, tipo, texto, origem, status, quem, decidido_em) VALUES (?, ?, ?, ?, 'escrita pelo Wesley', 'aprovada', ?, unixepoch())")
    .run(d.produto || 'geral', d.etapa || null, TIPOS.includes(String(d.tipo)) ? d.tipo : 'tom', String(d.texto).slice(0, 500), quem);
  return { ok: true };
}

// Exemplos parecidos (4.12, item 5): 2–3 rascunhos do mesmo produto que o Wesley aprovou SEM edição
// (ou o texto final que ele deixou), escolhidos pela semelhança com a mensagem atual do lead.
export function exemplosParecidos(produtoNome: string | null, mensagem: string): string {
  try {
    const n = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 3);
    const alvo = new Set(n(mensagem));
    if (!alvo.size) return '';
    const rows = getDb().prepare("SELECT contexto, texto_original o, texto_final f FROM treinamento WHERE tipo = 'vendas' AND texto_final != '' ORDER BY created_at DESC LIMIT 400").all() as any[];
    const cands = rows.map(r => { let c: any = {}; try { c = JSON.parse(r.contexto || '{}'); } catch { /* */ } return { prod: c.produto || null, cli: String(c.mensagemCliente || ''), resp: r.f, semEdicao: r.o === r.f }; })
      .filter(c => c.cli && (!produtoNome || c.prod === produtoNome))
      .map(c => { const w = n(c.cli); const inter = w.filter(x => alvo.has(x)).length; return { ...c, nota: inter / Math.max(3, Math.min(w.length, alvo.size)) + (c.semEdicao ? 0.05 : 0) }; })
      .filter(c => c.nota >= 0.25).sort((a, b) => b.nota - a.nota).slice(0, 3);
    if (!cands.length) return '';
    return 'EXEMPLOS DE SITUAÇÕES PARECIDAS QUE O DR. WESLEY APROVOU (referência de tom e conteúdo; não copie):\n' +
      cands.map((c, i) => `${i + 1}. Lead: "${anonimizar(c.cli).slice(0, 300)}"\n   Resposta aprovada: "${anonimizar(c.resp).slice(0, 500)}"`).join('\n');
  } catch { return ''; }
}
