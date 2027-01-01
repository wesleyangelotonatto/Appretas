// Abertura dos follow-ups de lead (pedido do Dr. Wesley de 23/12): "Fale que 'Aqui é o Wesley' antes da mensagem.
// Tente chamar a pessoa pelo nome do contato". Vale para quem não respondeu: anúncio e follow-up de leads que saem
// pelo número dele. Sem nome seguro (só o telefone, nome de fazenda ou empresa), sai sem nome.
import { getSession } from '../memory/db';
import { ehNome, melhorNome } from '../contatos/nomes';

export const RE_AQUI_E_WESLEY = /\baqui [ée] o wesley\b/i;

// Primeira palavra que não é nome de gente (nome de agenda, empresa, propriedade, tratamento)
const NAO_E_NOME = /^(dr|dra|doutor|doutora|sr|sra|seu|dona|adv|advogad[oa]|leads?|clientes?|contato|novo|nova|an[uú]ncio|ads|proagro|seguro|agro[a-zà-ÿ]*|agr[ií]cola|agricultura|agricultor|produtor|fazenda|faz|s[ií]tio|ch[aá]cara|est[aâ]ncia|granja|grupo|fam[ií]lia|loja|casa|auto|mec[aâ]nica|oficina|transportes?|com[eé]rcio|mercado|empresa|cooperativa|banco|deus|jesus|whatsapp|usu[aá]rio|user|eu|meu|minha|amor|vida|pai|m[aã]e|tio|tia)$/i;

export function primeiroNomeSeguro(nome?: string | null): string {
  if (!ehNome(nome)) return '';
  const p = (String(nome).trim().match(/^[^A-Za-zÀ-ÿ]*([A-Za-zÀ-ÿ]+)/) || [])[1] || '';
  if (p.length < 3 || p.length > 13 || NAO_E_NOME.test(p)) return '';
  // Letras soltas do perfil ("Mmm", "Wdro", casos de 24/12): três consoantes no começo, sem vogal nenhuma ou letra repetida 3 vezes
  const n = p.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (!/[aeiouy]/.test(n) || /(.)\1\1/.test(n) || /^(?!chr)[^aeiouy]{3}/.test(n)) return '';
  return p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
}

export function nomeParaChamar(phone: string, nomeCRM?: string | null): string {
  let daConversa: string | null = null;
  try { daConversa = (getSession(phone) as any)?.name || null; } catch { /* sem sessão */ }
  return primeiroNomeSeguro(melhorNome(nomeCRM)) || primeiroNomeSeguro(daConversa);
}

/** "Bom dia! Só pra eu entender…" + João → "Bom dia, João! Aqui é o Wesley. Só pra eu entender…" */
export function comAberturaDoWesley(texto: string, nome: string): string {
  const t = String(texto || '').trim();
  if (!t || RE_AQUI_E_WESLEY.test(t)) return t;
  // Aproveita o cumprimento que o texto já tem (com ou sem o nome), para não cumprimentar duas vezes
  const m = t.match(/^([Bb]om dia|[Bb]oa tarde|[Bb]oa noite|[Oo]l[aá]|[Oo]pa|[Oo]i)(?:,?\s+[A-ZÀ-Þ][a-zà-ÿ]+)?\s*[!.,]+\s*/);
  // "Não use 'oi'. Use 'Opa'" (Dr. Wesley, 23/12)
  const saudacao = m && !/^oi$/i.test(m[1]) ? m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase() : 'Opa';
  const resto = m ? t.slice(m[0].length) : t;
  return `${saudacao}${nome ? ', ' + nome : ''}! Aqui é o Wesley. ${resto.charAt(0).toUpperCase()}${resto.slice(1)}`.trim();
}
