// ============================================================
// Canais: WhatsApp, Instagram (Direct) e Discord.
//
// Envio pelo canal, tokens no Vault, conferência de assinaturas e dos
// tokens ao conectar. O atendimento em si fica em canal-atender.ts.
// ============================================================

import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

export type TipoCanal = 'whatsapp' | 'instagram' | 'discord';

export interface Canal {
  id: string;
  owner_id: string;
  assistant_id: string;
  tipo: TipoCanal;
  status: string;
  nome: string | null;
  externo_id: string;
  config: Record<string, string>;
  erro?: string | null;
}

const GRAPH = 'https://graph.facebook.com/v21.0';
const GRAPH_IG = 'https://graph.instagram.com/v21.0';
export const DISCORD = 'https://discord.com/api/v10';

export const NOMES: Record<TipoCanal, string> = { whatsapp: 'WhatsApp', instagram: 'Instagram', discord: 'Discord' };

/**
 * O que fica no Vault para cada canal: o token de acesso e, quando a
 * empresa usa o próprio app da Meta, o segredo desse app (para conferir
 * que o aviso veio mesmo da Meta).
 */
export interface Segredo {
  token: string;
  app_secret?: string;
  /** a chave anterior, guardada ao trocar: a Meta não deixa claro qual das duas chaves do app do Instagram assina os avisos */
  app_secret_antigo?: string;
  /** WhatsApp: PIN da verificação em duas etapas com que o Helpy registrou o número na API */
  pin?: string;
  /** Discord (bot do Helpy): webhook do canal dos tickets, para a equipe aparecer com o próprio nome */
  webhook?: { id: string; token: string; canal: string };
}

export async function segredoDo(db: SupabaseClient, canalId: string): Promise<Segredo> {
  const { data, error } = await db.rpc('helpy_canal_segredo', { p_canal: canalId });
  if (error || !data) throw new Error('Token do canal não encontrado.');
  const bruto = String(data);
  try {
    const s = JSON.parse(bruto);
    if (s && typeof s.token === 'string') return s;
  } catch {
    /* formato antigo: só o token */
  }
  return { token: bruto };
}

export async function guardarSegredo(db: SupabaseClient, canalId: string, s: Segredo) {
  const { error } = await db.rpc('helpy_canal_guardar_segredo', { p_canal: canalId, p_valor: JSON.stringify(s) });
  if (error) throw error;
}

/** Token do canal (fica no Vault; só o servidor lê). */
export async function tokenDo(db: SupabaseClient, canalId: string): Promise<string> {
  return (await segredoDo(db, canalId)).token;
}

/** Quebra textos longos no limite de cada serviço, de preferência no fim de um parágrafo. */
export function pedacos(texto: string, max: number): string[] {
  const out: string[] = [];
  let resto = texto.trim();
  while (resto.length > max) {
    let corte = resto.lastIndexOf('\n', max);
    if (corte < max * 0.5) corte = resto.lastIndexOf(' ', max);
    if (corte < max * 0.5) corte = max;
    out.push(resto.slice(0, corte).trim());
    resto = resto.slice(corte).trim();
  }
  if (resto) out.push(resto);
  return out;
}

/** Erro de um serviço de fora, com a explicação que dá para mostrar no painel. */
export class ErroDoCanal extends Error {
  status: number;
  corpo: string;
  /** o problema é do canal inteiro (token, permissão, conta bloqueada), não de um cliente só */
  doCanal: boolean;
  constructor(servico: string, status: number, corpo: string) {
    super(explicar(servico, status, corpo));
    this.status = status;
    this.corpo = corpo;
    this.doCanal = travaOCanal(status, corpo, this.message);
  }
}

/**
 * Erros que valem para todos os clientes do canal: o dono precisa agir. Os de um cliente só
 * (janela de 24 h, pessoa que bloqueou mensagens, pausa pedida pela Meta) não mudam o canal.
 */
function travaOCanal(status: number, corpo: string, texto: string): boolean {
  if (texto === ESPERA_META || texto === LIMITE_META) return true;
  if (texto.startsWith('Passaram mais de 24 horas')) return false; // a Meta manda esse com o código 10 às vezes
  let meta: { code?: number; error_subcode?: number } = {};
  let discord = 0;
  try {
    const j = JSON.parse(corpo);
    meta = j?.error ?? {};
    discord = Number(j?.code) || 0;
  } catch { /* corpo não é JSON */ }
  const code = meta.code ?? 0;
  if (status === 401 || code === 190 || code === 10 || (code >= 200 && code < 300)) return true;
  if (code === 100 && meta.error_subcode === 33) return true;
  if ([368, 131031, 131042, 130497, 131030, 133010, 133005].includes(code)) return true;
  return discord === 50013 || discord === 50001;
}

/** Aviso no canal quando chegam mensagens com uma assinatura que não confere com a chave salva. */
export const ASSINATURA_NAO_CONFERE =
  'As mensagens estão chegando, mas a assinatura da Meta não confere com a chave secreta salva, então o Helpy não responde. Em Configurar → Trocar token, cole o token de novo e a outra chave secreta do app da Meta (Instagram: a "Chave secreta do app" que fica em Configurações do app → Básico; WhatsApp: a mesma de Configurações do app → Básico). O Helpy passa a aceitar as duas.';

/** Texto da Meta quando a conta nova do WhatsApp Business ainda está em análise: o canal fica "aguardando", não "com erro". */
export const ESPERA_META = 'A Meta ainda está analisando a sua conta do WhatsApp Business. Costuma levar de algumas horas a 2 dias. Quando ela aprovar, o número começa a responder sozinho (o Helpy confere a cada 30 minutos).';

