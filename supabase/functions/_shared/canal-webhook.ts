// ============================================================
// Onde a Meta e o Discord avisam que chegou mensagem. Atende pelo
// mesmo endereço do chat público (public-chat), que já é aberto sem
// login:
//
//   GET  ?canal=meta&hub.mode=subscribe… → a Meta confirmando o endereço
//   POST ?canal=meta (WhatsApp/Instagram) → assinatura conferida, resposta
//                                           em segundo plano pelo canal
//   POST ?discord=helpy                   → bot do Helpy: /helpy, tickets e
//                                           menu de configuração (Ed25519)
//   POST ?discord=<canal>                 → bot próprio da empresa (Ed25519)
//   POST ?discord=gateway                 → o servidor ligado no Discord
//                                           (mensagens livres dos tickets),
//                                           com a chave DISCORD_GATEWAY_KEY
//
// A segurança é a assinatura de cada aviso.
// ============================================================

import { admin } from './db.ts';
import {
  ASSINATURA_NAO_CONFERE,
  assinaturaDiscordOk,
  assinaturaMetaOk,
  type Canal,
  DISCORD_HELPY,
  enviarPeloCanal,
  mostrarDigitando,
  ErroDoCanal,
  jaVista,
  responderInteracaoDiscord,
  segredoDo,
  statusDoErro,
  type TipoCanal,
} from './canais.ts';
import { atenderNoCanal, paraOCanal } from './canal-atender.ts';
import { type Midia, transcreverAudio } from './midia.ts';
import { helpyNoTicket, type Interacao, interacaoDoTicket, type MensagemGateway, mensagemDoGateway, sondarTickets, ticketDo } from './discord-tickets.ts';
import { ativarEGravar, guardarSegredo, registrarComandosHelpy, renovarTokenInstagram } from './canais.ts';
import { alertar } from './atendimento.ts';
import { aprenderPendentes } from './aprendizado.ts';
import { conferirVendasPendentes } from './pedidos.ts';

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

const SO_TEXTO = 'Por enquanto eu leio só mensagens de texto por aqui. Pode escrever o que você precisa?';
const COM_A_EQUIPE = 'Sua mensagem chegou para a equipe. A resposta vem por mensagem direta aqui no Discord.';

const ok = (corpo = 'ok', status = 200, tipo = 'text/plain') => new Response(corpo, { status, headers: { 'Content-Type': tipo } });
const jsonOk = (v: unknown) => ok(JSON.stringify(v), 200, 'application/json');

/** Roda depois de responder 200 (a Meta reenvia se demorarmos). */
function depois(p: Promise<unknown>) {
  const seguro = p.catch((e) => console.error('canal:', e));
  if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(seguro);
}

async function canalPor(tipo: TipoCanal, externoId: string): Promise<Canal | null> {
  const { data } = await admin.from('canais').select('*').eq('tipo', tipo).eq('externo_id', externoId).maybeSingle();
  return (data as Canal) ?? null;
}

async function marcarErro(canal: Canal, e: unknown) {
  // erro de um cliente só (janela de 24 h, pessoa que bloqueou mensagens, pausa da Meta): o canal segue bem
  const doCanal = e instanceof ErroDoCanal ? e.doCanal : /Token do canal não encontrado/.test(String((e as Error)?.message ?? e));
  if (!doCanal) return;
  const erro = String((e as Error)?.message ?? e).slice(0, 500);
  await admin.from('canais').update({ status: statusDoErro(erro), erro }).eq('id', canal.id);
}

/** Uma mensagem de um contato: atende e devolve pelo mesmo canal. */
async function atender(canal: Canal, contato: { id: string; nome?: string | null; telefone?: string | null }, texto: string | null, mensagemId?: string, midias?: Midia[]) {
  try {
    if (texto === null) {
      await enviarPeloCanal(admin, canal, contato.id, SO_TEXTO);
      return;
    }
    // o cliente vê "digitando…" enquanto o assistente pensa (com o assistente desligado no canal, não)
    if (!(canal.config as { sem_assistente?: boolean } | null)?.sem_assistente) {
      await mostrarDigitando(admin, canal, contato.id, mensagemId?.replace(/^(wa|ig):/, ''));
    }
    const resposta = await atenderNoCanal(admin, canal, contato, texto, midias);
    if (resposta) await enviarPeloCanal(admin, canal, contato.id, resposta);
  } catch (e) {
    console.error('canal:', canal.tipo, e);
    await marcarErro(canal, e);
  }
}

