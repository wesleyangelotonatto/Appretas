// Expressões de espanto do interior ("barbaridade", "que absurdo", "meu Deus"...). Pedido do Dr. Wesley de 11/12:
// a Iara usou "Barbaridade" duas vezes em três mensagens. A regra de 10/12 (no máximo uma por mensagem, nunca a
// mesma duas vezes na conversa) estava só no texto do prompt, com "Barbaridade" como primeiro exemplo em três
// lugares, e nada no código conferia. Agora: o prompt recebe a lista do que já foi usado e do que está livre, e
// antes de sair a mensagem passa por ajustarEspanto, que tira a expressão repetida.

type Msg = { role: string; body: string };

// Cada grupo conta como UMA expressão: "que absurdo" e "que coisa absurda" são a mesma reação repetida.
export const GRUPOS_ESPANTO: Array<{ id: string; re: RegExp; frases: string[] }> = [
  { id: 'barbaridade', re: /\bbarbaridade\b/i, frases: ['Barbaridade'] },
  { id: 'absurdo', re: /\b(que (coisa )?absurd[ao]|absurdo o que)\b/i, frases: ['Que coisa absurda', 'Que absurdo o que fizeram contigo'] },
  { id: 'meu_deus', re: /\bmeu deus\b/i, frases: ['Meu Deus, como pode fazerem isso?'] },
  { id: 'nossa', re: /\bnossa\b[,!]?\s*(que|como)\b/i, frases: ['Nossa, que coisa de doido o que fizeram', 'Nossa, que coisa ein'] },
  { id: 'imagino', re: /\bimagino (a|o) (revolta|indigna[çc][ãa]o|tristeza|sufoco|preju[íi]zo)\b/i, frases: ['Imagino a revolta'] },
];

const norm = (t: string) => String(t || '').normalize('NFC');

// Regra do Dr. Wesley de 14/12 ("não podemos banalizar o uso das frases de espanto", caso Leonir): espanto só quando
// a ÚLTIMA fala do contato conta uma injustiça ou algo grave (negaram, não pagaram, cancelaram, enganaram, prejuízo,
// perdeu a lavoura...). E com parcimônia: no máximo MAX_ESPANTOS_CONVERSA na conversa inteira.
export const RE_INJUSTICA = /\b(negad[oa]s?|negaram|negou|neg(a|am) pagar|n[aã]o (me )?pag(ou|aram|a|am)|n[aã]o quer(em)? pagar|pag(ou|aram) (s[oó] )?(menos|metade|pouco)|cancelad[oa]|cancelaram|engan(ad[oa]|aram|ou)|enrol(ad[oa]|aram|ando|am)|absurd|injust|roub|golpe|cobra(ram|ndo|m) a mais|cobran[cç]a indevida|me ferr|preju[ií]z|perd(i|emos|eu) tudo|perd(i|emos|eu) a (lavoura|safra|planta[cç][aã]o|colheita)|recusad[oa]|recusaram|n[aã]o cobri[ru]|n[aã]o cobre|tomaram|leil[aã]o|penhor|execu[cç][aã]o|bloque(aram|ado|ada|io)|sumiram|n[aã]o resolve[mr]?|desesper)/i;
export const MAX_ESPANTOS_CONVERSA = 2;
export function contouInjustica(texto: string): boolean { return RE_INJUSTICA.test(norm(texto)); }
const ultimaFalaDoContato = (historico: Msg[]) => { const c = historico.filter(m => m.role === 'client'); return c.length ? c[c.length - 1].body : ''; };

export function espantosEm(texto: string): string[] {
  return GRUPOS_ESPANTO.filter(g => g.re.test(norm(texto))).map(g => g.id);
}

// O que o escritório (Iara ou Dr. Wesley) já disse na conversa. Usa o histórico inteiro que chega aqui, antes de
// qualquer encurtamento para o prompt (PR 17), para não "esquecer" uma expressão dita lá atrás.
export function espantosUsados(historico: Msg[]): { usados: string[]; ultimaTeve: boolean; total: number } {
  const falas = historico.filter(m => m.role !== 'client');
  const usados = new Set<string>();
  let total = 0;
  for (const m of falas) { const e = espantosEm(m.body); e.forEach(id => usados.add(id)); if (e.length) total++; }
  const ultima = falas.length ? falas[falas.length - 1].body : '';
  return { usados: Array.from(usados), ultimaTeve: espantosEm(ultima).length > 0, total };
}