/** A Meta só aceita 10 tentativas de ativar o mesmo número a cada 3 dias. */
export const LIMITE_META = 'A Meta segurou a ativação deste número por excesso de tentativas (ela aceita 10 a cada 3 dias). Não precisa fazer nada: o Helpy tenta de novo sozinho, com intervalo, até ativar.';

/** Status do canal para um texto de erro: análise e limite da Meta são espera, não erro. */
export const statusDoErro = (texto: string | null | undefined) => (texto === ESPERA_META || texto === LIMITE_META ? 'pendente' : 'erro');

/** Tira HTML, "(#123)" e espaços sobrando do texto que vem da Meta. */
function limpar(t: string) {
  return t.replace(/<[^>]*>/g, ' ').replace(/\(#\d+\)\s*/g, '').replace(/\s+/g, ' ').trim().replace(/[.:\s]+$/, '');
}

function explicar(servico: string, status: number, corpo: string) {
  const zap = /whatsapp/i.test(servico);
  // a Meta devolve {"error":{"message","code","error_subcode","error_user_msg"}}: todo erro dela tem
  // "OAuthException" no tipo, então só o código 190 (ou HTTP 401) quer dizer token vencido
  let meta: { message?: string; code?: number; error_subcode?: number; error_user_title?: string; error_user_msg?: string; error_data?: { details?: string } } = {};
  try { meta = JSON.parse(corpo)?.error ?? {}; } catch { /* corpo não é JSON */ }
  // Discord: {"code": 50007, "message": "..."}
  let discord = 0;
  try { discord = Number(JSON.parse(corpo)?.code) || 0; } catch { /* corpo não é JSON */ }
  const code = meta.code ?? 0;
  // o corpo vem com os acentos escapados (\u00e3): o texto para comparar sai dos campos já lidos
  const tudo = [corpo, meta.message, meta.error_user_title, meta.error_user_msg, meta.error_data?.details].filter(Boolean).join(' ');

  // janela de 24 h: fora dela só dá para mandar modelo aprovado
  if (code === 131047 || meta.error_subcode === 2534022 || /re-engagement|allowed window/i.test(tudo)) {
    return zap
      ? 'Passaram mais de 24 horas desde a última mensagem do cliente. O WhatsApp só deixa responder de novo quando ele escrever.'
      : 'Passaram mais de 24 horas desde a última mensagem do cliente. O Instagram só deixa responder de novo quando ele escrever.';
  }
  if (status === 401 || code === 190) {
    return 'O token deste canal venceu ou foi cancelado. Gere um novo na Meta e cole em Configurar → Trocar token.';
  }
  if (/n[ãa]o verificad|not verified|unverified|em an[áa]lise|under review|pending review/i.test(tudo)) return ESPERA_META;
  // registrar/desregistrar o mesmo número: 10 vezes a cada 72 horas
  if (code === 133016 || /muitas tentativas para este n[úu]mero|register.{0,12}deregister|too many attempts for this phone/i.test(tudo)) return LIMITE_META;
  if (code === 133010) return 'O número ainda não foi ativado no WhatsApp. Clique em "Testar conexão" para ativar.';
  if (code === 133005 || /two.step|duas etapas/i.test(tudo)) {
    return 'Este número tem verificação em duas etapas ligada. No WhatsApp Manager, abra o número → Verificação em duas etapas, desligue e clique em "Testar conexão".';
  }
  if (code === 200 || code === 10 || (code >= 200 && code < 300)) {
    return zap
      ? 'O token não tem acesso a este número. No Business da Meta, em Usuários do sistema → Helpy → Atribuir ativos, dê Controle total na conta do WhatsApp e gere o token de novo.'
      : 'O token não tem permissão para mandar mensagens. Gere o token de novo marcando todas as permissões do Instagram.';
  }
  if (code === 100 && (meta.error_subcode === 33 || /does not exist|n[ãa]o existe/i.test(tudo))) {
    return zap
      ? 'A Meta não achou esse número. Confira o "ID do número de telefone" (é diferente do ID da conta).'
      : 'A Meta não achou essa conta do Instagram. Conecte de novo pelo tutorial.';
  }
  if ([4, 17, 32, 613, 80002, 80006, 80007, 130429, 131056].includes(code) || (status === 429 && !discord)) {
    return 'Muitas mensagens em pouco tempo. A Meta pediu uma pausa; tente de novo em alguns minutos.';
  }
  if (code === 131026) return 'A mensagem não chegou: esse número não usa WhatsApp ou o app dele está desatualizado.';
  if (code === 131031) return 'A Meta bloqueou a conta do WhatsApp Business. Abra o WhatsApp Manager para ver o motivo.';
  if (code === 368) return 'A Meta bloqueou este número por um tempo por causa das regras dela. Abra o WhatsApp Manager para ver o motivo.';
  if (code === 131042) return 'A Meta recusou por um problema de pagamento na conta do WhatsApp Business.';
  if (code === 551 || code === 230) return 'Essa pessoa não está disponível no Instagram agora (desativou a conta ou bloqueou mensagens).';

  if (discord === 50007) return 'O Discord não deixou o bot mandar mensagem direta para essa pessoa (ela bloqueou mensagens de bots ou saiu do servidor).';
  if (discord === 50013 || discord === 50001) return 'O bot não tem permissão para isso no servidor. Confira o cargo do bot nas configurações do servidor.';
  if (discord === 10003 || discord === 10004) return 'Esse canal ou servidor não existe mais no Discord.';
  if (status === 429) return 'O Discord pediu uma pausa por excesso de mensagens. Tente de novo em alguns minutos.';

  if (status >= 500) return `${servico} está instável agora. Tente de novo em alguns minutos.`;
  const motivo = limpar(meta.error_user_msg || meta.error_data?.details || meta.message || '');
  if (motivo) return `${servico} não aceitou: ${motivo}.`.slice(0, 300);
  return `${servico} não respondeu como esperado. Tente de novo em alguns minutos.`;
}

export async function pedir(url: string, init: RequestInit, servico: string) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
  if (!res.ok) {
    const corpo = await res.text().catch(() => '');
    throw new ErroDoCanal(servico, res.status, corpo);
  }
  return res.status === 204 ? null : res.json().catch(() => null);
}

/** Quem da equipe respondeu pelo painel (o nome aparece para o cliente). */
export interface Autor {
  nome: string;
  foto?: string | null;
}

/**
 * Envia um texto para o contato pelo canal (respostas do assistente e da equipe).
 * Com `autor`, é a equipe respondendo pelo painel: o nome de quem atende vai junto.
 */
/**
 * "Digitando…" para o cliente enquanto o assistente pensa (WhatsApp: marca como lida e mostra digitando;
 * Instagram: digitando). Nunca atrapalha a resposta: qualquer erro é ignorado.
 */
export async function mostrarDigitando(db: SupabaseClient, canal: Canal, contato: string, mensagemId?: string | null) {
  try {
    if (canal.tipo === 'whatsapp' && mensagemId) {
      const token = await tokenDo(db, canal.id);
      await fetch(`${GRAPH}/${canal.externo_id}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: mensagemId, typing_indicator: { type: 'text' } }),
        signal: AbortSignal.timeout(5000),
      });
    } else if (canal.tipo === 'instagram') {
      const token = await tokenDo(db, canal.id);
      await fetch(`${GRAPH_IG}/me/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipient: { id: contato }, sender_action: 'typing_on' }),
        signal: AbortSignal.timeout(5000),
      });
    }
  } catch {
    /* só um sinal visual */
  }
}

