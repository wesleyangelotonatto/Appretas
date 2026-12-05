import axios from 'axios';

const BASE = 'https://api.trello.com/1';
const KEY = () => process.env.TRELLO_API_KEY || '';
const TOKEN = () => process.env.TRELLO_API_TOKEN || '';
const BOARD_OP = () => process.env.TRELLO_BOARD_OPERACIONAL_ID || '';
const BOARD_VENDAS = () => process.env.TRELLO_BOARD_VENDAS_ID || '';

function auth() {
  return { key: KEY(), token: TOKEN() };
}

export async function buscarCardTrello(processoNumero: string): Promise<any | null> {
  try {
    const listsRes = await axios.get(`${BASE}/boards/${BOARD_OP()}/lists`, { params: auth() });
    for (const list of listsRes.data) {
      const cardsRes = await axios.get(`${BASE}/lists/${list.id}/cards`, { params: auth() });
      for (const card of cardsRes.data) {
        if (
          card.name?.includes(processoNumero) ||
          card.desc?.includes(processoNumero)
        ) {
          return card;
        }
      }
    }
    return null;
  } catch (err) {
    console.error('[trello] erro ao buscar card:', err);
    return null;
  }
}

// Busca um card pelo nome da parte e, se informado, da parte contrária (usado quando o cliente
// não sabe o número do processo, mas informa nome completo + contra quem é o processo)
export async function buscarCardPorNomes(nomeParte: string, nomeContraParte?: string): Promise<any | null> {
  try {
    const alvo1 = nomeParte.toLowerCase().trim();
    const alvo2 = nomeContraParte?.toLowerCase().trim();

    const listsRes = await axios.get(`${BASE}/boards/${BOARD_OP()}/lists`, { params: auth() });
    for (const list of listsRes.data) {
      const cardsRes = await axios.get(`${BASE}/lists/${list.id}/cards`, { params: auth() });
      for (const card of cardsRes.data) {
        const combined = `${card.name || ''} ${card.desc || ''}`.toLowerCase();
        const temParte1 = combined.includes(alvo1);
        const temParte2 = alvo2 ? combined.includes(alvo2) : true;
        if (temParte1 && temParte2) {
          return card;
        }
      }
    }
    return null;
  } catch (err) {
    console.error('[trello] erro ao buscar card por nomes:', err);
    return null;
  }
}

// Procura o caso pelo NOME do contato, tolerando nome do meio e acentos: o card precisa ter o primeiro
// e o último nome (ex.: "Vander Puntel" acha "VANDER LUIZ PUNTEL x BANCO"). Uma chamada só ao quadro.
export async function buscarCardPorNomeFlexivel(nome: string): Promise<any | null> {
  try {
    const limpa = (x: string) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const partes = limpa(nome).split(/[^a-z]+/).filter(t => t.length >= 3 && !['dos', 'das', 'del'].includes(t));
    if (partes.length < 2) return null;
    const primeiro = partes[0], ultimo = partes[partes.length - 1];
    // Lista por lista (a consulta do quadro inteiro de uma vez era recusada pelo Trello com erro 403)
    const listas = await axios.get(`${BASE}/boards/${BOARD_OP()}/lists`, { params: auth() });
    const todos: any[] = [];
    for (const l of listas.data || []) {
      const r = await axios.get(`${BASE}/lists/${l.id}/cards`, { params: { ...auth(), fields: 'name,desc,dateLastActivity,idList,shortUrl' } });
      (r.data || []).forEach((c: any) => todos.push(c));
    }
    const re = (t: string) => new RegExp('\\b' + t + '\\b');
    const achados = todos.filter((c: any) => { const n = limpa(c.name); return re(primeiro).test(n) && re(ultimo).test(n); });
    if (!achados.length) return null;
    // Mais de um caso com o mesmo nome: fica com o de movimentação mais recente
    achados.sort((a: any, b: any) => String(b.dateLastActivity || '').localeCompare(String(a.dateLastActivity || '')));
    return Object.assign(achados[0], { outrosCasosComEsseNome: achados.length - 1 });
  } catch (err) {
    console.error('[trello] erro ao buscar card pelo nome:', (err as Error).message);
    return null;
  }
}

export async function atualizarCardTrello(cardId: string, updates: { name?: string; desc?: string; idList?: string }): Promise<void> {
  try {
    await axios.put(`${BASE}/cards/${cardId}`, { ...updates, ...auth() });
  } catch (err) {
    console.error('[trello] erro ao atualizar card:', err);
  }
}

