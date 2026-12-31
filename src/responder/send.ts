import axios from 'axios';
import {
  getSetting, setSetting, salvarTreinamento, enfileirarEnvio, registrarEnvioFalho,
  enviosParaTentar, atualizarEnvioFila, limparEnviosAntigos,
  registrarConfirmacaoPendente, confirmacoesPendentesPorChave, marcarConfirmacao, expirarConfirmacoes,
} from '../memory/db';
import { adicionarNotaCard } from '../integrations/trello';

// Resultado de um envio: só 'enviado' e 'na_fila' significam que a mensagem vai
// (ou já foi) para o cliente. Pausa, calibragem e duplicada nunca saem.
// apos_wesley: barrado pelo porteiro, porque o Dr. Wesley falou por último (regra de 17/12, ver responder/porteiro.ts)
export type StatusEnvio = 'enviado' | 'na_fila' | 'bloqueado' | 'calibragem' | 'duplicado' | 'retido' | 'apos_wesley';
// texto: o texto que saiu, sem cabeçalho (pode ter sido adaptado à conversa pela leitura do caso)
export interface ResultadoEnvio { status: StatusEnvio; corpo: string; texto?: string; }

const API_URL = () => process.env.WASPEED_API_URL || 'https://api-whatsapp.wascript.com.br';
import { tokenWaspeed, idWhatsapp } from '../config/linhas';
import { RE_AQUI_E_WESLEY } from '../followup/abertura';
import { ehSaudacaoEmAudio, caminhoDoAudio, configSaudacao, segundosDoMp3 } from '../saudacao/lead';

// Trava de emergência: quando pausado, nenhum envio sai para o WhatsApp.
// Ponto único de bloqueio — cobre webhook, crons e painel, já que todos passam por aqui.
// Controlado em tempo real pelo botão do painel (setting 'sistema_pausado' no banco);
// a variável de ambiente SISTEMA_PAUSADO só serve como valor inicial antes do 1º toggle.
export function sistemaPausado(): boolean {
  const setting = getSetting('sistema_pausado');
  if (setting !== null) return setting === '1';
  return process.env.SISTEMA_PAUSADO === 'true';
}

// Toda mensagem que o sistema envia volta pelo webhook como evento "fromMe".
// Sem esse registro, o eco da própria fala da Iara seria gravado de novo no
// histórico como se fosse uma resposta digitada pelo Wesley. Guarda por 5 min.
const enviadasRecentemente = new Map<string, number>();
const ECO_TTL_MS = 5 * 60 * 1000;

export function chaveEco(phone: string, text: string): string {
  return `${phone.replace(/[^0-9]/g, '').slice(-10)}|${text.trim().slice(0, 120)}`;
}

export function registrarEnvioProprio(phone: string, text: string) {
  const agora = Date.now();
  for (const [k, t] of enviadasRecentemente) {
    if (agora - t > ECO_TTL_MS) enviadasRecentemente.delete(k);
  }
  enviadasRecentemente.set(chaveEco(phone, text), agora);
}

// true se esse texto foi enviado pelo próprio sistema há pouco (é eco, não fala nova)
export function isEcoDeEnvioProprio(phone: string, text: string): boolean {
  const k = chaveEco(phone, text);
  const t = enviadasRecentemente.get(k);
  if (t === undefined) return false;
  if (Date.now() - t > ECO_TTL_MS) {
    enviadasRecentemente.delete(k);
    return false;
  }
  return true;
}

// Áudio enviado pelo sistema também volta pelo webhook como "fromMe", mas sem texto para comparar (e o WhatsApp
// recodifica o arquivo). Sem este registro ele era gravado como áudio do Dr. Wesley, e o porteiro calava a Iara naquela
// conversa. Cada envio vale por um eco só, por 3 min; havendo duração nos dois lados, ela precisa bater.
const audiosProprios: Array<{ tel: string; em: number; segundos: number; transcricao: string }> = [];
const ECO_AUDIO_MS = 3 * 60 * 1000;
const fimDoTel = (phone: string) => String(phone).replace(/@.*/, '').replace(/\D/g, '').slice(-8);
export function registrarAudioProprio(phone: string, segundos = 0, transcricao = '') {
  const reg = { tel: fimDoTel(phone), em: Date.now(), segundos, transcricao };
  audiosProprios.push(reg);
  return () => { const i = audiosProprios.indexOf(reg); if (i >= 0) audiosProprios.splice(i, 1); };
}
export function consumirEcoDeAudio(phone: string, segundos?: number | null): { transcricao: string } | null {
  const agora = Date.now(), tel = fimDoTel(phone);
  for (let i = audiosProprios.length - 1; i >= 0; i--) if (agora - audiosProprios[i].em > ECO_AUDIO_MS) audiosProprios.splice(i, 1);
  const i = audiosProprios.findIndex(a => a.tel === tel && (!segundos || !a.segundos || Math.abs(a.segundos - segundos) <= 3));
  return i < 0 ? null : audiosProprios.splice(i, 1)[0];
}

