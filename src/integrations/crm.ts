// Leitura da ficha e da configuração do CRM (fonte única de etapas, números e
// motivos de perda). Usa a chave CRM_API_KEY. Configuração em cache por 1 h;
// ficha sempre lida na hora. Falha no CRM devolve null: a Iara segue sem ela.
const TTL_CONFIG = 60 * 60 * 1000;
let cacheConfig: { em: number; dados: unknown } | null = null;

async function getCRM<T>(caminho: string): Promise<T | null> {
  const url = process.env.CRM_URL, chave = process.env.CRM_API_KEY;
  if (!url || !chave) return null;
  try {
    const r = await fetch(url.replace(/\/$/, '') + caminho, { headers: { 'x-api-key': chave }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) { console.error(`[crm] ${caminho}: HTTP ${r.status}`); return null; }
    return (await r.json()) as T;
  } catch (err) {
    console.error(`[crm] ${caminho}:`, (err as Error).message);
    return null;
  }
}

export interface FichaCRM {
  tel: string; nome: string;
  etapa: { codigo: string; nome: string; dias: number | null; atrasado: boolean } | null;
  proximo: { passo: string | null; responsavel: string | null; prazo: string | null };
  origem: string | null; produto: string | null; etiquetas: string[];
  resultado: { resultado: string; motivo: string | null } | null;
  ligacoesENotas: Array<{ em: number; tipo: string; titulo: string; detalhe: string | null; autor: string | null }>;
  sugestoesPendentes: string[];
  perfil?: string | null;
  entrevista?: {
    produto?: string;
    respostas?: Record<string, { pergunta?: string; resposta: string; em?: number }>;
    objecoes?: Array<{ codigo?: string; resumo: string; resposta?: string; superada?: boolean; em?: number }>;
    indicios?: Record<string, 'sim' | 'nao' | 'nao_sabe'>;
    negociacao?: { rodada: number; formaPagamento?: string } | null;
  } | null;
  notasIara?: Array<{ em: number; detalhe: string | null }>;
  envios?: Record<string, number>;
  tarefasAbertas?: string[];
  documentos?: { completos: boolean; faltam: string[]; dataPrometida: string | null } | null;
  // Ficha do caso (resumo, documentos, combinados, o que falta), feita pelo CRM a partir da conversa INTEIRA (inclusive
  // a do Dr. Wesley, áudios e documentos). É a memória do contato que a Iara lê antes de responder (regra de 16/12).
  resumoCaso?: ResumoCasoCRM | null;
}

export interface ResumoCasoCRM { texto: string; em: number; ultimaMsg: number }

// Pede ao CRM a ficha do caso em dia. esperar=true: o CRM atualiza agora e devolve (pode levar até ~1 min);
// false: só devolve a que tem e, se estiver atrasada, atualiza em segundo plano.
export async function pedirResumoDoCaso(phone: string, esperar: boolean): Promise<ResumoCasoCRM | null> {
  const url = process.env.CRM_URL, chave = process.env.CRM_API_KEY;
  if (!url || !chave) return null;
  try {
    const r = await fetch(url.replace(/\/$/, '') + '/api/integracao/ficha/' + encodeURIComponent(phone.replace(/\D/g, '')) + '/resumo-caso', {
      method: 'POST', headers: { 'x-api-key': chave, 'Content-Type': 'application/json' }, body: JSON.stringify({ esperar }),
      signal: AbortSignal.timeout(esperar ? 70000 : 10000),
    });
    if (!r.ok) { console.error(`[crm] resumo-caso: HTTP ${r.status}`); return null; }
    const j: any = await r.json();
    return j?.resumoCaso && j.resumoCaso.texto ? j.resumoCaso as ResumoCasoCRM : null;
  } catch (err) { console.error('[crm] resumo-caso:', (err as Error).message); return null; }
}

// Registro na ficha: rascunho, nota interna, tarefa para o Wesley ou perfil vivo
export async function registrarNaFicha(phone: string, corpo: Record<string, unknown>) {
  const url = process.env.CRM_URL, chave = process.env.CRM_API_KEY;
  if (!url || !chave) return null;
  try {
    const r = await fetch(url.replace(/\/$/, '') + '/api/integracao/ficha/' + encodeURIComponent(phone.replace(/\D/g, '')) + '/registro', {
      method: 'POST', headers: { 'x-api-key': chave, 'Content-Type': 'application/json' }, body: JSON.stringify(corpo), signal: AbortSignal.timeout(15000),
    });
    return await r.json();
  } catch (err) { console.error('[crm] registrarNaFicha:', (err as Error).message); return null; }
}

export function fichaDoCRM(phone: string): Promise<FichaCRM | null> {
  return getCRM<FichaCRM>('/api/integracao/ficha/' + encodeURIComponent(phone.replace(/\D/g, '')));
}

export async function configDoCRM(): Promise<Record<string, unknown> | null> {
  if (cacheConfig && Date.now() - cacheConfig.em < TTL_CONFIG) return cacheConfig.dados as Record<string, unknown>;
  const d = await getCRM<Record<string, unknown>>('/api/integracao/config');
  if (d) cacheConfig = { em: Date.now(), dados: d };
  return d ?? (cacheConfig?.dados as Record<string, unknown> | undefined) ?? null;
}

// Pede ao CRM para mover a etapa; nas etapas de decisão (02, 07, 11) o CRM
// transforma o pedido em sugestão para o Wesley aprovar.
export async function sugerirEtapa(phone: string, para: string, dados: Record<string, unknown> = {}) {
  const url = process.env.CRM_URL, chave = process.env.CRM_API_KEY;
  if (!url || !chave) return null;
  try {
    const r = await fetch(url.replace(/\/$/, '') + '/api/ficha/' + encodeURIComponent(phone.replace(/\D/g, '')) + '/etapa', {
      method: 'POST', headers: { 'x-api-key': chave, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...dados, para }), signal: AbortSignal.timeout(20000),
    });
    return await r.json();
  } catch (err) { console.error('[crm] sugerirEtapa:', (err as Error).message); return null; }
}

// Transcrição de áudio repassada ao CRM (4.13): evita transcrever duas vezes
// Só transcrição que deu certo vai ao CRM: com a falha ("não foi possível transcrever") o CRM tenta por conta própria.
// doWesley: áudio do Dr. Wesley (16/12: era transcrito pela Iara e pelo CRM, gastando em dobro o limite do Groq).
export async function enviarTranscricaoAoCRM(phone: string, texto: string, doWesley = false) {
  const url = process.env.CRM_URL, chave = process.env.CRM_API_KEY;
  if (!url || !chave || !texto || /não foi possível transcrever|sem conteúdo disponível/i.test(texto)) return;
  try {
    await fetch(url.replace(/\/$/, '') + '/api/integracao/transcricao', {
      method: 'POST', headers: { 'x-api-key': chave, 'Content-Type': 'application/json' },
      body: JSON.stringify({ telefone: phone.replace(/\D/g, ''), texto, doWesley }), signal: AbortSignal.timeout(10000),
    });
  } catch (err) { console.error('[crm] transcricao:', (err as Error).message); }
}