export async function enviarPeloCanal(db: SupabaseClient, canal: Canal, contato: string, texto: string, autor?: Autor | null) {
  // Discord, ticket: a conversa fica no tópico privado do servidor
  if (canal.tipo === 'discord' && contato.startsWith('ticket:')) {
    await postarNoTopico(db, canal, contato.slice(7), texto, autor);
    return;
  }
  const token = ehBotDoHelpy(canal) ? tokenDoBotHelpy() : await tokenDo(db, canal.id);
  if (canal.tipo === 'whatsapp') {
    const corpo = autor ? `*${autor.nome}* (equipe)\n${texto}` : texto;
    for (const parte of pedacos(corpo, 4000)) {
      await pedir(`${GRAPH}/${canal.externo_id}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: contato, type: 'text', text: { preview_url: false, body: parte } }),
      }, 'O WhatsApp');
    }
  } else if (canal.tipo === 'instagram') {
    const corpo = autor ? `${autor.nome} (equipe):\n${texto}` : texto;
    // o Instagram aceita até 1000 bytes por mensagem (acento e emoji ocupam mais de um)
    const bytes = (t: string) => new TextEncoder().encode(t).length;
    const partes = pedacos(corpo, 1000).flatMap((p) => (bytes(p) <= 1000 ? [p] : pedacos(p, Math.floor((1000 * p.length) / bytes(p)) - 20)));
    for (const parte of partes) {
      const r = await pedir(`${GRAPH_IG}/me/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipient: { id: contato }, message: { text: parte } }),
      }, 'O Instagram') as { message_id?: string } | null;
      // a Meta devolve um "eco" de tudo que a conta manda; este é nosso (não é alguém respondendo pelo app)
      if (r?.message_id) await jaVista(db, `ig:eu:${r.message_id}`);
    }
  } else {
    // Discord: mensagem direta do bot para a pessoa
    const dm = await pedir(`${DISCORD}/users/@me/channels`, {
      method: 'POST',
      headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient_id: contato }),
    }, 'O Discord') as { id: string };
    const corpo = autor ? `**${autor.nome}** (equipe)\n${texto}` : texto;
    for (const parte of pedacos(corpo, 1900)) {
      await pedir(`${DISCORD}/channels/${dm.id}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: parte, allowed_mentions: { parse: [] } }),
      }, 'O Discord');
    }
  }
}

/** Chamada à API do Discord com o bot do Helpy. */
export function botHelpy(caminho: string, init: { method?: string; body?: unknown; motivo?: string } = {}) {
  const headers: Record<string, string> = { Authorization: `Bot ${tokenDoBotHelpy()}` };
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  if (init.motivo) headers['X-Audit-Log-Reason'] = encodeURIComponent(init.motivo);
  return pedir(`${DISCORD}${caminho}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  }, 'O Discord');
}

/**
 * Escreve no tópico de um ticket. A equipe sai pelo webhook do canal, com o
 * nome (e a foto) de quem atende; sem o webhook, o bot escreve com o nome em
 * negrito. O assistente fala pelo próprio bot, que tem o nome dele no servidor.
 */
export async function postarNoTopico(db: SupabaseClient, canal: Canal, topico: string, texto: string, autor?: Autor | null) {
  if (autor) {
    const s = await segredoDo(db, canal.id).catch(() => null);
    if (s?.webhook) {
      try {
        for (const parte of pedacos(texto, 1900)) {
          await pedir(`${DISCORD}/webhooks/${s.webhook.id}/${s.webhook.token}?thread_id=${topico}&wait=true`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              content: parte,
              username: `${nomeDeWebhook(autor.nome)} · equipe`,
              ...(autor.foto ? { avatar_url: autor.foto } : {}),
              allowed_mentions: { parse: [] },
            }),
          }, 'O Discord');
        }
        return;
      } catch (e) {
        if (!(e instanceof ErroDoCanal)) throw e;
        // webhook apagado no servidor: esquece; em qualquer recusa, o bot manda no lugar
        if (e.status === 404 || e.status === 401) {
          const { webhook: _w, ...resto } = s;
          await guardarSegredo(db, canal.id, resto).catch(() => {});
        }
        console.warn('[discord] webhook da equipe', e.status, e.corpo.slice(0, 200));
      }
    }
  }
  const corpo = autor ? `**${autor.nome}** · equipe\n${texto}` : texto;
  for (const parte of pedacos(corpo, 1900)) {
    await botHelpy(`/channels/${topico}/messages`, { method: 'POST', body: { content: parte, allowed_mentions: { parse: [] } } });
  }
}