// Assinatura em negrito e itálico no topo de toda fala da Iara (no WhatsApp,
// *_texto_* é negrito + itálico). Fica em linha própria, antes do texto.
// Nome com que a atendente se apresenta ao cliente (Central da Iara → Atendente). Por dentro o
// sistema continua chamando de "Iara"; a troca é feita só no texto que sai para o cliente.
export function nomeAtendente(): string { const n = String(getSetting('nome_atendente') || '').trim(); return n || 'Iara'; }
export function comNomeDaAtendente(texto: string): string {
  const n = nomeAtendente();
  return n === 'Iara' ? texto : texto.replace(/\bIara\b/g, n);
}
export const ASSINATURA_IARA = '*_Iara - Secretária_*';

function assinarComoIara(text: string): string {
  if (text.startsWith(ASSINATURA_IARA)) return text;
  return `${ASSINATURA_IARA}\n${text}`;
}

// assinar=false para mensagens que NÃO são da Iara: envio direto do Wesley pelo
// painel e avisos internos ao agendador. O padrão é assinar, de modo que qualquer
// novo ponto de envio da Iara já saia identificado sem precisar lembrar disso.
// Modo calibragem: o sistema recebe, interpreta e redige normalmente, mas NENHUMA
// mensagem chega ao cliente — tudo que sairia é registrado no banco de treinamento.
// Resumos diários, notas e salvamento de arquivos no Drive seguem funcionando, pois
// não são mensagens ao cliente. Controlado pelo painel (setting 'modo_calibragem');
// a variável MODO_CALIBRAGEM só define o valor inicial antes do 1º toggle.
export function modoCalibragem(): boolean {
  const setting = getSetting('modo_calibragem');
  if (setting !== null) return setting === '1';
  return process.env.MODO_CALIBRAGEM === 'true';
}

// Registra no banco de calibração o que teria sido enviado e devolve true para
// interromper o envio. Ponto único: cobre aviso de ausência, urgência, follow-ups,
// prazos, audiências e qualquer ponto de envio futuro, sem depender de lembrar deles.
function interceptadoParaCalibragem(phone: string, texto: string, rotulo: string): boolean {
  if (!modoCalibragem()) return false;
  try {
    salvarTreinamento({ phone, tipo: 'automatica', contexto: rotulo, textoOriginal: texto, textoFinal: texto });
  } catch (err) {
    console.error('[calibragem] falha ao registrar no banco de treinamento:', err);
  }
  console.log(`[calibragem] ${rotulo} NÃO enviado para ${phone} — registrado para calibração`);
  return true;
}

// Opções de envio sobre a leitura do caso (regra absoluta do Dr. Wesley de 15/12, ver responder/contexto.ts):
// contexto 'literal' = texto que não pode passar pela leitura (dado do PIX/e-mail, confirmação de descadastro, texto
//   aprovado ou mandado pelo Dr. Wesley, abertura de lead já decidida pela triagem que leu a 1ª mensagem);
// contexto 'decidir' = aviso cujo texto não pode mudar (prazo, audiência, golpe): a leitura só decide se sai;
// proativo = envio por iniciativa do escritório (follow-up, aviso): se não couber na conversa, não sai e não vira rascunho.
export type OpcoesEnvio = { assinar?: boolean; rotulo?: string; interno?: boolean; contexto?: 'literal' | 'decidir'; proativo?: boolean };

// Texto proativo segurado pela leitura do caso: quando, por contato + tipo (não repete a leitura no mesmo dia).
// Guardado no banco (17/12): na memória do processo zerava a cada publicação (6 em 16/12) e a leitura era refeita.
const retidosHoje = {
  get(chave: string): number { try { return Number(getSetting('retido_proativo:' + chave) || 0); } catch { return 0; } },
  set(chave: string, em: number) { try { setSetting('retido_proativo:' + chave, String(em)); } catch { /* */ } },
};

function alertarPainel(phone: string, mensagem: string) {
  import('../server').then(({ io }: any) => io?.emit('alert', { phone, type: 'texto_segurado', message: mensagem, priority: 'high' })).catch(() => {});
}

