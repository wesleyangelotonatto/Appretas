// Nome dos contatos na Iara. Ordem de confiança:
// 1) nome escrito à mão pelo Dr. Wesley (fica fixo: nada automático troca);
// 2) nome do contato no WhatsApp/agenda do aparelho; 3) nome de perfil que a pessoa usa no WhatsApp;
// 4) nome no CRM ou na planilha de clientes; 5) nome dito na conversa ("meu nome é…").
// Nada é adivinhado: sem fonte segura, o contato continua aparecendo pelo número.
import { getDb, getSession, upsertSession, getSetting, setSetting } from '../memory/db';

const DO_ESCRITORIO = /wesley\s+veiga|^iara\b|secret[áa]ria|veiga\s+advogad/i;

export function ehNome(n: any): boolean {
  const t = String(n || '').trim();
  if (t.length < 2 || t.length > 60) return false;
  if (!/[a-zà-ú]{2}/i.test(t)) return false;        // precisa de letras
  if (/\d{4,}/.test(t)) return false;                // telefone, processo, CPF
  if (DO_ESCRITORIO.test(t)) return false;           // nunca o nome do próprio escritório
  return true;
}

export const nomeFixo = (phone: string) => getSetting('nome_fixo:' + phone) === '1';

// Melhor nome entre os candidatos, na ordem dada
export function melhorNome(...candidatos: any[]): string | null {
  const n = candidatos.find(ehNome);
  return n ? String(n).trim().replace(/\s+/g, ' ') : null;
}

// Preenche o nome quando o contato ainda está só com o número. Não cria conversa nova nem troca nome existente.
export function aprenderNome(phone: string, candidatos: any[], io?: any): string | null {
  try {
    if (nomeFixo(phone)) return null;
    const s = getSession(phone) as any;
    if (!s || ehNome(s.name)) return null;
    const nome = melhorNome(...candidatos);
    if (!nome) return null;
    upsertSession(phone, { name: nome });
    io?.emit('session_update', { phone, name: nome });
    return nome;
  } catch (err) { console.error('[nomes] aprender:', (err as Error).message); return null; }
}