/**
 * Ticket do Discord: os avisos importantes (pagamento, equipe entrou, atendimento
 * encerrado) também chegam no privado do cliente, com o link do atendimento. É uma
 * mensagem direta do bot (sem custo). Quem fechou o privado para o servidor não recebe.
 */
export async function noPrivadoDoDiscord(db: SupabaseClient, canal: Canal, topico: string, texto: string) {
  if (!ehBotDoHelpy(canal)) return;
  const { data: t } = await db.from('discord_tickets').select('cliente_id').eq('thread_id', topico).maybeSingle();
  if (!t?.cliente_id) return;
  try {
    const dm = await botHelpy('/users/@me/channels', { method: 'POST', body: { recipient_id: t.cliente_id } }) as { id: string };
    const corpo = `**${canal.nome ?? 'Atendimento'}**\n${texto}\n\nSeu atendimento: https://discord.com/channels/${canal.externo_id}/${topico}`;
    for (const parte of pedacos(corpo, 1900)) {
      await botHelpy(`/channels/${dm.id}/messages`, { method: 'POST', body: { content: parte, allowed_mentions: { parse: [] } } });
    }
  } catch (e) {
    // privado fechado (50007) ou pessoa saiu do servidor: o aviso já ficou no ticket
    console.warn('[discord] privado', e instanceof ErroDoCanal ? e.status : (e as Error)?.message);
  }
}