export async function sendMessage(
  phone: string,
  text: string,
  opts: OpcoesEnvio = {}
): Promise<ResultadoEnvio> {
  // Porta única de saída (15/12): todo texto a cliente que NÃO foi escrito lendo a conversa (frase fixa, aviso
  // automático, qualquer ponto de envio novo) passa pela leitura do caso antes de sair. Pausa e calibragem vêm antes,
  // para não gastar IA com o que não vai sair.
  // Porteiro (regra do Dr. Wesley de 17/12): se a última mensagem da conversa é dele, nada automático sai
  if (!opts.interno) {
    try {
      const motivo = require('./porteiro').barrarAposWesley(phone, { rotulo: opts.rotulo, interno: opts.interno });
      if (motivo) {
        console.log(`[porteiro] não enviado (${opts.rotulo || 'mensagem'}) — ${phone}: ${motivo}`);
        return { status: 'apos_wesley', corpo: text };
      }
    } catch (err) { console.error('[porteiro]', (err as Error).message); }
  }
  const ehDoEscritorio = opts.interno === true || (opts.assinar === false && opts.rotulo !== 'aviso de golpe');
  if (!ehDoEscritorio && !sistemaPausado() && !modoCalibragem() && opts.contexto !== 'literal') {
    try {
      const ctx = await import('./contexto');
      // Por contato + tipo de texto (16/12: o aviso de golpe muda um pouco a cada vez e era relido a cada 10 min)
      const chaveRetido = String(phone).replace(/\D/g, '').slice(-8) + '|' + (opts.rotulo || text.trim().slice(0, 200));
      if (opts.proativo && Date.now() - (retidosHoje.get(chaveRetido) || 0) < 20 * 3600 * 1000) {
        // Já segurado há pouco: não gasta outra leitura com o mesmo texto (16/12: 14 tentativas a cada 10 min)
        return { status: 'retido', corpo: text };
      }
      if (!ctx.foiEscritoPeloContexto(phone, text)) {
        const c = await ctx.conferirSaida(phone, text, { rotulo: opts.rotulo, modo: opts.contexto === 'decidir' ? 'decidir' : 'adaptar', proativo: opts.proativo });
        if (c.acao === 'nao_enviar') {
          console.log(`[send] texto automático SEGURADO pela leitura do caso (${opts.rotulo || 'mensagem'}) — ${phone}: ${c.motivo}`);
          if (!opts.proativo) {
            // Resposta a cliente nunca some: vai para a fila de aprovação com o motivo, e o painel avisa
            const { savePendingApproval } = require('../memory/db');
            savePendingApproval(phone, text, JSON.stringify({ regra: 'texto automático segurado pela leitura do caso (15/12)', rotulo: opts.rotulo || null, motivoAprovacao: [c.motivo] }));
            alertarPainel(phone, `Texto automático não combinava com a conversa e foi para a sua aprovação: ${c.motivo}`);
          }
          if (opts.proativo) retidosHoje.set(chaveRetido, Date.now());
          return { status: 'retido', corpo: text };
        }
        if (c.acao === 'adaptar') {
          console.log(`[send] texto automático adaptado à conversa (${opts.rotulo || 'mensagem'}) — ${phone}: ${c.motivo}`);
          text = c.texto;
        }
      }
    } catch (err) { console.error('[send] leitura do caso:', (err as Error).message); }
  }
  // Lead nunca ouve falar de recesso, férias ou ausência (31/12), venha o texto de onde vier
  if (!opts.interno && opts.contexto !== 'literal' && !ehSaudacaoEmAudio(text)) {
    const limpo = await (await import('../ausencia/ausencia')).textoParaContato(phone, text);
    if (!limpo) {
      const { savePendingApproval } = require('../memory/db');
      savePendingApproval(phone, text, JSON.stringify({ regra: 'lead não recebe recado de ausência (31/12)', rotulo: opts.rotulo || null, motivoAprovacao: ['O texto só falava de recesso ou ausência, e este contato é lead'] }));
      alertarPainel(phone, 'Texto sobre recesso ou ausência não foi enviado porque o contato é lead. Está na sua aprovação.');
      return { status: 'retido', corpo: text };
    }
    text = limpo;
  }
  // Lead em atendimento de Vendas: a mensagem sai SEM o cabeçalho "Iara - Secretária" (decisão de 05/12:
  // ninguém assina cada mensagem no WhatsApp; para o lead isso denuncia sistema). Clientes continuam com ele.
  let semCabecalho = false;
  try { semCabecalho = opts.assinar !== false && require('../memory/db').getSetting('lead_sem_cabecalho:' + String(phone).replace(/\D/g, '')) === '1'; } catch { /* segue com cabeçalho */ }
  // "Aqui é o Wesley" (follow-up de lead, 23/12) nunca sai com o cabeçalho "Iara - Secretária", nem quando ele aprova o rascunho
  if (opts.assinar !== false && RE_AQUI_E_WESLEY.test(text)) semCabecalho = true;
  // Sem cabeçalho, o texto precisa se identificar sozinho quando cita o Dr. Wesley (trava de 09/12)
  let textoLead = text;
  if (semCabecalho) { try { textoLead = require('./identificacao').garantirIdentificacao(phone, text, nomeAtendente()); } catch { /* segue */ } }
  const corpo = opts.assinar === false || ehSaudacaoEmAudio(text) ? text : semCabecalho ? comNomeDaAtendente(textoLead) : comNomeDaAtendente(assinarComoIara(text));
  // Avisos internos ao Wesley (relatório diário, alertas do sistema, agendamentos)
  // não são atendimento a cliente: a pausa e a calibragem não os bloqueiam
  const interno = opts.interno === true;
  if (!interno && sistemaPausado()) {
    console.log(`[send] BLOQUEADO (sistema pausado) — mensagem NÃO enviada para ${phone}`);
    return { status: 'bloqueado', corpo };
  }
  if (!interno && interceptadoParaCalibragem(phone, corpo, 'mensagem')) return { status: 'calibragem', corpo };
  // Segunda barreira contra duplicidade: a Iara nunca repete a mesma mensagem
  // para o mesmo contato em poucos minutos — se isso acontece é defeito, não
  // intenção. Não vale para envios do Wesley, que pode repetir o que quiser.
  if (opts.assinar !== false && isEcoDeEnvioProprio(phone, corpo)) {
    console.log(`[send] DUPLICADA descartada — mesma mensagem já enviada há pouco para ${phone}`);
    return { status: 'duplicado', corpo };
  }
  registrarEnvioProprio(phone, corpo);
  // Ritmo humano (4.9): resposta automática a cliente espera um tempo proporcional ao
  // tamanho do texto, como quem está digitando (1,5 s + ~25 ms por letra, até 8 s)
  if (!interno && opts.assinar !== false && process.env.RITMO_HUMANO !== 'false') {
    // Lead: pausa curta (até 3 s), para a resposta chegar em poucos segundos
    await new Promise(r => setTimeout(r, semCabecalho ? Math.min(3000, 800 + corpo.length * 12) : Math.min(8000, 1500 + corpo.length * 25)));
  }
  try {
    const postado = await postarTexto(phone, corpo);
    if (postado !== corpo) text = postado; // a saudação em áudio não pôde sair e foi o texto
    if (semCabecalho && /\bsecret[aá]ria\b/i.test(corpo)) { try { require('./identificacao').marcarIdentificacao(phone); } catch { /* segue */ } }
    return { status: 'enviado', corpo, texto: text };
  } catch (err: any) {
    const detalhe = descreverErro(err);
    if (erroTransitorio(err)) {
      // Waspeed instável: a mensagem não se perde, entra na fila e é reenviada sozinha
      const id = enfileirarEnvio(phone, corpo, opts.rotulo || (interno ? 'aviso de sistema' : 'mensagem'), detalhe, ESPERAS_REENVIO_SEG[0]);
      if (semCabecalho && /\bsecret[aá]ria\b/i.test(corpo)) { try { require('./identificacao').marcarIdentificacao(phone); } catch { /* segue */ } }
      console.warn(`[send] falha temporária para ${phone} (${detalhe}) — na fila de reenvio #${id}`);
      return { status: 'na_fila', corpo, texto: text };
    }
    // Erro definitivo (número inválido, requisição recusada): não adianta repetir
    registrarEnvioFalho(phone, corpo, opts.rotulo || 'mensagem', detalhe);
    console.error('[send] erro ao enviar mensagem:', detalhe);
    throw err;
  }
}