// Instrução concreta para o prompt: o que já saiu, o que está livre e se esta mensagem pode ter espanto.
export function blocoEspanto(historico: Msg[], ultimaDoContato?: string): string {
  const { usados, ultimaTeve, total } = espantosUsados(historico);
  const contou = contouInjustica(ultimaDoContato ?? ultimaFalaDoContato(historico));
  const livres = GRUPOS_ESPANTO.filter(g => !usados.includes(g.id)).flatMap(g => g.frases);
  const nomes = GRUPOS_ESPANTO.filter(g => usados.includes(g.id)).map(g => `"${g.frases[0]}"`);
  return `EXPRESSÕES DE ESPANTO NESTA CONVERSA (regras de 11/12 e 14/12: "não podemos banalizar o uso das frases de espanto"):
- Espanto é EXCEÇÃO. Só reaja assim quando a última mensagem do lead contar uma injustiça ou algo grave (negaram, pagaram menos, cancelaram, enganaram, perdeu a lavoura, leilão). Pergunta, cumprimento, dado da entrevista, documento, "paguei tudo", "não tive problema": NUNCA leva espanto. No máximo uma por mensagem e ${MAX_ESPANTOS_CONVERSA} na conversa inteira.
- ${usados.length ? `Já usadas nesta conversa, NÃO use de novo (nem parecida): ${nomes.join(', ')}.` : 'Nenhuma usada ainda nesta conversa.'}
- ${!contou ? 'A última mensagem do lead NÃO contou injustiça nem algo grave: nesta, NÃO use nenhuma expressão de espanto.' : total >= MAX_ESPANTOS_CONVERSA ? `Já saíram ${total} nesta conversa: não use mais nenhuma; reaja em poucas palavras simples.` : ultimaTeve ? 'A mensagem anterior do escritório JÁ teve uma expressão de espanto: nesta, NÃO use nenhuma; vá direto ao assunto.' : livres.length ? `Se couber uma, escolha uma destas que ainda não saíram: ${livres.map(f => `"${f}"`).join(', ')}.` : 'Todas já foram usadas: não use mais nenhuma nesta conversa.'}`;
}

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

// Rede de segurança: se a mensagem repete uma expressão já usada, traz duas na mesma mensagem, ou vem logo depois
// de outra mensagem com espanto, a expressão sai. Só mexe quando ela está no começo (onde a Iara sempre põe),
// tirando a frase inteira se ela for só a exclamação, ou só o trecho até a primeira vírgula.
export function ajustarEspanto(mensagem: string, historico: Msg[], ultimaDoContato?: string): { mensagem: string; tirou: string[] } {
  const { usados, ultimaTeve, total } = espantosUsados(historico);
  // Regra de 14/12: sem injustiça na última fala do contato, ou com o limite da conversa atingido, nenhum espanto fica
  const semEspanto = !contouInjustica(ultimaDoContato ?? ultimaFalaDoContato(historico)) || total >= MAX_ESPANTOS_CONVERSA;
  let texto = norm(mensagem).trim();
  const tirou: string[] = [];
  for (let volta = 0; volta < 3; volta++) {
    const achados = espantosEm(texto);
    if (!achados.length) break;
    const proibidos = achados.filter(id => semEspanto || usados.includes(id) || ultimaTeve);
    const sobra = achados.length > 1; // duas expressões na mesma mensagem: a do começo sai
    if (!proibidos.length && !sobra) break;
    const alvo = GRUPOS_ESPANTO.find(g => (proibidos.length ? proibidos : achados).includes(g.id) && g.re.test(texto.split(/(?<=[.!?])\s+/)[0]));
    if (!alvo) break; // a expressão está no meio da mensagem: não arrisca cortar (o revisor aponta)
    const frases = texto.split(/(?<=[.!?])\s+/);
    const primeira = frases[0];
    let novo: string;
    if (primeira.split(/\s+/).length <= 8 && frases.length > 1) {
      novo = frases.slice(1).join(' ');
    } else {
      const m = primeira.match(/^([^,!?.]*)[,!]\s*/);
      if (!m || !alvo.re.test(m[1]) || m[1].split(/\s+/).length > 5) break;
      novo = primeira.slice(m[0].length) + (frases.length > 1 ? ' ' + frases.slice(1).join(' ') : '');
    }
    novo = cap(novo.trim());
    if (novo.length < 8) break;
    texto = novo; tirou.push(alvo.id);
  }
  return { mensagem: tirou.length ? texto : mensagem, tirou };
}