// ------------------------------------------------------------
// Meta (WhatsApp Cloud API e Instagram)
// ------------------------------------------------------------
type Recebida = {
  canal: Canal; id: string; contato: { id: string; nome?: string | null; telefone?: string | null }; texto: string | null;
  /** fotos (a IA vê) e áudios (viram texto, se a transcrição estiver ligada) */
  midias?: Midia[];
  /** Instagram: mensagem que a própria conta mandou (pelo Helpy ou por alguém no app) */
  eco?: boolean;
};

type WaMsg = {
  id: string; from: string; type: string;
  text?: { body?: string }; button?: { text?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
  image?: { id?: string; mime_type?: string; caption?: string }; video?: { caption?: string }; document?: { caption?: string };
  audio?: { id?: string; mime_type?: string }; voice?: { id?: string; mime_type?: string };
};

type StatusWa = { status?: string; errors?: { code?: number; title?: string }[] };

// erros de entrega que não são de um cliente só: o dono precisa agir
const TRAVAS_WA: Record<number, string> = {
  130497: 'A Meta não entrega mensagens deste número para clientes do Brasil. Acontece com o número de teste (+1 555): use o número da empresa (Etapa 2 no app da Meta).',
  131030: 'O número de teste só entrega para os números cadastrados no campo "Para" da Meta. Adicione o número do cliente lá ou use o número da empresa.',
  131031: 'A conta do WhatsApp Business foi bloqueada pela Meta. Abra o Gerenciador do WhatsApp para ver o motivo.',
  131042: 'A Meta recusou por problema de pagamento na conta do WhatsApp Business.',
  190: 'O token deste canal venceu ou foi cancelado. Gere um novo na Meta e cole em Configurar → Trocar token.',
  368: 'A Meta bloqueou temporariamente este número por violar as políticas.',
};

async function anotarEntrega(canal: Canal, statuses: StatusWa[]) {
  if (!statuses.length) return;
  const falha = statuses.flatMap((x) => (x.status === 'failed' ? x.errors ?? [] : [])).find((e) => e.code != null && TRAVAS_WA[e.code]);
  if (falha) {
    await admin.from('canais').update({ erro: TRAVAS_WA[falha.code!] }).eq('id', canal.id);
  } else if (statuses.some((x) => x.status === 'delivered' || x.status === 'read')) {
    // voltou a entregar: some o aviso de entrega (os outros continuam até o teste da conexão)
    await admin.from('canais').update({ erro: null }).eq('id', canal.id).in('erro', Object.values(TRAVAS_WA));
  }
}

/**
 * Foto, áudio, vídeo... viram uma linha na conversa: a equipe vê em Atendimentos que chegou.
 * A foto também vai para a IA ver na hora de responder; o áudio vira texto se a transcrição estiver ligada.
 */
function anexo(tipo: string | undefined, app: string): string | null {
  const onde = `abra no ${app} para ver`;
  switch (tipo) {
    case 'image': case 'animated_image': return `[Foto — ${onde}]`;
    case 'sticker': return '[Figurinha]';
    case 'video': return `[Vídeo — ${onde}. O assistente não vê vídeos.]`;
    case 'audio': return `[Áudio — ${onde}. O assistente não ouve áudios.]`;
    case 'file': case 'document': return `[Arquivo — ${onde}. O assistente não abre arquivos.]`;
    case 'share': case 'reel': case 'ig_reel': case 'ig_post': return `[Publicação compartilhada — ${onde}. O assistente não vê o conteúdo.]`;
    case 'location': return `[Localização — ${onde}.]`;
    case 'contacts': return `[Contato compartilhado — ${onde}.]`;
    default: return null;
  }
}

type Entrega = { canal: Canal; statuses: StatusWa[] };

// só lê: nada é gravado antes de a assinatura do aviso ser conferida
async function lerMeta(corpo: Record<string, unknown>): Promise<{ recebidas: Recebida[]; entregas: Entrega[] }> {
  const out: Recebida[] = [];
  const entregas: Entrega[] = [];
  const entradas = (corpo.entry as Record<string, unknown>[] | undefined) ?? [];

  if (corpo.object === 'whatsapp_business_account') {
    for (const e of entradas) {
      for (const ch of (e.changes as { field?: string; value?: Record<string, unknown> }[] | undefined) ?? []) {
        const v = ch.value ?? {};
        const numero = String((v.metadata as { phone_number_id?: string } | undefined)?.phone_number_id ?? '');
        const msgs = (v.messages as WaMsg[] | undefined) ?? [];
        // a Meta conta depois se a resposta foi entregue: falha que trava o canal inteiro aparece no painel
        if (numero && !msgs.length) {
          const statuses = (v.statuses as StatusWa[] | undefined) ?? [];
          const canal = statuses.length ? await canalPor('whatsapp', numero) : null;
          if (canal) entregas.push({ canal, statuses });
          continue;
        }
        if (!numero) continue;
        const canal = await canalPor('whatsapp', numero);
        if (!canal) continue;
        const nomes = new Map(((v.contacts as { wa_id: string; profile?: { name?: string } }[] | undefined) ?? []).map((c) => [c.wa_id, c.profile?.name ?? null]));
        for (const m of msgs) {
          // reação com emoji e avisos do próprio WhatsApp: nada a responder
          if (m.type === 'reaction' || m.type === 'system') continue;
          const legenda = (m.type === 'image' || m.type === 'video' || m.type === 'document') ? m[m.type]?.caption?.trim() : '';
          const doAnexo = anexo(m.type, 'WhatsApp');
          const texto = m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title
            ?? (doAnexo && legenda ? `${doAnexo}\n${legenda}` : doAnexo);
          const midia: Midia | null = m.type === 'image' && m.image?.id ? { tipo: 'imagem', id: m.image.id, mime: m.image.mime_type }
            : (m.type === 'audio' || m.type === 'voice') && (m.audio?.id || m.voice?.id) ? { tipo: 'audio', id: (m.audio ?? m.voice)!.id, mime: (m.audio ?? m.voice)!.mime_type }
            : null;
          out.push({ canal, id: `wa:${m.id}`, contato: { id: m.from, nome: nomes.get(m.from) ?? null, telefone: m.from }, texto, ...(midia ? { midias: [midia] } : {}) });
        }
      }
    }
  } else if (corpo.object === 'instagram') {
    for (const e of entradas) {
      const conta = String(e.id ?? '');
      const canal = conta ? await canalPor('instagram', conta) : null;
      if (!canal) continue;
      type IgEvento = {
        sender?: { id?: string }; recipient?: { id?: string };
        message?: { mid?: string; text?: string; is_echo?: boolean; is_deleted?: boolean; is_unsupported?: boolean; attachments?: { type?: string; payload?: { url?: string } }[] };
      };
      for (const ev of (e.messaging as IgEvento[] | undefined) ?? []) {
        const m = ev.message;
        const de = ev.sender?.id;
        if (!m?.mid || !de) continue;
        // mensagem apagada pelo cliente, tipo que a Meta não repassa, ou só uma menção no story: nada a responder
        if (m.is_deleted || m.is_unsupported) continue;
        const tipos = (m.attachments ?? []).map((a) => a?.type);
        if (!m.text && tipos.every((t) => t === 'story_mention' || t === 'like_heart')) continue;
        if (m.is_echo || de === conta) {
          // o que a própria conta mandou: pode ser alguém da empresa respondendo pelo app
          const para = ev.recipient?.id;
          if (para && m.text) out.push({ canal, id: `ig:${m.mid}`, contato: { id: para }, texto: m.text, eco: true });
          continue;
        }
        const anexos = tipos.map((t) => anexo(t, 'Instagram') ?? `[Anexo — abra no Instagram para ver.]`);
        const midias: Midia[] = (m.attachments ?? []).flatMap((a): Midia[] => {
          const url = a?.payload?.url;
          if (!url) return [];
          if (a.type === 'image') return [{ tipo: 'imagem', url }];
          if (a.type === 'audio') return [{ tipo: 'audio', url }];
          return [];
        });
        // com texto e anexo juntos, o texto vai e o aviso do anexo também (a IA sabe que veio uma foto)
        const textoIg = [m.text, ...(midias.length || !m.text ? anexos : [])].filter(Boolean).join('\n');
        out.push({ canal, id: `ig:${m.mid}`, contato: { id: de }, texto: textoIg || null, ...(midias.length ? { midias } : {}) });
      }
    }
  }
  return { recebidas: out, entregas };
}

/**
 * Alguém da empresa respondeu pelo app do Instagram (e não pelo painel):
 * a resposta entra em Atendimentos e o assistente para de falar por cima.
 * O que o próprio Helpy mandou fica marcado ao enviar e é ignorado aqui.
 */
async function ecoDoInstagram(r: Recebida) {
  await new Promise((ok) => setTimeout(ok, 4000)); // o Helpy marca o que mandou logo depois do envio
  if (await jaVista(admin, `ig:eu:${r.id.slice(3)}`)) return;
  const { data: c } = await admin.from('conversations').select('id, status')
    .eq('owner_id', r.canal.owner_id).eq('canal_id', r.canal.id).eq('contato_externo', r.contato.id)
    .order('last_message_at', { ascending: false }).limit(1).maybeSingle();
  if (!c || !r.texto) return;
  // corrida rara: o eco chegou antes de o Helpy marcar o envio (mesmo texto há pouco)
  const { data: recentes } = await admin.from('conversation_messages').select('content')
    .eq('conversation_id', c.id).in('role', ['assistant', 'agent', 'system'])
    .gte('created_at', new Date(Date.now() - 120e3).toISOString());
  // (o texto sai formatado para o Instagram, em partes de até 1000 letras, e a equipe vai com o nome na frente)
  const igual = (t: string | null) => (t ?? '').replace(/\s+/g, ' ').trim();
  const eco = igual(r.texto);
  const nosso = (recentes ?? []).some((m) => {
    const enviado = igual(paraOCanal('instagram', String(m.content)));
    if (!enviado || !eco) return false;
    // parte de uma resposta longa (só textos compridos, para um "sim" da equipe não ser confundido)
    return enviado === eco || eco.endsWith(enviado) || (eco.length >= 30 && enviado.includes(eco));
  });
  if (nosso) return;
  await admin.from('conversation_messages').insert({ conversation_id: c.id, role: 'agent', content: r.texto, author_name: 'Equipe (pelo app do Instagram)' });
  if (c.status !== 'human') {
    await admin.from('conversations').update({
      status: 'human', assumido_por: null, assumido_nome: 'Equipe (Instagram)', assumido_em: new Date().toISOString(), fechado_em: null, encerrado_por: null,
    }).eq('id', c.id);
  }
}

async function meta(req: Request): Promise<Response> {
  const url = new URL(req.url);

  // confirmação do endereço no painel da Meta
  if (req.method === 'GET') {
    const token = url.searchParams.get('hub.verify_token') ?? '';
    const desafio = url.searchParams.get('hub.challenge') ?? '';
    if (url.searchParams.get('hub.mode') !== 'subscribe' || !token || !desafio) return ok('', 400);
    const global = Deno.env.get('META_VERIFY_TOKEN');
    let vale = !!global && token === global;
    if (!vale) {
      const { count } = await admin.from('canais').select('id', { count: 'exact', head: true }).eq('verificar_token', token);
      vale = (count ?? 0) > 0;
    }
    return vale ? ok(desafio) : ok('', 403);
  }

  const bruto = await req.text();
  let corpo: Record<string, unknown>;
  try {
    corpo = JSON.parse(bruto);
  } catch {
    return ok('', 400);
  }
  const { recebidas, entregas } = await lerMeta(corpo);
  if (!recebidas.length && !entregas.length) return ok();

  // Cada canal só aceita a assinatura do seu próprio app: o segredo do app da empresa, se ela usa
  // um app próprio, ou o do app do Helpy, se não usa. Assim uma empresa não consegue assinar com o
  // segredo dela um aviso que fale do número de outra.
  const globais = [Deno.env.get('META_APP_SECRET') ?? '', Deno.env.get('INSTAGRAM_APP_SECRET') ?? ''].filter(Boolean);
  const cabecalho = req.headers.get('X-Hub-Signature-256');
  const globalOk = globais.length > 0 && (await assinaturaMetaOk(bruto, cabecalho, globais));
  const valeCanal = new Map<string, boolean>();
  for (const c of new Set([...recebidas, ...entregas].map((r) => r.canal.id))) {
    const s = await segredoDo(admin, c).catch(() => null);
    const chaves = [s?.app_secret, s?.app_secret_antigo].filter((x): x is string => !!x);
    valeCanal.set(c, chaves.length ? await assinaturaMetaOk(bruto, cabecalho, chaves) : globalOk);
  }
  // o dono precisa saber quando a chave não confere (senão o canal parece certo e ninguém recebe resposta);
  // e o aviso some sozinho quando volta a conferir
  for (const canal of new Map([...recebidas, ...entregas].map((r) => [r.canal.id, r.canal])).values()) {
    const vale = valeCanal.get(canal.id);
    if (!vale && canal.erro !== ASSINATURA_NAO_CONFERE && cabecalho) {
      await admin.from('canais').update({ erro: ASSINATURA_NAO_CONFERE }).eq('id', canal.id);
    } else if (vale && canal.erro === ASSINATURA_NAO_CONFERE) {
      await admin.from('canais').update({ erro: null }).eq('id', canal.id);
    }
  }
  for (const e of entregas) {
    if (valeCanal.get(e.canal.id)) await anotarEntrega(e.canal, e.statuses);
  }
  const validas = recebidas.filter((r) => valeCanal.get(r.canal.id));
  if (!validas.length) {
    if (entregas.some((e) => valeCanal.get(e.canal.id))) return ok();
    if (!globais.length) console.error('canal-webhook: falta META_APP_SECRET (ou o segredo do app no canal)');
    return ok('', 401);
  }

  depois((async () => {
    // a Meta às vezes manda várias mensagens do mesmo contato num aviso só: viram uma
    // (senão cada uma esperaria a vez e o contato receberia uma resposta por mensagem)
    const juntas = new Map<string, Recebida>();
    for (const r of validas) {
      if (r.canal.status === 'pausado') continue;
      if (await jaVista(admin, r.id)) continue;
      if (r.eco) {
        await ecoDoInstagram(r);
        continue;
      }
      // áudio: vira texto antes de tudo (a equipe também lê); sem transcrição, fica o aviso de sempre
      for (const m of r.midias ?? []) {
        if (m.tipo !== 'audio') continue;
        const dito = await transcreverAudio(admin, r.canal, m);
        // troca só o aviso do áudio pelo que foi dito (o texto que veio junto continua)
        if (dito) {
          const linhas = (r.texto ?? '').split('\n').filter((l) => !/^\[Áudio —/.test(l));
          r.texto = [...linhas, `[Áudio do cliente, transcrito]: ${dito}`].filter(Boolean).join('\n');
        }
      }
      r.midias = (r.midias ?? []).filter((m) => m.tipo === 'imagem');
      const chave = `${r.canal.id}|${r.contato.id}`;
      const antes = juntas.get(chave);
      if (!antes) juntas.set(chave, { ...r });
      else {
        if (r.texto !== null) antes.texto = antes.texto === null ? r.texto : `${antes.texto}\n${r.texto}`;
        antes.midias = [...(antes.midias ?? []), ...(r.midias ?? [])];
      }
    }
    for (const r of juntas.values()) await atender(r.canal, r.contato, r.texto, r.id, r.midias);
  })());
  return ok();
}

// ------------------------------------------------------------
// Discord (comando /helpy)
// ------------------------------------------------------------
const efemera = (content: string) => jsonOk({ type: 4, data: { content, flags: 64 } });

/**
 * Discord. Dois jeitos de chegar aqui:
 *   ?discord=helpy  → o bot do próprio Helpy, um só para todas as empresas;
 *                     o servidor (guild_id) diz qual canal e qual assistente
 *   ?discord=<id>   → bot próprio da empresa (jeito antigo), pelo id do canal
 */
async function discord(req: Request, alvo: string): Promise<Response> {
  if (req.method !== 'POST') return ok('', 404);
  // o programa que ficava ligado no Discord foi trocado pela leitura dos tickets pelo próprio servidor
  // (sondarTickets): este caminho devolvia o token do robô para quem tivesse a chave, então fica desligado
  if (alvo === 'gateway') return ok('', 410);
  const doHelpy = alvo === 'helpy';
  let canal: Canal | null = null;
  if (!doHelpy) {
    if (!/^[0-9a-f-]{36}$/i.test(alvo)) return ok('', 404);
    const { data } = await admin.from('canais').select('*').eq('id', alvo).eq('tipo', 'discord').maybeSingle();
    canal = data as Canal | null;
    if (!canal) return ok('', 404);
  }

  const bruto = await req.text();
  const chave = doHelpy ? DISCORD_HELPY.chavePublica : canal?.config?.public_key ?? '';
  const assinou = await assinaturaDiscordOk(bruto, req.headers.get('X-Signature-Ed25519'), req.headers.get('X-Signature-Timestamp'), chave);
  if (!assinou) return ok('assinatura inválida', 401);
  // pedido assinado mas velho (alguém guardou e reenviou): o Discord sempre manda na hora
  const momento = Number(req.headers.get('X-Signature-Timestamp'));
  if (!Number.isFinite(momento) || Math.abs(Date.now() / 1000 - momento) > 300) return ok('pedido expirado', 401);

  const i = JSON.parse(bruto) as Interacao;
  if (i.type === 1) return jsonOk({ type: 1 }); // PING do Discord ao salvar o endereço
  if (i.id && (await jaVista(admin, `dci:${i.id}`))) return ok('repetido', 409);

  if (doHelpy) {
    if (!i.guild_id) return efemera('Use os comandos do Helpy dentro do servidor da empresa.');
    const { data } = await admin.from('canais').select('*')
      .eq('tipo', 'discord').eq('externo_id', i.guild_id).eq('config->>modo', 'helpy').maybeSingle();
    canal = data as Canal | null;
    if (!canal) {
      return efemera('Este servidor ainda não está ligado a um assistente. Quem administra o servidor pode ligar em Canais, no painel do Helpy.');
    }
    // tickets, botões e menu de configuração
    const r = interacaoDoTicket(i, canal);
    if (r) {
      depois((r.depois ? r.depois() : Promise.resolve()).then(() => sondarTickets({ seParado: true })));
      return jsonOk(r.resposta);
    }
  }
  if (i.type !== 2 || i.data?.name !== 'helpy') return efemera('Comando desconhecido.');
  if (!canal) return ok('', 404);
  if (canal.status === 'pausado') return efemera('O atendimento por aqui está pausado no momento.');

  const pessoa = i.member?.user ?? i.user;
  const texto = String(i.data.options?.find((o) => o.name === 'mensagem')?.value ?? '');
  if (!pessoa?.id) return efemera('Não consegui identificar quem mandou.');

  // /helpy dentro do tópico de um ticket: vale como mensagem do atendimento
  if (doHelpy) {
    const t = await ticketDo(i.channel_id);
    if (t && t.canal_id === canal.id) {
      const r = helpyNoTicket(i, t, canal, texto);
      depois(r.depois());
      return jsonOk(r.resposta);
    }
  }

  const atual = canal;
  depois((async () => {
    try {
      const resposta = await atenderNoCanal(admin, atual, { id: pessoa.id, nome: pessoa.global_name ?? pessoa.username ?? null }, texto);
      await responderInteracaoDiscord(i.application_id, i.token, resposta ?? COM_A_EQUIPE);
    } catch (e) {
      console.error('canal: discord', e);
      await responderInteracaoDiscord(i.application_id, i.token, 'Não consegui responder agora. Tente de novo em instantes.').catch(() => {});
    }
  })());
  // "pensando…" só para quem perguntou; a resposta chega em seguida
  return jsonOk({ type: 5, data: { flags: 64 } });
}

// ------------------------------------------------------------
// O servidor ligado no Discord (gateway/discord-gateway.mjs)
// ------------------------------------------------------------
function chaveIgual(a: string, b: string) {
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/**
 * Fala com o servidor que fica conectado no Discord. Ele se identifica com
 * a chave DISCORD_GATEWAY_KEY e manda:
 *   config   → ao ligar: recebe o token do bot (assim ele só guarda a chave)
 *   ping     → sinal de vida (o painel e o /helpy-config mostram "ligado")
 *   mensagem → alguém escreveu no tópico de um ticket
 */
async function gateway(req: Request): Promise<Response> {
  const chave = Deno.env.get('DISCORD_GATEWAY_KEY') ?? '';
  const veio = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!chave || !chaveIgual(veio, chave)) return ok('', 401);
  const corpo = await req.json().catch(() => ({})) as { tipo?: string; info?: Record<string, unknown>; mensagem?: MensagemGateway };
  const sinal = () => admin.from('helpy_servicos').upsert({ nome: 'discord-gateway', visto_em: new Date().toISOString(), info: corpo.info ?? {} });

  if (corpo.tipo === 'config') {
    const token = Deno.env.get('DISCORD_BOT_TOKEN');
    if (!token) return jsonOk({ pronto: false, motivo: 'Falta DISCORD_BOT_TOKEN nas variáveis das funções do Supabase.' });
    await sinal();
    await registrarComandosHelpy().catch((e) => console.warn('[gateway] comandos', e?.message));
    return jsonOk({ pronto: true, token, app_id: DISCORD_HELPY.appId });
  }
  if (corpo.tipo === 'ping') {
    await sinal();
    return jsonOk({ ok: true });
  }
  if (corpo.tipo === 'mensagem' && corpo.mensagem?.id && corpo.mensagem.author?.id) {
    depois(mensagemDoGateway(corpo.mensagem));
    return jsonOk({ ok: true });
  }
  return ok('', 400);
}

/** O pedido veio da Meta ou do Discord (e não do chat)? */
/**
 * As rodadas automáticas (aprender, conferir a Meta, ler os tickets do Discord) só valem
 * quando quem chama é o agendador do banco: ele manda a senha que fica no cofre.
 */
async function doAgendador(req: Request): Promise<boolean> {
  const veio = req.headers.get('X-Helpy-Agendador') ?? '';
  if (veio.length < 20 || veio.length > 200) return false;
  const { data } = await admin.rpc('helpy_agendador_ok', { p_senha: veio });
  return data === true;
}

/**
 * Atendimentos da equipe que terminaram: o agendador do banco chama aqui e o Helpy aprende com eles.
 * Cada conversa é lida uma vez só; chamar de fora não faz nada além de adiantar a rodada.
 */
async function rodadaDeAprendizado(): Promise<Response> {
  const agora = new Date();
  const { data: ultima } = await admin.from('helpy_servicos').select('visto_em').eq('nome', 'aprendizado').maybeSingle();
  if (ultima && agora.getTime() - new Date(ultima.visto_em).getTime() < 60e3) return ok('cedo');
  await admin.from('helpy_servicos').upsert({ nome: 'aprendizado', visto_em: agora.toISOString() });
  const r = await aprenderPendentes(admin);
  return ok(`ok ${r.lidas} lidas, ${r.novos} aprendizados`);
}

export function ehDoCanal(req: Request): boolean {
  const q = new URL(req.url).searchParams;
  return q.has('canal') || q.has('discord') || q.has('pendentes') || q.has('vendas') || q.has('aprender') || q.has('renovar');
}

/** Renova o token do Instagram depois deste tempo (ele vence em 60 dias). */
const RENOVAR_IG_DIAS = 20;

/**
 * Tokens do Instagram: o agendador do banco chama aqui uma vez por dia. Quem passou de 20 dias
 * ganha um token novo. Se a Meta recusar o token (venceu ou foi cancelado), o canal fica
 * "Precisa de atenção" e o dono recebe um aviso para gerar outro.
 */
async function renovarTokensInstagram(): Promise<Response> {
  const agora = new Date();
  const { data: ultima } = await admin.from('helpy_servicos').select('visto_em').eq('nome', 'instagram-tokens').maybeSingle();
  if (ultima && agora.getTime() - new Date(ultima.visto_em).getTime() < 6 * 3600e3) return ok('cedo');
  await admin.from('helpy_servicos').upsert({ nome: 'instagram-tokens', visto_em: agora.toISOString() });

  const { data: canais } = await admin.from('canais').select('id, owner_id, nome, status, erro, config, criado_em').eq('tipo', 'instagram').limit(500);
  let renovados = 0;
  for (const c of canais ?? []) {
    const desde = new Date(String(c.config?.token_renovado_em ?? c.criado_em)).getTime();
    if (agora.getTime() - desde < RENOVAR_IG_DIAS * 86400e3) continue;
    try {
      const segredo = await segredoDo(admin, c.id);
      const token = await renovarTokenInstagram(segredo.token);
      await guardarSegredo(admin, c.id, { ...segredo, token });
      await admin.from('canais').update({ config: { ...(c.config ?? {}), token_renovado_em: agora.toISOString() } }).eq('id', c.id);
      renovados++;
    } catch (e) {
      console.error('instagram-token:', c.id, e);
      if (!(e instanceof ErroDoCanal && e.doCanal)) continue; // instabilidade: tenta de novo amanhã
      await admin.from('canais').update({ status: c.status === 'pausado' ? 'pausado' : 'erro', erro: e.message }).eq('id', c.id);
      await alertar(admin, c.owner_id, {
        origem: 'sistema', chave: `instagram-token:${c.id}`, assunto: `Instagram ${c.nome ?? ''} parou de responder`.replace(/\s+/g, ' '),
        detalhe: 'O token do Instagram venceu ou foi cancelado na Meta. Gere um novo no app da Meta (Gerar token) e cole em Canais → Configurar → Trocar token.',
      });
    }
  }
  return ok(`ok ${renovados}/${canais?.length ?? 0}`);
}

/**
 * Números do WhatsApp esperando a análise da Meta: o agendador do banco chama aqui de tempos em tempos.
 * Quando a Meta aprova, o número é ativado sozinho e o dono recebe um aviso. Sem segredo no endereço,
 * então só roda uma vez a cada 15 minutos, não importa quem chame.
 */
async function rechecarPendentes(): Promise<Response> {
  const agora = new Date();
  const { data: ultima } = await admin.from('helpy_servicos').select('visto_em').eq('nome', 'meta-pendentes').maybeSingle();
  if (ultima && agora.getTime() - new Date(ultima.visto_em).getTime() < 15 * 60e3) return ok('cedo');
  await admin.from('helpy_servicos').upsert({ nome: 'meta-pendentes', visto_em: agora.toISOString() });

  // "pendente" = esperando a análise da conta ou o limite de tentativas da Meta; o texto antigo do limite também entra
  const { data: canais } = await admin.from('canais').select('id, owner_id, externo_id, nome, status, erro, config')
    .eq('tipo', 'whatsapp').or('status.eq.pendente,erro.ilike.%não verificada%,erro.ilike.%muitas tentativas para este número%').limit(50);
  let ativados = 0;
  for (const c of canais ?? []) {
    try {
      const segredo = await segredoDo(admin, c.id);
      const pin = segredo.pin ?? String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
      if (!segredo.pin) await guardarSegredo(admin, c.id, { ...segredo, pin });
      // lê a análise da conta (sem limite) e só tenta ativar quando faz sentido e no intervalo certo
      const r = await ativarEGravar(admin, { ...c, status: 'pendente' }, segredo.token, pin);
      if (r.status !== 'ativo') continue;
      ativados++;
      await alertar(admin, c.owner_id, {
        origem: 'sistema', chave: `whatsapp-aprovado:${c.id}`, assunto: 'O seu WhatsApp está ativo',
        detalhe: `O número ${c.nome ?? ''} já está respondendo os clientes. Mande uma mensagem de outro celular para ver funcionando.`.replace(/\s+/g, ' '),
      });
    } catch (e) {
      console.error('pendentes:', c.id, e);
    }
  }
  return ok(`ok ${ativados}/${canais?.length ?? 0}`);
}

export async function receberDoCanal(req: Request): Promise<Response> {
  try {
    const q = new URL(req.url).searchParams;
    if (q.has('pendentes') || q.has('vendas') || q.has('aprender') || q.has('renovar') || q.get('discord') === 'sondar') {
      if (!(await doAgendador(req))) return ok('', 401);
      if (q.has('pendentes')) return await rechecarPendentes();
      // vendas pelo chat conferidas no Asaas das lojas (para quando o aviso não chega)
      if (q.has('vendas')) {
        depois(conferirVendasPendentes(admin).then((n) => { if (n) console.log('[vendas] pagas sem aviso:', n); }));
        return ok('ok');
      }
      if (q.has('renovar')) return await renovarTokensInstagram();
      // estas duas demoram: respondem na hora e seguem trabalhando
      if (q.has('aprender')) depois(rodadaDeAprendizado());
      else depois(sondarTickets());
      return ok('ok');
    }
    const discordId = q.get('discord');
    return discordId ? await discord(req, discordId) : await meta(req);
  } catch (e) {
    console.error('canal-webhook:', e);
    return ok('', 500);
  }
}