// ─── Fila de reenvio ─────────────────────────────────────────────────────────

// Espera crescente entre tentativas: 1, 2, 5, 10, 30 min, 1 h, 2 h, 4 h, 8 h
const ESPERAS_REENVIO_SEG = [60, 120, 300, 600, 1800, 3600, 7200, 14400, 28800];
// Depois de 24 h tentando, o envio vai para "Envios perdidos" e espera ação manual
const JANELA_REENVIO_SEG = 24 * 3600;

// Devolve o que saiu de fato. Saudação de lead em áudio (30/12): o corpo marcado sai como áudio; se o arquivo sumiu, se
// o Waspeed recusou o áudio ou se ele já falhou na fila (soTexto), sai a saudação escrita, para o lead não ficar sem nada.
async function postarTexto(phone: string, corpo: string, soTexto = false): Promise<string> {
  if (ehSaudacaoEmAudio(corpo)) {
    const arquivo = soTexto ? null : caminhoDoAudio();
    if (arquivo) {
      const { readFileSync } = await import('fs');
      const mp3 = readFileSync(arquivo);
      const esquecer = registrarAudioProprio(phone, segundosDoMp3(mp3.length), configSaudacao().audio?.transcricao);
      try {
        await axios.post(`${API_URL()}/api/enviar-audio/${tokenWaspeed(phone)}`, { phone: idWhatsapp(phone), base64: 'data:audio/mpeg;base64,' + mp3.toString('base64') }, { timeout: 180000, maxBodyLength: Infinity, maxContentLength: Infinity });
        console.log(`[saudacao] áudio enviado para ${phone}`);
        return corpo;
      } catch (err: any) {
        if (err?.response) esquecer();
        if (erroTransitorio(err)) throw err;
        console.error(`[saudacao] áudio recusado para ${phone} (${descreverErro(err)}): vai o texto`);
      }
    }
    corpo = configSaudacao().texto;
    registrarEnvioProprio(phone, corpo);
  }
  await axios.post(`${API_URL()}/api/enviar-texto/${tokenWaspeed(phone)}`, { phone: idWhatsapp(phone), message: corpo }, { timeout: 60000 });
  return corpo;
}

