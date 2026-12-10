import { criarMensagem } from '../ia';

// Leitura do conteúdo de foto e PDF que o cliente manda (caso de 10/12, +55 49 98433-1124).
// Antes a Iara só via o nome do arquivo ("imagem_2026-12-10_19h50.jpg"): o laudo final do perito chegou em
// foto e ela pediu o laudo de novo no mesmo minuto. Agora cada imagem e PDF é lido e vira uma linha curta
// ("Laudo final da BB Seguros, cebola, granizo, prejuízo 8,88%"), que entra na conversa junto do nome do
// arquivo. Vídeo e áudio não passam por aqui.

const LIMITE_IMAGEM = 4.5 * 1024 * 1024; // a API aceita até 5 MB por imagem
const LIMITE_PDF = 25 * 1024 * 1024;
const TEMPO_MAXIMO_MS = 30000;

const TIPOS_IMAGEM: Record<string, 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'> = {
  'image/jpeg': 'image/jpeg', 'image/jpg': 'image/jpeg', 'image/png': 'image/png', 'image/webp': 'image/webp', 'image/gif': 'image/gif',
};

const PEDIDO = `Você ajuda a secretária de um escritório de advocacia do agro (seguro agrícola, Proagro, dívida rural, leilão) a saber o que um cliente mandou pelo WhatsApp.
Diga em UMA linha curta (no máximo 25 palavras), em português, O QUE É este arquivo e os dados principais que aparecem nele.
Exemplos do formato:
- Laudo final da BB Seguros (cebola, granizo), prejuízo 8,88%, vistoria em 18/11/2026
- Apólice de seguro agrícola do Banco do Brasil, proposta 83973567
- Comunicado de perda do Proagro, soja, safra 2025/26
- Foto da lavoura de cebola com dano de granizo
- RG do cliente
- Print de conversa de WhatsApp
Se não der para ler ou não for documento, descreva o que a imagem mostra em poucas palavras. Não invente número, valor ou data que não esteja legível.
Responda só a linha, sem aspas e sem explicação.`;

export function podeLer(tipo: string | undefined, mimetype: string | undefined, nome?: string): 'imagem' | 'pdf' | null {
  const m = String(mimetype || '').toLowerCase().split(';')[0].trim();
  if (tipo === 'image' || TIPOS_IMAGEM[m]) return 'imagem';
  if (m === 'application/pdf' || /\.pdf$/i.test(String(nome || ''))) return 'pdf';
  return null;
}

// Devolve a linha que descreve o arquivo, ou null quando não dá para ler (sem chave, arquivo grande, erro).
// Nunca lança erro: a leitura é um extra, a mensagem do cliente segue o caminho normal sem ela.
export async function lerArquivo(tipo: string | undefined, base64: string | undefined, mimetype?: string, nome?: string): Promise<string | null> {
  if (!base64 || !process.env.ANTHROPIC_API_KEY) return null;
  const qual = podeLer(tipo, mimetype, nome);
  if (!qual) return null;
  const bytes = Math.floor(base64.length * 3 / 4);
  if ((qual === 'imagem' && bytes > LIMITE_IMAGEM) || (qual === 'pdf' && bytes > LIMITE_PDF)) {
    console.log(`[leitor] ${nome || qual} grande demais para ler (${Math.round(bytes / 1024)} KB)`);
    return null;
  }
  const m = String(mimetype || '').toLowerCase().split(';')[0].trim();
  const bloco: any = qual === 'imagem'
    ? { type: 'image', source: { type: 'base64', media_type: TIPOS_IMAGEM[m] || 'image/jpeg', data: base64 } }
    : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } };
  try {
    const r = await Promise.race([
      criarMensagem('rapido', { max_tokens: 120, messages: [{ role: 'user', content: [bloco, { type: 'text', text: PEDIDO }] }] }),
      new Promise<null>(res => setTimeout(() => res(null), TEMPO_MAXIMO_MS)),
    ]);
    if (!r) { console.warn(`[leitor] ${nome || qual}: leitura passou de ${TEMPO_MAXIMO_MS / 1000} s, segue sem ela`); return null; }
    const b = r.content[0];
    const linha = limparLinha(b && b.type === 'text' ? b.text : '');
    if (linha) console.log(`[leitor] ${nome || qual}: ${linha}`);
    return linha || null;
  } catch (err) {
    console.error(`[leitor] ${nome || qual}:`, (err as Error).message);
    return null;
  }
}

export function limparLinha(t: string): string {
  return String(t || '').replace(/[\r\n]+/g, ' ').replace(/^[-•\s"'“]+|["'”\s]+$/g, '').replace(/[\[\]]/g, '').trim().slice(0, 220);
}

// Texto que vai para a conversa: sempre com a marca "[Documento recebido: …]" (outras partes da Iara e o
// resumo do dia procuram por ela), o que o arquivo é, quando lido, e a legenda que o cliente escreveu.
export function textoDoAnexo(nomeArquivo: string, conteudo: string | null, legenda?: string, falha?: string): string {
  const marca = `[Documento recebido: ${nomeArquivo}${conteudo ? ' — conteúdo: ' + conteudo : ''}${falha ? ' — ' + falha : ''}]`;
  const leg = String(legenda || '').trim();
  return leg ? `${leg}\n${marca}` : marca;
}