/** Nome que o Discord aceita num webhook (sem "discord" e "clyde"). */
function nomeDeWebhook(nome: string) {
  const limpo = nome.replace(/discord|clyde/gi, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return limpo || 'Equipe';
}

/** Mensagem já vista (o WhatsApp e o Instagram reenviam quando demoramos a responder). */
export async function jaVista(db: SupabaseClient, id: string): Promise<boolean> {
  const { error } = await db.from('canal_eventos').insert({ id: id.slice(0, 200) });
  // de vez em quando apaga os antigos (a Meta não reenvia depois de alguns dias)
  if (Math.random() < 0.02) {
    await db.from('canal_eventos').delete().lt('criado_em', new Date(Date.now() - 3 * 86400e3).toISOString());
  }
  return !!error; // chave repetida = já processada
}

// ------------------------------------------------------------
// Conferências de assinatura (quem chama o webhook é mesmo a Meta / o Discord?)
// ------------------------------------------------------------
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const deHex = (s: string) => new Uint8Array((s.match(/.{1,2}/g) ?? []).map((x) => parseInt(x, 16)));

function iguais(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Cabeçalho X-Hub-Signature-256 da Meta: HMAC-SHA256 do corpo com o segredo do app. */
export async function assinaturaMetaOk(corpo: string, cabecalho: string | null, segredos: string[]): Promise<boolean> {
  if (!cabecalho?.startsWith('sha256=')) return false;
  const recebida = cabecalho.slice(7);
  for (const s of segredos.filter(Boolean)) {
    const chave = await crypto.subtle.importKey('raw', new TextEncoder().encode(s), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const calc = hex(await crypto.subtle.sign('HMAC', chave, new TextEncoder().encode(corpo)));
    if (iguais(calc, recebida)) return true;
  }
  return false;
}

/** Discord: assinatura Ed25519 de (timestamp + corpo) com a chave pública do app. */
export async function assinaturaDiscordOk(corpo: string, assinatura: string | null, momento: string | null, chavePublica: string): Promise<boolean> {
  if (!assinatura || !momento || !chavePublica) return false;
  try {
    const chave = await crypto.subtle.importKey('raw', deHex(chavePublica), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', chave, deHex(assinatura), new TextEncoder().encode(momento + corpo));
  } catch {
    return false;
  }
}

// ------------------------------------------------------------
// Conferência do token ao conectar (e o que mostrar no painel)
// ------------------------------------------------------------
export async function conferirWhatsApp(phoneNumberId: string, token: string) {
  const r = await pedir(`${GRAPH}/${encodeURIComponent(phoneNumberId)}?fields=display_phone_number,verified_name`, {
    headers: { Authorization: `Bearer ${token}` },
  }, 'O WhatsApp') as { display_phone_number?: string; verified_name?: string };
  return { externo_id: phoneNumberId, nome: [r.verified_name, r.display_phone_number].filter(Boolean).join(' · ') || phoneNumberId };
}

/**
 * Situação da análise da conta do WhatsApp Business na Meta. É só leitura:
 * pode ser consultada à vontade, ao contrário da ativação do número.
 */
export async function revisaoDaContaWhatsApp(wabaId: string | undefined | null, token: string): Promise<'APPROVED' | 'PENDING' | 'REJECTED' | null> {
  if (!wabaId) return null;
  try {
    const r = await pedir(`${GRAPH}/${encodeURIComponent(wabaId)}?fields=account_review_status`, {
      headers: { Authorization: `Bearer ${token}` },
    }, 'O WhatsApp') as { account_review_status?: string };
    const st = String(r?.account_review_status ?? '').toUpperCase();
    return st === 'APPROVED' || st === 'PENDING' || st === 'REJECTED' ? st : null;
  } catch {
    return null;
  }
}

export const RECUSADA_META = 'A Meta não aprovou a conta do WhatsApp Business. Abra o WhatsApp Manager para ver o motivo e pedir uma nova análise; depois clique em "Testar conexão".';

/** Intervalo entre tentativas de ativar o número quando a Meta segura: 8 h dá 9 em 3 dias (o limite dela é 10). */
const ESPERA_ENTRE_ATIVACOES = 8 * 3600e3;

export interface Ativacao {
  status: 'ativo' | 'pendente' | 'erro';
  erro: string | null;
  /** o que a Meta respondeu nesta conferência (vai para config.meta_lido) */
  lido?: Record<string, unknown>;
  /** quando o Helpy pode tentar ativar de novo (vai para config.registro_apos) */
  registro_apos: string | null;
}

/**
 * Número novo precisa ser "registrado" uma vez na Meta; sem isso ele recebe mensagens
 * mas não consegue responder. Como a Meta limita as tentativas (10 a cada 72 h por número),
 * primeiro lê o que não tem limite (se já está ativo e a análise da conta) e só então tenta,
 * nunca antes de `registroApos`.
 */
export async function ativarWhatsApp(o: { numero: string; waba?: string | null; token: string; pin: string; registroApos?: string | null }): Promise<Ativacao> {
  const id = encodeURIComponent(o.numero);
  const cab = { Authorization: `Bearer ${o.token}` };
  // o que a Meta disse nesta conferência (fica gravado no canal, para saber em que pé está)
  const lido: Record<string, unknown> = { em: new Date().toISOString() };
  try {
    const st = await pedir(`${GRAPH}/${id}?fields=platform_type,status,code_verification_status,name_status`, { headers: cab }, 'O WhatsApp') as Record<string, unknown>;
    Object.assign(lido, { plataforma: st?.platform_type ?? null, numero: st?.status ?? null, verificacao: st?.code_verification_status ?? null, nome: st?.name_status ?? null });
    if (st?.platform_type === 'CLOUD_API') return { status: 'ativo', erro: null, registro_apos: null, lido };
  } catch (e) {
    lido.erro_numero = (e as Error).message.slice(0, 200);
  }

  const revisao = await revisaoDaContaWhatsApp(o.waba, o.token);
  lido.revisao = revisao;
  // em análise: a Meta às vezes já deixa ativar o número antes de mudar o status da conta, então tenta,
  // mas só uma vez por dia (o limite dela é de 10 tentativas em 3 dias)
  const emAnalise = revisao === 'PENDING';
  if (revisao === 'REJECTED') return { status: 'erro', erro: RECUSADA_META, registro_apos: null, lido };

  const libera = o.registroApos ? Date.parse(o.registroApos) : 0;
  if (libera > Date.now()) return { status: 'pendente', erro: emAnalise ? ESPERA_META : LIMITE_META, registro_apos: o.registroApos!, lido };

  try {
    await pedir(`${GRAPH}/${id}/register`, {
      method: 'POST',
      headers: { ...cab, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', pin: o.pin }),
    }, 'O WhatsApp');
    return { status: 'ativo', erro: null, registro_apos: null, lido };
  } catch (e) {
    const erro = (e as Error).message.slice(0, 500);
    lido.registro = erro.slice(0, 200);
    if (erro === ESPERA_META || erro === LIMITE_META || emAnalise) {
      const espera = emAnalise ? 24 * 3600e3 : ESPERA_ENTRE_ATIVACOES;
      return { status: 'pendente', erro: emAnalise ? ESPERA_META : erro, registro_apos: new Date(Date.now() + espera).toISOString(), lido };
    }
    return { status: 'erro', erro, registro_apos: null, lido };
  }
}

/** Ativa o número (se faltar) e grava no canal a situação e quando dá para tentar de novo. */
export async function ativarEGravar(db: SupabaseClient, canal: Pick<Canal, 'id' | 'externo_id' | 'status' | 'config'>, token: string, pin: string) {
  const r = await ativarWhatsApp({
    numero: canal.externo_id, waba: canal.config?.waba_id as string | undefined, token, pin,
    registroApos: canal.config?.registro_apos as string | undefined,
  });
  const config: Record<string, unknown> = { ...(canal.config ?? {}), ...(r.lido ? { meta_lido: r.lido } : {}) };
  if (r.registro_apos) config.registro_apos = r.registro_apos;
  else delete config.registro_apos;
  const status = r.status === 'ativo' ? (canal.status === 'pausado' ? 'pausado' : 'ativo') : r.status;
  await db.from('canais').update({ status, erro: r.erro, config }).eq('id', canal.id);
  return { ...r, status, config };
}

/**
 * Põe a foto no perfil do número de WhatsApp. A Meta pede o envio em etapas:
 * descobre o app do token, abre um envio, manda os bytes e usa o "handle" no perfil.
 * A imagem chega já em JPEG (o painel converte a foto do assistente).
 */
export async function fotoDoWhatsApp(phoneNumberId: string, token: string, jpeg: Uint8Array) {
  const app = await pedir(`${GRAPH}/app`, { headers: { Authorization: `Bearer ${token}` } }, 'O WhatsApp') as { id?: string };
  if (!app?.id) throw new Error('A Meta não disse de qual app é este token.');
  const sessao = await pedir(
    `${GRAPH}/${app.id}/uploads?file_name=perfil.jpg&file_length=${jpeg.length}&file_type=image/jpeg`,
    { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
    'O WhatsApp',
  ) as { id?: string };
  if (!sessao?.id) throw new Error('A Meta não abriu o envio da foto.');
  const enviado = await pedir(`${GRAPH}/${sessao.id}`, {
    method: 'POST',
    headers: { Authorization: `OAuth ${token}`, file_offset: '0', 'Content-Type': 'image/jpeg' },
    body: jpeg,
  }, 'O WhatsApp') as { h?: string };
  if (!enviado?.h) throw new Error('A Meta não confirmou o envio da foto.');
  await pedir(`${GRAPH}/${encodeURIComponent(phoneNumberId)}/whatsapp_business_profile`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', profile_picture_handle: enviado.h }),
  }, 'O WhatsApp');
}

export async function conferirInstagram(token: string) {
  const r = await pedir(`${GRAPH_IG}/me?fields=user_id,username`, { headers: { Authorization: `Bearer ${token}` } }, 'O Instagram') as { user_id?: string; id?: string; username?: string };
  const id = String(r.user_id ?? r.id ?? '');
  if (!id) throw new Error('O Instagram não devolveu o id da conta profissional.');
  return { externo_id: id, nome: r.username ? `@${r.username}` : id };
}

/** Instagram: nome e @ de quem mandou a mensagem (para o atendimento não aparecer só com um número). */
export async function perfilInstagram(db: SupabaseClient, canal: Canal, contato: string): Promise<{ nome: string | null; rotulo: string | null }> {
  try {
    const token = await tokenDo(db, canal.id);
    const r = await pedir(`${GRAPH_IG}/${encodeURIComponent(contato)}?fields=name,username`, { headers: { Authorization: `Bearer ${token}` } }, 'O Instagram') as { name?: string; username?: string } | null;
    return { nome: r?.name?.trim() || r?.username || null, rotulo: r?.username ? `@${r.username}` : null };
  } catch {
    return { nome: null, rotulo: null }; // sem o perfil o atendimento segue igual
  }
}

/**
 * Instagram: o token dura 60 dias. A Meta deixa trocar por um novo (mais 60 dias) a partir
 * de um dia de uso, então o Helpy renova sozinho de tempos em tempos e o dono nunca precisa colar outro.
 */
export async function renovarTokenInstagram(token: string): Promise<string> {
  const url = `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(token)}`;
  const r = await pedir(url, {}, 'O Instagram') as { access_token?: string } | null;
  if (!r?.access_token) throw new Error('O Instagram não devolveu o token novo.');
  return r.access_token;
}

/** Discord: confere o token do bot, pega o id e a chave pública do app e registra o comando /helpy. */
export async function conferirDiscord(token: string) {
  const app = await pedir(`${DISCORD}/applications/@me`, { headers: { Authorization: `Bot ${token}` } }, 'O Discord') as { id: string; name?: string; verify_key?: string };
  if (!app?.id || !app.verify_key) throw new Error('O Discord não devolveu os dados do aplicativo.');
  await pedir(`${DISCORD}/applications/${app.id}/commands`, {
    method: 'PUT',
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify([{
      name: 'helpy',
      description: 'Fale com o atendimento',
      type: 1,
      // no servidor e na conversa direta com o bot
      contexts: [0, 1],
      options: [{ type: 3, name: 'mensagem', description: 'O que você quer saber?', required: true, max_length: 1500 }],
    }]),
  }, 'O Discord');
  return { externo_id: app.id, nome: app.name ?? 'Bot do Discord', config: { public_key: app.verify_key } };
}

// ------------------------------------------------------------
// O bot do Discord do próprio Helpy (um só para todas as empresas)
// ------------------------------------------------------------
// Id e chave pública do app não são segredo; o token do bot e o segredo do
// OAuth ficam nas variáveis das funções (DISCORD_BOT_TOKEN, DISCORD_CLIENT_SECRET).
export const DISCORD_HELPY = {
  appId: Deno.env.get('DISCORD_APP_ID') ?? '1560424740315856979',
  chavePublica: Deno.env.get('DISCORD_PUBLIC_KEY') ?? '014cedaf79afc181578dbdec73d3176a9742b1353f0e5f79daea7772a477f62e',
};
// O que o bot pede ao entrar no servidor (sem Administrador):
export const PERM = {
  ADMINISTRADOR: 1n << 3n,
  GERENCIAR_CANAIS: 1n << 4n,
  GERENCIAR_SERVIDOR: 1n << 5n,
  VER_CANAL: 1n << 10n,
  ENVIAR: 1n << 11n,
  LINKS: 1n << 14n,
  ANEXOS: 1n << 15n,
  HISTORICO: 1n << 16n,
  APELIDO: 1n << 26n,
  GERENCIAR_CARGOS: 1n << 28n,
  WEBHOOKS: 1n << 29n,
  GERENCIAR_TOPICOS: 1n << 34n,
  TOPICOS_PRIVADOS: 1n << 36n,
  ENVIAR_EM_TOPICOS: 1n << 38n,
};
export const PERMISSOES_BOT = String(
  PERM.VER_CANAL | PERM.ENVIAR | PERM.LINKS | PERM.ANEXOS | PERM.HISTORICO | PERM.APELIDO |
    PERM.WEBHOOKS | PERM.GERENCIAR_TOPICOS | PERM.TOPICOS_PRIVADOS | PERM.ENVIAR_EM_TOPICOS,
);

/** Os comandos do bot do Helpy (iguais em todos os servidores). */
type Comando = { name: string; description: string; type: number; contexts: number[]; options?: unknown[]; default_member_permissions?: string };
export const COMANDOS_HELPY: Comando[] = [
  {
    name: 'helpy', description: 'Fale com o atendimento', type: 1, contexts: [0],
    options: [{ type: 3, name: 'mensagem', description: 'O que você quer saber?', required: true, max_length: 1500 }],
  },
  { name: 'atendimento', description: 'Abre um atendimento privado com a empresa', type: 1, contexts: [0] },
  {
    name: 'helpy-config', description: 'Configura o atendimento do Helpy neste servidor', type: 1, contexts: [0],
    default_member_permissions: String(PERM.GERENCIAR_SERVIDOR),
  },
];

/** Link para o dono do servidor dar ao bot as permissões que faltam (sem tirar e pôr de novo). */
export function urlPermissoesBot(servidor: string) {
  const q = new URLSearchParams({
    client_id: DISCORD_HELPY.appId, scope: 'bot applications.commands', permissions: PERMISSOES_BOT,
    guild_id: servidor, disable_guild_select: 'true',
  });
  return `https://discord.com/oauth2/authorize?${q}`;
}

export const ehBotDoHelpy = (c: Pick<Canal, 'tipo' | 'config'>) => c.tipo === 'discord' && c.config?.modo === 'helpy';

export function tokenDoBotHelpy(): string {
  const t = Deno.env.get('DISCORD_BOT_TOKEN');
  if (!t) throw new Error('O bot do Helpy no Discord ainda não foi configurado (falta DISCORD_BOT_TOKEN).');
  return t;
}

export function discordHelpyPronto() {
  return !!Deno.env.get('DISCORD_BOT_TOKEN') && !!Deno.env.get('DISCORD_CLIENT_SECRET');
}

/** Endereço do Discord para adicionar o bot do Helpy a um servidor (com a volta para o painel). */
export function urlAdicionarBot(state: string, redirect: string) {
  const q = new URLSearchParams({
    client_id: DISCORD_HELPY.appId,
    scope: 'bot applications.commands identify',
    permissions: PERMISSOES_BOT,
    response_type: 'code',
    redirect_uri: redirect,
    state,
    prompt: 'consent',
  });
  return `https://discord.com/oauth2/authorize?${q}`;
}

/**
 * Link para o bot poder montar o atendimento sozinho (criar canais e o cargo
 * da equipe). Depois de montar, o dono pode tirar essas duas permissões.
 */
export function urlPermissoesMontagem(servidor: string) {
  const q = new URLSearchParams({
    client_id: DISCORD_HELPY.appId, scope: 'bot applications.commands',
    permissions: String(BigInt(PERMISSOES_BOT) | PERM.GERENCIAR_CANAIS | PERM.GERENCIAR_CARGOS),
    guild_id: servidor, disable_guild_select: 'true',
  });
  return `https://discord.com/oauth2/authorize?${q}`;
}

/** Troca o código da volta pelo servidor onde o bot foi adicionado (o Discord confirma qual foi). */
export async function servidorDoCodigo(code: string, redirect: string): Promise<{ id: string; name: string }> {
  const segredo = Deno.env.get('DISCORD_CLIENT_SECRET');
  if (!segredo) throw new Error('O bot do Helpy no Discord ainda não foi configurado (falta DISCORD_CLIENT_SECRET).');
  const r = await pedir(`${DISCORD}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: redirect,
      client_id: DISCORD_HELPY.appId, client_secret: segredo,
    }),
  }, 'O Discord') as { guild?: { id: string; name: string } };
  if (!r?.guild?.id) throw new Error('O Discord não disse em qual servidor o bot entrou. Tente adicionar de novo.');
  return { id: r.guild.id, name: r.guild.name };
}

/**
 * Deixa o app do Helpy pronto para atender: endereço das interações e o
 * comando /helpy (global). Só muda o que estiver diferente.
 */
export async function prepararBotHelpy(endereco: string) {
  const cab = { Authorization: `Bot ${tokenDoBotHelpy()}`, 'Content-Type': 'application/json' };
  const app = await pedir(`${DISCORD}/applications/@me`, { headers: cab }, 'O Discord') as { interactions_endpoint_url?: string | null };
  if (app?.interactions_endpoint_url !== endereco) {
    await pedir(`${DISCORD}/applications/@me`, {
      method: 'PATCH', headers: cab,
      body: JSON.stringify({
        interactions_endpoint_url: endereco,
        description: 'Atendimento com IA para o seu servidor: tickets privados, respostas do assistente da empresa, agendamentos e a equipe no mesmo lugar. helpysupport.com',
      }),
    }, 'O Discord');
  }
  await registrarComandosHelpy();
}

/** Grava os comandos do bot (só quando mudaram: o Discord limita quantas vezes dá para criar). */
export async function registrarComandosHelpy() {
  const cab = { Authorization: `Bot ${tokenDoBotHelpy()}`, 'Content-Type': 'application/json' };
  const url = `${DISCORD}/applications/${DISCORD_HELPY.appId}/commands`;
  const atuais = await pedir(url, { headers: cab }, 'O Discord') as Array<{ name: string; description: string; options?: unknown[]; default_member_permissions?: string | null }>;
  const igual = atuais?.length === COMANDOS_HELPY.length && COMANDOS_HELPY.every((c) => {
    const a = atuais.find((x) => x.name === c.name);
    return a && a.description === c.description && (a.options?.length ?? 0) === (c.options?.length ?? 0) &&
      (a.default_member_permissions ?? null) === (c.default_member_permissions ?? null);
  });
  if (!igual) await pedir(url, { method: 'PUT', headers: cab, body: JSON.stringify(COMANDOS_HELPY) }, 'O Discord');
}

/** No servidor da empresa, o bot do Helpy usa o nome (e, se der, a foto) do assistente. */
export async function apelidarBotHelpy(servidor: string, nome: string, foto?: string | null) {
  const cab = { Authorization: `Bot ${tokenDoBotHelpy()}`, 'Content-Type': 'application/json' };
  const feito = { nome: false, foto: false };
  try {
    await pedir(`${DISCORD}/guilds/${servidor}/members/@me`, { method: 'PATCH', headers: cab, body: JSON.stringify({ nick: nome.slice(0, 32) }) }, 'O Discord');
    feito.nome = true;
  } catch (e) {
    console.warn('[discord] apelido', (e as Error).message);
  }
  if (foto) {
    try {
      const r = await fetch(fotoNossa(foto), { signal: AbortSignal.timeout(10000), redirect: 'error' });
      const tipo = r.headers.get('content-type') ?? 'image/png';
      const bytes = new Uint8Array(await r.arrayBuffer());
      if (r.ok && /^image\//.test(tipo) && bytes.length < 8_000_000) {
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        await pedir(`${DISCORD}/guilds/${servidor}/members/@me`, {
          method: 'PATCH', headers: cab, body: JSON.stringify({ avatar: `data:${tipo};base64,${btoa(bin)}` }),
        }, 'O Discord');
        feito.foto = true;
      }
    } catch (e) {
      console.warn('[discord] foto no servidor', (e as Error).message);
    }
  }
  return feito;
}

/** O bot do Helpy ainda está neste servidor? (o dono pode ter removido pelo Discord) */
export async function botNoServidor(servidor: string): Promise<boolean> {
  try {
    await pedir(`${DISCORD}/guilds/${servidor}`, { headers: { Authorization: `Bot ${tokenDoBotHelpy()}` } }, 'O Discord');
    return true;
  } catch (e) {
    if (e instanceof ErroDoCanal && (e.status === 403 || e.status === 404)) return false;
    throw e;
  }
}

/** O bot do Helpy sai do servidor (ao desconectar o canal). */
export async function sairDoServidor(servidor: string) {
  await pedir(`${DISCORD}/users/@me/guilds/${servidor}`, { method: 'DELETE', headers: { Authorization: `Bot ${tokenDoBotHelpy()}` } }, 'O Discord');
}

/** Nome que o Discord aceita para um bot: 2 a 32 caracteres, sem @ # : ``` e sem a palavra "discord". */
function nomeDeBot(nome: string) {
  const limpo = nome.replace(/[@#:`]/g, '').replace(/discord/gi, '').replace(/\s+/g, ' ').trim().slice(0, 32);
  return limpo.length >= 2 ? limpo : 'Atendimento';
}

// A foto do assistente só é baixada do nosso armazenamento (o link fica salvo na conta e
// poderia apontar para qualquer lugar, inclusive a rede interna).
function fotoNossa(url: string): string {
  const base = `${Deno.env.get('SUPABASE_URL') ?? ''}/storage/v1/object/public/`;
  if (!base.startsWith('https://') || !url.startsWith(base) || url.includes('..')) throw new Error('foto fora do armazenamento');
  return url;
}

/**
 * Discord: deixa o bot com a cara do assistente (nome e foto) e cadastra
 * sozinho o endereço das interações, para a empresa não precisar colar.
 * Cada parte pode falhar sem impedir a conexão (o Discord limita a troca
 * de nome a duas por hora); o resultado diz o que deu certo.
 */
export async function vestirBotDiscord(token: string, o: { nome: string; foto?: string | null; endereco?: string; descricao?: string }) {
  const feito = { nome: false, foto: false, endereco: false };
  const cab = { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' };

  const perfil: Record<string, string> = { username: nomeDeBot(o.nome) };
  if (o.foto) {
    try {
      const r = await fetch(fotoNossa(o.foto), { signal: AbortSignal.timeout(10000), redirect: 'error' });
      const tipo = r.headers.get('content-type') ?? 'image/png';
      const bytes = new Uint8Array(await r.arrayBuffer());
      if (r.ok && bytes.length < 8_000_000 && /^image\//.test(tipo)) {
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        perfil.avatar = `data:${tipo};base64,${btoa(bin)}`;
      }
    } catch {
      /* sem foto: fica a que já estava */
    }
  }
  try {
    await pedir(`${DISCORD}/users/@me`, { method: 'PATCH', headers: cab, body: JSON.stringify(perfil) }, 'O Discord');
    feito.nome = true;
    feito.foto = !!perfil.avatar;
  } catch (e) {
    console.warn('[discord] nome/foto', (e as Error).message);
    // a foto sozinha às vezes passa quando o nome bateu no limite de trocas
    if (perfil.avatar) {
      try {
        await pedir(`${DISCORD}/users/@me`, { method: 'PATCH', headers: cab, body: JSON.stringify({ avatar: perfil.avatar }) }, 'O Discord');
        feito.foto = true;
      } catch { /* segue */ }
    }
  }

  if (o.endereco) {
    try {
      // o Discord testa o endereço na hora (PING assinado); por isso o canal já precisa estar salvo
      await pedir(`${DISCORD}/applications/@me`, {
        method: 'PATCH', headers: cab,
        body: JSON.stringify({ interactions_endpoint_url: o.endereco, ...(o.descricao ? { description: o.descricao.slice(0, 400) } : {}) }),
      }, 'O Discord');
      feito.endereco = true;
    } catch (e) {
      console.warn('[discord] endereço', (e as Error).message);
    }
  }
  return feito;
}

/** Discord: troca a resposta "pensando…" pela resposta de verdade. */
export async function responderInteracaoDiscord(applicationId: string, interacaoToken: string, texto: string) {
  const [primeira, ...resto] = pedacos(texto, 1900);
  await pedir(`${DISCORD}/webhooks/${applicationId}/${interacaoToken}/messages/@original`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: primeira ?? '…', allowed_mentions: { parse: [] } }),
  }, 'O Discord');
  for (const parte of resto) {
    await pedir(`${DISCORD}/webhooks/${applicationId}/${interacaoToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: parte, allowed_mentions: { parse: [] } }),
    }, 'O Discord');
  }
}