function descreverErro(err: any): string {
  const status = err?.response?.status;
  const dados = err?.response?.data;
  const msg = typeof dados === 'string' ? dados : dados?.error || dados?.message || err?.message || 'erro desconhecido';
  return status ? `HTTP ${status}: ${String(msg).slice(0, 300)}` : String(msg).slice(0, 300);
}

// Sem resposta, tempo esgotado, 5xx, 408 e 429 são instabilidade; demais 4xx são definitivos
function erroTransitorio(err: any): boolean {
  const status = err?.response?.status;
  if (!status) return true;
  if (status >= 500) return true;
  return status === 408 || status === 429;
}

let processandoFila = false;

/** Motivo para a mensagem da fila não sair mais (null = pode sair). */
export async function descarteDaFila(envio: { phone: string; corpo: string; rotulo?: string | null; created_at?: number; inicio_tentativas: number }, agoraSeg = Math.floor(Date.now() / 1000)): Promise<string | null> {
  try {
    const porteiro = require('./porteiro');
    if (porteiro.liberadoPeloRotulo(envio.rotulo)) return null;
    const criado = Number(envio.created_at || envio.inicio_tentativas);
    const quem = porteiro.escritorioEscreveuDepois(envio.phone, criado, envio.corpo);
    if (quem === 'wesley') return 'o Dr. Wesley respondeu o contato depois que a mensagem entrou na fila';
    if (quem === 'iara') return 'a Iara já mandou outra mensagem depois desta';
    const barrar = porteiro.barrarAposWesley(envio.phone, { rotulo: envio.rotulo }, agoraSeg);
    if (barrar) return barrar;
    if (agoraSeg - criado > 3600 && !sistemaPausado() && !modoCalibragem()) {
      const ctx = await import('./contexto');
      const proativo = porteiro.ehProativo(envio.rotulo);
      const c = await ctx.conferirSaida(envio.phone, envio.corpo, { rotulo: (envio.rotulo || 'mensagem') + ', escrita há ' + Math.round((agoraSeg - criado) / 60) + ' min e retida pela queda do WhatsApp', modo: 'decidir', proativo });
      if (c.acao === 'nao_enviar') return 'esperou ' + Math.round((agoraSeg - criado) / 60) + ' min e não combina mais com a conversa: ' + c.motivo;
    }
  } catch (err) { console.error('[fila] conferência antes de reenviar:', (err as Error).message); }
  return null;
}

export async function processarFilaEnvios(): Promise<void> {
  if (processandoFila) return;
  // Pausa e calibragem seguram a fila: nada sai enquanto estiverem ligadas
  if (sistemaPausado() || modoCalibragem()) return;
  processandoFila = true;
  try {
    limparEnviosAntigos();
    const lote = enviosParaTentar(20);
    for (const envio of lote) {
      // Aviso de ausência que ficou preso na fila por mais de 1 hora perdeu o sentido: não é reenviado
      if ((envio.rotulo === 'aviso de ausência' || /fora do hor[áa]rio de atendimento/i.test(String(envio.corpo || ''))) && Math.floor(Date.now() / 1000) - Number(envio.inicio_tentativas || 0) > 3600) {
        atualizarEnvioFila(envio.id, { status: 'enviado', erro: 'descartado: aviso de ausência vencido' });
        console.log(`[fila] #${envio.id} descartado: aviso de fora do horário vencido para ${envio.phone}`);
        continue;
      }
      // Porteiro na fila (17/12, casos Cleofas, Edson e 48 9634-9774): mensagem automática que ficou esperando o
      // WhatsApp voltar não sai se, nesse meio-tempo, o Dr. Wesley (ou a própria Iara, em outra mensagem) já escreveu
      // ao contato; se esperou mais de 1 h, passa de novo pela leitura do caso. Descartada, a conversa deixa de constar
      // como "Iara respondeu" e a rotina de 1 h volta a valer. O que ele mandou ou aprovou sai sempre.
      const descarte = await descarteDaFila(envio);
      if (descarte) {
        atualizarEnvioFila(envio.id, { status: 'enviado', erro: 'descartado: ' + descarte });
        let desfeito = 0;
        try { desfeito = require('./porteiro').desfazerRegistroDaFila(envio.phone, envio.corpo, Number(envio.created_at || envio.inicio_tentativas)); } catch { /* segue */ }
        console.log(`[fila] #${envio.id} descartado para ${envio.phone}: ${descarte}${desfeito ? ' (conversa volta a esperar resposta)' : ''}`);
        continue;
      }
      try {
        // Registra antes de postar: o eco do WhatsApp pode chegar antes da resposta
        // HTTP e, sem o registro, seria gravado como fala do Wesley
        registrarEnvioProprio(envio.phone, envio.corpo);
        // Áudio que falha de novo com o WhatsApp conectado: a partir da 3ª tentativa vai a saudação escrita
        const soTexto = envio.tentativas >= 2 && !/HTTP 501|desconect/i.test(String((envio as any).ultimo_erro || ''));
        const postado = await postarTexto(envio.phone, envio.corpo, soTexto);
        if (postado !== envio.corpo) { try { require('../memory/db').getDb().prepare("UPDATE messages SET body = ? WHERE phone = ? AND role = 'iara' AND body = ?").run(postado, envio.phone, envio.corpo); } catch { /* segue */ } }
        atualizarEnvioFila(envio.id, { status: 'enviado', erro: null });
        console.log(`[fila] #${envio.id} reenviado para ${envio.phone} na tentativa ${envio.tentativas + 1}`);
      } catch (err: any) {
        const detalhe = descreverErro(err);
        const tentativas = envio.tentativas + 1;
        const agora = Math.floor(Date.now() / 1000);
        const esgotou = !erroTransitorio(err) || agora - envio.inicio_tentativas >= JANELA_REENVIO_SEG;
        if (esgotou) {
          atualizarEnvioFila(envio.id, { status: 'falhou', tentativas, erro: detalhe });
          console.error(`[fila] #${envio.id} para ${envio.phone} foi para Envios perdidos: ${detalhe}`);
        } else {
          const espera = ESPERAS_REENVIO_SEG[Math.min(tentativas - 1, ESPERAS_REENVIO_SEG.length - 1)];
          atualizarEnvioFila(envio.id, { status: 'pendente', tentativas, erro: detalhe, proximaTentativa: agora + espera });
          console.warn(`[fila] #${envio.id} falhou de novo (${detalhe}); próxima tentativa em ${Math.round(espera / 60)} min`);
        }
      }
      // Intervalo entre reenvios para não disparar em rajada após uma queda
      await new Promise(r => setTimeout(r, 3000));
    }
  } catch (err) {
    console.error('[fila] erro ao processar fila de envios:', err);
  } finally {
    processandoFila = false;
  }
}