// Nome escrito à mão no painel: vale daqui para frente
export function fixarNome(phone: string, nome: string): { ok?: boolean; erro?: string; nome?: string } {
  const n = String(nome || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (n.length < 2 || !/[a-zà-ú]{2}/i.test(n)) return { erro: 'Escreva o nome do contato.' };
  upsertSession(phone, getSession(phone) ? { name: n } : { name: n, status: 'ativo' });
  setSetting('nome_fixo:' + phone, '1');
  // Leva o nome ao CRM (sem colocar o contato no funil)
  const url = process.env.CRM_URL, chave = process.env.CRM_API_KEY;
  if (url && chave) fetch(url.replace(/\/$/, '') + '/api/integracao/contato/' + phone.replace(/\D/g, '') + '/nome', {
    method: 'POST', headers: { 'x-api-key': chave, 'Content-Type': 'application/json' }, body: JSON.stringify({ nome: n }), signal: AbortSignal.timeout(10000),
  }).catch((err) => console.error('[nomes] CRM:', (err as Error).message));
  return { ok: true, nome: n };
}

// Contatos recentes ainda sem nome: procura no CRM e na planilha de clientes (uma passada, sem pressa)
let rodando = false;
export async function preencherNomesQueFaltam(limite = 150): Promise<number> {
  if (rodando) return 0; rodando = true;
  let achados = 0;
  try {
    const desde = Math.floor(Date.now() / 1000) - 30 * 86400;
    const sem = (getDb().prepare('SELECT phone, name FROM sessions WHERE updated_at > ? ORDER BY updated_at DESC').all(desde) as any[])
      .filter((s) => !ehNome(s.name) && /^\d{10,13}$/.test(String(s.phone)) && !nomeFixo(s.phone)).slice(0, limite);
    if (!sem.length) return 0;
    const { fichaDoCRM } = await import('../integrations/crm');
    const { lookupSheets } = await import('../lookup/sheets');
    for (const s of sem) {
      let nome: string | null = null;
      try { nome = melhorNome(((await fichaDoCRM(s.phone)) as any)?.nome); } catch { /* segue */ }
      if (!nome) { try { const c: any = await lookupSheets(s.phone); nome = melhorNome(c?.displayName, c?.name); } catch { /* segue */ } }
      if (nome && aprenderNome(s.phone, [nome])) achados++;
      await new Promise((r) => setTimeout(r, 150));
    }
    console.log(`[nomes] contatos sem nome: ${sem.length} | preenchidos pelo CRM/planilha: ${achados}`);
  } catch (err) { console.error('[nomes] preencher:', (err as Error).message); }
  finally { rodando = false; }
  return achados;
}

// Etiqueta "Clientes Processos ativos" para TODOS os clientes da planilha de processos (pedido de 05/12).
// Pode rodar quantas vezes for preciso: quem já está etiquetado é pulado, quem o Dr. Wesley desmarcou à mão não
// é remarcado, e o que falhou por o WhatsApp estar desconectado é refeito na próxima rodada.
let marcando = false;
export let ultimaMarcacao: any = null;
export async function marcarClientesDaPlanilha(aplicar: boolean): Promise<any> {
  if (marcando) return { erro: 'Já há uma marcação em andamento.', ultima: ultimaMarcacao };
  const { listarClientesDaPlanilha } = await import('../lookup/sheets');
  const clientes = await listarClientesDaPlanilha();
  if (!aplicar) return { simulacao: true, clientesComTelefone: clientes.length, exemplos: clientes.slice(0, 8).map(c => `${c.name || '(sem nome)'} · ${c.phone} · ${c.processes.length} processo(s)`) };
  marcando = true;
  const r = { inicio: Date.now(), fim: 0, total: clientes.length, aplicadas: 0, jaTinham: 0, ignoradosDesmarcadosAMao: 0, semWhatsApp: 0, erros: 0 };
  (async () => {
    const { registrarNaFicha } = await import('../integrations/crm');
    // Quem falhou (o CRM ou o Waspeed demorou a responder) é tentado de novo na mesma rodada, 5 e 15 min
    // depois, em vez de esperar o dia seguinte (15/12: 2 clientes falhavam todo dia e ficavam sem etiqueta).
    // Quem falha 3 dias seguidos (número sem WhatsApp, ou que o Waspeed não consegue etiquetar) descansa 7 dias:
    // sem isso, os mesmos contatos geravam 6 erros todo dia na auditoria (reauditoria de 20/12).
    const { getSetting, setSetting } = await import('../memory/db');
    let hist: Record<string, { n: number; ate?: number; nome?: string }> = {};
    try { hist = JSON.parse(getSetting('planilha_falhas') || '{}') || {}; } catch { hist = {}; }
    const descansando = clientes.filter(c => (hist[c.phone]?.ate || 0) > Date.now());
    let fila = clientes.filter(c => !((hist[c.phone]?.ate || 0) > Date.now()));
    (r as any).descansando = descansando.map(c => (c.name || '?') + ' ' + c.phone);
    for (let volta = 0; volta < 3 && fila.length; volta++) {
      if (volta) { await new Promise(z => setTimeout(z, (volta === 1 ? 5 : 10) * 60 * 1000)); r.erros = 0; }
      const falharam: typeof clientes = [];
      for (const c of fila) {
        try {
          const x: any = await registrarNaFicha(c.phone, { tipo: 'etiqueta', nome: 'Clientes Processos ativos', motivo: 'Telefone na planilha de processos' + (c.name ? ' (' + c.name + ')' : '') + (c.processes.length ? ': ' + c.processes.slice(0, 2).join(', ') : '') });
          if (!x) { r.erros++; falharam.push(c); }
          else if (x.ignorado) r.ignoradosDesmarcadosAMao++;
          else if (x.jaTinha) r.jaTinham++;
          else if (x.ok) { r.aplicadas++; await new Promise(z => setTimeout(z, 2500)); } // etiqueta nova no WhatsApp: sem pressa
          else { r.semWhatsApp++; await new Promise(z => setTimeout(z, 300)); }           // marcado no CRM; a etiqueta do WhatsApp fica para a próxima rodada
          if (ehNome(c.name)) aprenderNome(c.phone, [c.name]);
        } catch { r.erros++; falharam.push(c); }
      }
      if (falharam.length) console.log(`[cliente-ativo] ${falharam.length} falha(s) na tentativa ${volta + 1}: ${falharam.map(c => (c.name || '?') + ' ' + c.phone).join('; ')}`);
      fila = falharam;
    }
    const falhos = new Set(fila.map(c => c.phone));
    for (const c of clientes) {
      if (falhos.has(c.phone)) { const h = hist[c.phone] || { n: 0 }; h.n++; h.nome = c.name || h.nome; if (h.n >= 3) { h.ate = Date.now() + 7 * 86400000; h.n = 0; } hist[c.phone] = h; }
      else if (hist[c.phone] && !((hist[c.phone].ate || 0) > Date.now())) delete hist[c.phone];
    }
    try { setSetting('planilha_falhas', JSON.stringify(hist)); } catch { /* segue */ }
    (r as any).falharamHoje = fila.map(c => (c.name || '?') + ' ' + c.phone);
    r.fim = Date.now(); ultimaMarcacao = r; marcando = false;
    console.log(`[cliente-ativo] planilha: ${r.total} cliente(s) | etiquetas novas ${r.aplicadas} | já tinham ${r.jaTinham} | sem WhatsApp agora ${r.semWhatsApp} | desmarcados à mão ${r.ignoradosDesmarcadosAMao} | erros ${r.erros}`);
  })().catch(err => { marcando = false; console.error('[cliente-ativo] planilha:', (err as Error).message); });
  return { ok: true, iniciado: true, total: clientes.length };
}