export async function adicionarNotaCard(cardId: string, nota: string, opts: { lancarErro?: boolean } = {}): Promise<void> {
  try {
    await axios.post(`${BASE}/cards/${cardId}/actions/comments`, {
      text: nota,
      ...auth(),
    });
  } catch (err) {
    console.error('[trello] erro ao adicionar nota no card:', err);
    if (opts.lancarErro) throw err;
  }
}

interface LeadData {
  name: string;
  phone: string;
  summary: string;
  type: string;
}

// Quadro "Vendas e Leads": todo lead precisa ter ao menos o nome do cliente e uma etiqueta.
// A etiqueta é escolhida pelo assunto; sem assunto identificado, "Outros Serviços".
export function escolherEtiquetaLead(texto: string, tipo: string): string {
  const t = (texto || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (/proagro/.test(t) && /(demor|parad|aguard|sem resposta|ainda nao|esperando|travad)/.test(t)) return 'Proagro Demorando';
  if (/proagro/.test(t)) return 'Proagro';
  if (/seguro/.test(t) && /(maquin|trator|colheitadeira|plantadeira|pulverizador|implemento)/.test(t)) return 'Seguro Máquina';
  if (/seguro/.test(t) && /(lavoura|safra|agricola|soja|milho|trigo|granizo|seca|geada)/.test(t)) return 'Seguro Agrícola';
  if (/(anuncio|instagram|facebook|vi o video|vi seu video|propaganda)/.test(t)) return 'TRÁFEGO PAGO';
  if (tipo === 'NOVO_CASO_CLIENTE_ANTIGO') return 'CLIENTE ANTIGO';
  return 'Outros Serviços';
}

async function idEtiquetaPorNome(nome: string): Promise<string | null> {
  const res = await axios.get(`${BASE}/boards/${BOARD_VENDAS()}/labels`, { params: { ...auth(), limit: 100 } });
  const alvo = nome.toLowerCase();
  const achada = (res.data as any[]).find(l => String(l.name || '').toLowerCase() === alvo);
  return achada?.id || null;
}

export async function criarCardLead(data: LeadData): Promise<string> {
  try {
    const digitos = String(data.phone).replace(/\D/g, '');
    const nomeEtiqueta = escolherEtiquetaLead(`${data.summary} ${data.name}`, data.type);
    const idEtiqueta = await idEtiquetaPorNome(nomeEtiqueta);

    // Não duplica: se já existe card do mesmo telefone no quadro, só garante nome e etiqueta
    const cardsRes = await axios.get(`${BASE}/boards/${BOARD_VENDAS()}/cards`, { params: { ...auth(), fields: 'name,desc,idLabels' } });
    const existente = (cardsRes.data as any[]).find(c => digitos.length >= 10 && String(c.desc || '').replace(/\D/g, '').includes(digitos.slice(-8)));
    if (existente) {
      const nomeAtual = String(existente.name || '');
      const ehSoNumero = /^[\d\s()+-]+$/.test(nomeAtual);
      const atualizar: any = {};
      if (ehSoNumero && data.name && !/^[\d\s()+-]+$/.test(data.name)) atualizar.name = data.name;
      if (!existente.idLabels?.length && idEtiqueta) atualizar.idLabels = idEtiqueta;
      if (Object.keys(atualizar).length) await axios.put(`${BASE}/cards/${existente.id}`, null, { params: { ...auth(), ...atualizar } });
      return existente.id;
    }

    // Lista "Novo Lead" pelo nome; se não existir, a primeira lista do quadro
    const listsRes = await axios.get(`${BASE}/boards/${BOARD_VENDAS()}/lists`, { params: auth() });
    const listas = listsRes.data as any[];
    const lista = listas.find(l => /novo lead/i.test(String(l.name))) || listas[0];
    if (!lista) throw new Error('Quadro Vendas e Leads sem listas');

    const desc = [
      `📱 Telefone: ${data.phone}`,
      `📋 Tipo: ${data.type}`,
      `💬 Resumo: ${data.summary}`,
      `🕒 Recebido: ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`,
    ].join('\n');

    const res = await axios.post(`${BASE}/cards`, {
      name: data.name || data.phone,
      desc,
      idList: lista.id,
      ...(idEtiqueta ? { idLabels: [idEtiqueta] } : {}),
      ...auth(),
    });
    console.log(`[trello] lead criado: ${data.name} — etiqueta ${nomeEtiqueta}`);
    return res.data.id;
  } catch (err) {
    console.error('[trello] erro ao criar card lead:', err);
    return '';
  }
}

// Telefone do cliente na descrição do card. A versão anterior exigia dígitos
// colados logo após a palavra "Telefone", então o formato usado nos cards reais
// — "Telefone (44) 99112-0462" — não casava, e TODO card de audiência e prazo
// era descartado por falta de telefone. Aceita parênteses, espaços e traços, e
// evita confundir com CPF e número de processo, que não têm esse formato.
// Depois do rótulo, pega o trecho inteiro de caracteres de telefone e só então
// conta os dígitos — recortar por um formato fixo truncava números com o código
// do país ("whatsapp 5544991120462" virava 5544991120).
const RE_TELEFONE_ROTULADO = /(?:telefone|fone|celular|whats?\s?app|tel)\.?\s*[:\-]?\s*([\d().\s\-]{9,25})/i;
const RE_TELEFONE_COM_DDD = /(\(\d{2}\)\s*9?\d{4}[\s.\-]?\d{4})/;
const RE_TELEFONE_COLADO = /((?:55)?\d{10,11})(?!\d)/;

export function extrairTelefoneDeTexto(texto: string): string | null {
  const t = texto || '';
  for (const re of [RE_TELEFONE_ROTULADO, RE_TELEFONE_COM_DDD, RE_TELEFONE_COLADO]) {
    const m = t.match(re);
    if (!m) continue;
    const so = m[1].replace(/[^0-9]/g, '');
    // Menos de 10 dígitos não é telefone com DDD; mais de 13 é outra coisa
    // (ou dois números grudados) — nesse caso tenta o padrão seguinte
    if (so.length >= 10 && so.length <= 13) return so;
  }
  return null;
}

// Comentários e checklists do card. A data da audiência nem sempre está no
// campo de vencimento — muitas vezes está escrita num comentário da equipe
// ("Audiência de Conciliação em 25 de setembro de 2026 às 14:30").
export async function getCardComentarios(cardId: string): Promise<string[]> {
  try {
    const res = await axios.get(`${BASE}/cards/${cardId}/actions`, {
      params: { ...auth(), filter: 'commentCard', limit: 20 },
    });
    return (res.data || []).map((a: any) => String(a?.data?.text || '')).filter(Boolean);
  } catch (err) {
    console.error('[trello] erro ao ler comentários do card:', err);
    return [];
  }
}

export async function getCardChecklists(cardId: string): Promise<string[]> {
  try {
    const res = await axios.get(`${BASE}/cards/${cardId}/checklists`, { params: auth() });
    const itens: string[] = [];
    for (const cl of res.data || []) {
      for (const it of cl.checkItems || []) {
        if (it?.name) itens.push(String(it.name));
      }
    }
    return itens;
  } catch (err) {
    console.error('[trello] erro ao ler checklists do card:', err);
    return [];
  }
}

export async function getCardsAudiencias(): Promise<any[]> {
  return getCardsFromList('audiência');
}

export async function getCardsPrazos(): Promise<any[]> {
  return getCardsFromList('prazo');
}

function semAcento(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

async function getCardsFromList(keyword: string): Promise<any[]> {
  try {
    const listsRes = await axios.get(`${BASE}/boards/${BOARD_OP()}/lists`, { params: auth() });
    const kw = semAcento(keyword);

    // Pegar a PRIMEIRA lista que contém a palavra escolhia a lista errada: no
    // quadro real, "SOLICITAÇÃO INICIAL e pedidos SEM PRAZO" vem antes de
    // "PRAZO (atos com prazo)" — ou seja, os avisos de prazo liam justamente a
    // lista de itens SEM prazo. Agora descarta as negativas ("sem prazo") e
    // prefere a lista cujo nome COMEÇA com a palavra. Sem acento, para casar
    // "audiencia" com "AUDIÊNCIAS".
    const candidatas = listsRes.data.filter((l: any) => {
      const nome = semAcento(String(l.name || ''));
      return nome.includes(kw) && !nome.includes(`sem ${kw}`);
    });
    const targetList = candidatas.find((l: any) => semAcento(String(l.name)).startsWith(kw)) || candidatas[0];

    if (!targetList) {
      console.warn(`[trello] nenhuma lista corresponde a "${keyword}" — nenhum aviso será enviado`);
      return [];
    }
    console.log(`[trello] lista "${keyword}" -> "${targetList.name}"`);

    // Traz comentários e checklists junto com os cards, numa requisição só.
    // Buscar card a card estourava o limite do Trello (HTTP 429) e o resultado
    // voltava vazio, como se as listas não tivessem nada.
    const comExtras = await axios.get(`${BASE}/lists/${targetList.id}/cards`, {
      params: { ...auth(), actions: 'commentCard', actions_limit: 20, checklists: 'all' },
    });
    return comExtras.data;
  } catch (err) {
    console.error(`[trello] erro ao buscar lista ${keyword}:`, err);
    return [];
  }
}