// Reenvio manual pelo painel: tenta na hora, e se falhar de novo volta para a fila.
// forcar = o Dr. Wesley confirmou o aviso de pausa/calibragem (regra de 08/12: avisa, não impede).
// Antes o "reenviar mesmo assim" chegava aqui e era recusado de novo, sem sair nada (revisão de 09/12).
export async function reenviarAgora(envio: { id: number; phone: string; corpo: string }, forcar = false): Promise<boolean> {
  if (!forcar && (sistemaPausado() || modoCalibragem())) return false;
  try {
    registrarEnvioProprio(envio.phone, envio.corpo);
    await postarTexto(envio.phone, envio.corpo);
    atualizarEnvioFila(envio.id, { status: 'enviado', erro: null });
    return true;
  } catch (err: any) {
    atualizarEnvioFila(envio.id, { status: 'falhou', erro: descreverErro(err) });
    return false;
  }
}

// (sendAudio por URL em /api/enviar-audio foi retirado em 10/12: não era usado em lugar nenhum e mandava
// "url", que o Waspeed não aceita. Áudio sai por sendMidiaBase64 ou por sendFile.)

// Mídia em base64 (data URI), como a API do Waspeed pede: /api/enviar-video e /api/enviar-audio.
// (O envio por URL em /api/enviar-arquivo não existe no Waspeed: respondia 404. Revisão de 10/12.)
export async function sendMidiaBase64(phone: string, tipo: 'audio' | 'video', dataUri: string, legenda?: string): Promise<'enviado' | 'bloqueado' | 'calibragem'> {
  if (sistemaPausado()) { console.log(`[send] BLOQUEADO (sistema pausado) — ${tipo} NÃO enviado para ${phone}`); return 'bloqueado'; }
  if (interceptadoParaCalibragem(phone, `[${tipo}]${legenda ? ' — ' + legenda : ''}`, tipo === 'audio' ? 'áudio' : 'vídeo')) return 'calibragem';
  const corpo: any = { phone: idWhatsapp(phone), base64: dataUri };
  const esquecer = tipo === 'audio' ? registrarAudioProprio(phone, /^data:audio\/mpeg/.test(dataUri) ? segundosDoMp3(dataUri.length * 0.75) : 0) : null;
  if (tipo === 'video' && legenda) corpo.message = legenda;
  try {
    await axios.post(`${API_URL()}/api/enviar-${tipo}/${tokenWaspeed(phone)}`, corpo, { timeout: 180000, maxBodyLength: Infinity, maxContentLength: Infinity });
  } catch (err: any) { if (err?.response) esquecer?.(); throw err; }
  return 'enviado';
}

// ── Envio de arquivo por link (botão "Enviar documento" do painel) ──
// Revisão de 10/12: ia para /api/enviar-arquivo, que não existe no Waspeed (404), e por URL.
// Agora a Iara baixa o arquivo e manda em base64 pelo endpoint do tipo certo:
// imagem → /api/enviar-imagem, vídeo → /api/enviar-video (convertido para MP4 com som AAC),
// áudio → /api/enviar-audio (convertido para MP3), o resto → /api/enviar-documento.
export const LIMITE_ARQUIVO_MB = 190;
/** Link de compartilhamento do Google Drive / Dropbox → link de download direto. */
export function linkDeDownload(url: string): string {
  const u = String(url || '').trim();
  const drive = u.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[^#]*&)?id=)([\w-]{10,})/);
  if (drive) return `https://drive.usercontent.google.com/download?id=${drive[1]}&export=download&confirm=t`;
  if (/dropbox\.com\//.test(u)) return u.replace(/([?&])dl=0/, '$1dl=1') + (/[?&]dl=1/.test(u) || /[?&]dl=0/.test(u) ? '' : (u.includes('?') ? '&dl=1' : '?dl=1'));
  return u;
}
const MIME_EXT: Record<string, string> = { pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp4: 'video/mp4', mov: 'video/quicktime', '3gp': 'video/3gpp', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo', m4v: 'video/mp4', wmv: 'video/x-ms-wmv', mp3: 'audio/mpeg', ogg: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', wav: 'audio/wav', aac: 'audio/aac', amr: 'audio/amr', flac: 'audio/flac' };
function nomeDoArquivo(url: string, disposicao?: string): string {
  const d = String(disposicao || '');
  const m = d.match(/filename\*=UTF-8''([^;]+)/i) || d.match(/filename="?([^";]+)"?/i);
  if (m) { try { return decodeURIComponent(m[1]).trim(); } catch { return m[1].trim(); } }
  try { const p = new URL(url).pathname.split('/').filter(Boolean).pop() || ''; if (/\.\w{2,5}$/.test(p)) return decodeURIComponent(p); } catch { /* nada */ }
  return 'documento';
}
export interface ResultadoArquivo { status: 'enviado' | 'bloqueado' | 'calibragem'; tipo?: 'imagem' | 'video' | 'audio' | 'documento'; nome?: string; aviso?: string }
export async function sendFile(phone: string, fileUrl: string, caption?: string): Promise<ResultadoArquivo> {
  if (sistemaPausado()) {
    console.log(`[send] BLOQUEADO (sistema pausado) — arquivo NÃO enviado para ${phone}`);
    return { status: 'bloqueado' };
  }
  if (interceptadoParaCalibragem(phone, `[arquivo] ${fileUrl}${caption ? ' — ' + caption : ''}`, 'arquivo')) return { status: 'calibragem' };
  const fs = await import('fs'); const os = await import('os'); const path = await import('path');
  // 1. Baixa o arquivo
  let resp;
  try {
    resp = await axios.get(linkDeDownload(fileUrl), { responseType: 'arraybuffer', timeout: 180000, maxRedirects: 10, maxContentLength: LIMITE_ARQUIVO_MB * 1024 * 1024 });
  } catch (err: any) {
    if (/maxContentLength/i.test(String(err?.message))) throw new Error(`O arquivo passa de ${LIMITE_ARQUIVO_MB} MB.`);
    throw new Error(`Não consegui baixar o arquivo do link (${descreverErro(err)}). Confira se o link está compartilhado como "qualquer pessoa com o link".`);
  }
  const buf = Buffer.from(resp.data);
  let mime = String(resp.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const nome = nomeDoArquivo(fileUrl, resp.headers['content-disposition']).slice(0, 120);
  const ext = (nome.split('.').pop() || '').toLowerCase();
  if (!mime || mime === 'application/octet-stream' || mime === 'binary/octet-stream') mime = MIME_EXT[ext] || 'application/octet-stream';
  if (mime === 'text/html') throw new Error('O link abre uma página, não o arquivo. No Google Drive, compartilhe como "qualquer pessoa com o link" (arquivos muito grandes o Drive não deixa baixar direto).');
  if (!buf.length) throw new Error('O arquivo do link veio vazio.');
  const tipo: ResultadoArquivo['tipo'] = /^image\//.test(mime) ? 'imagem' : /^video\//.test(mime) ? 'video' : /^audio\//.test(mime) ? 'audio' : 'documento';
  const opcoes = { timeout: 180000, maxBodyLength: Infinity, maxContentLength: Infinity };
  const url = (rota: string) => `${API_URL()}/api/${rota}/${tokenWaspeed(phone)}`;
  let aviso: string | undefined;
  try {
    if (tipo === 'video' || tipo === 'audio') {
      // 2. Áudio e vídeo: converte para o formato que o WhatsApp toca com som (mesma conversão do aviso de golpe)
      const { converterParaWhatsapp } = await import('../aviso/golpe');
      const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'envio-'));
      const entrada = path.join(pasta, 'entrada.' + (ext.replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin'));
      const saida = path.join(pasta, tipo === 'video' ? 'saida.mp4' : 'saida.mp3');
      fs.writeFileSync(entrada, buf);
      try {
        const c = await converterParaWhatsapp(entrada, saida, tipo);
        let dados = buf, mimeFinal = mime;
        if (c.ok) { dados = fs.readFileSync(saida); mimeFinal = tipo === 'video' ? 'video/mp4' : 'audio/mpeg'; }
        else console.error('[send] conversão do arquivo falhou, vai o original:', c.erro);
        if (tipo === 'video' && c.semSom) aviso = 'O vídeo do link não tem som.';
        const base64 = `data:${mimeFinal};base64,` + dados.toString('base64');
        if (tipo === 'video') await axios.post(url('enviar-video'), { phone: idWhatsapp(phone), base64, ...(caption ? { message: caption } : {}) }, opcoes);
        else await axios.post(url('enviar-audio'), { phone: idWhatsapp(phone), base64 }, opcoes);
      } finally { try { fs.rmSync(pasta, { recursive: true, force: true }); } catch { /* nada */ } }
    } else if (tipo === 'imagem') {
      await axios.post(url('enviar-imagem'), { phone: idWhatsapp(phone), base64: `data:${mime};base64,` + buf.toString('base64'), ...(caption ? { message: caption } : {}) }, opcoes);
    } else {
      await axios.post(url('enviar-documento'), { phone: idWhatsapp(phone), base64: `data:${mime};base64,` + buf.toString('base64'), name: nome }, opcoes);
    }
    // O endpoint de áudio e o de documento não levam legenda: ela vai logo depois, como texto
    if (caption && (tipo === 'audio' || tipo === 'documento')) {
      registrarEnvioProprio(phone, caption);
      await postarTexto(phone, caption);
    }
  } catch (err: any) {
    console.error('[send] erro ao enviar arquivo:', err?.response?.data || err.message);
    throw new Error(`O WhatsApp recusou o arquivo (${descreverErro(err)}).`);
  }
  return { status: 'enviado', tipo, nome, aviso };
}

export async function createNote(phone: string, note: string): Promise<void> {
  if (sistemaPausado()) {
    console.log(`[send] BLOQUEADO (sistema pausado) — nota NÃO criada para ${phone}`);
    return;
  }
  try {
    // A API do Waspeed espera "userID" e "text" (com "phone"/"note" a nota era recusada: nenhuma era gravada)
    await axios.post(`${API_URL()}/api/criar-nota/${tokenWaspeed(phone)}`, {
      userID: String(phone).includes('@g.us') ? String(phone).trim() : idWhatsapp(String(phone).replace(/\D/g, '')),
      text: String(note || ''),
    }, { timeout: 20000 });
  } catch (err: any) {
    console.error('[send] erro ao criar nota:', err?.response?.data || err.message);
  }
}

// ─── Anotação no Trello só com envio confirmado ──────────────────────────────

// Deixa a anotação pendente até o eco da mensagem chegar pelo webhook (prova de
// que ela saiu pelo WhatsApp). O Waspeed não informa "entregue" nem "lido", então
// o eco é a confirmação mais forte disponível. Mensagem bloqueada, em calibragem
// ou duplicada nunca gera anotação.
export function anotarNoTrelloAoConfirmar(phone: string, resultado: ResultadoEnvio, cardId: string, nota: string, rotulo: string): void {
  if (resultado.status !== 'enviado' && resultado.status !== 'na_fila') {
    console.log(`[trello] não anotado (${resultado.status}) — card ${cardId}, ${phone}`);
    return;
  }
  registrarConfirmacaoPendente(chaveEco(phone, resultado.corpo), phone, cardId, nota, rotulo);
}

// Chamado pelo webhook a cada mensagem "fromMe": se for o eco de um envio com
// anotação pendente, grava no Trello com a hora da confirmação
export async function confirmarEnvioPorEco(phone: string, texto: string): Promise<void> {
  const pendentes = confirmacoesPendentesPorChave(chaveEco(phone, texto));
  if (!pendentes.length) return;
  const hora = new Date().toLocaleString('pt-BR', { timeZone: process.env.TZ_APP || 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  for (const p of pendentes) {
    try {
      await adicionarNotaCard(p.card_id, `${p.nota} — envio confirmado pelo WhatsApp em ${hora}`, { lancarErro: true });
      marcarConfirmacao(p.id, 'confirmado');
      console.log(`[trello] anotado após confirmação do envio — card ${p.card_id}, ${phone}`);
    } catch (err) {
      marcarConfirmacao(p.id, 'erro_trello');
      console.error(`[trello] envio confirmado, mas falhou ao anotar no card ${p.card_id}:`, err);
    }
  }
}

export function expirarConfirmacoesSemEco(): void {
  const n = expirarConfirmacoes();
  if (n) console.warn(`[trello] ${n} aviso(s) sem confirmação de envio em 24 h — nada foi anotado no Trello`);
}
