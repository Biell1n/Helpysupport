// ============================================================
// public-chat — o atendimento pelo link público /c/:token
//
// Verify JWT DESLIGADO (ver supabase/config.toml): visitante não tem
// conta. Quando há login do dono e "teste: true", é o modo de testar o
// assistente — não conta na cota e não aparece nos atendimentos.
//
// Ações: info · history · message (padrão) · poll · feedback · encerrar · reabrir
//
// Proteções, já que o endereço é público:
//   - só responde com token válido e link ligado
//   - conversa nova sem login exige uma prova de trabalho feita pelo
//     navegador (meio segundo para uma pessoa, caro para um robô)
//   - até 8 conversas novas por visitante e 20 por rede (hash do IP) por dia
//   - enxurrada no mesmo assistente (30 conversas anônimas em 10 min):
//     daí em diante só com login, para não queimar a cota do dono
//   - até 6 mensagens por minuto, e um teto por atendimento
//   - chamado para a equipe e recado só com login; sem login é só conversa
// ============================================================

import { corsHeaders, json, UserError } from '../_shared/cors.ts';
import { admin, profileOf, requireUser, userFrom, usoDoMes } from '../_shared/db.ts';
import { logUsage } from '../_shared/ai.ts';
import { alertar, type Assistant, etapasDoAtendimento, janelaAlinhada, responder, semDadosDeCartao } from '../_shared/atendimento.ts';
import { bloqueioAtivo, textoDoBloqueio } from '../_shared/bloqueios.ts';
import { limitePorConversa, planOf, trialExpirado } from '../_shared/plans.ts';
import { normalizeConfig, sugestoesIniciais, valueOf } from '../_shared/schema.ts';
import { AVISO_DESLIGADO, avisarCotaDeAtendimentos, avisarCotaDeMensagens, MOTIVO_APRENDIZ, MOTIVO_DESLIGADO, MOTIVO_RECADO, recadoPodeSeguir, usarExtra } from '../_shared/extra.ts';
import { ehDoCanal, receberDoCanal } from '../_shared/canal-webhook.ts';
import { assistenteNoPlano, FORA_DO_PLANO } from '../_shared/limites.ts';
import { avisarErro, vigiar } from '../_shared/vigia.ts';

const MAX_CHARS = 2000;
const BITS_DESAFIO = 17;
const TESTES_POR_DIA = 40;
// mensagens de teste do painel por dia (não contam na cota, mas gastam IA)
const MSGS_TESTE_POR_DIA = 200;
// e no mês: o teste não vira um atendimento de graça fora da cota
const MSGS_TESTE_POR_MES = 1500;
// (no celular, muita gente sai pelo mesmo IP da operadora: os tetos por rede não podem barrar cliente de verdade)
const RAJADA_ANONIMA = 50;
// mensagens em 10 minutos somando todas as conversas abertas da mesma rede
const MSGS_POR_REDE = 60;
// mensagens num dia, da mesma rede, para a mesma empresa: quem abre conversa atrás
// de conversa para gastar a cota para aqui (um cliente de verdade não chega perto)
const MSGS_REDE_DIA = 150;
// conversas novas num dia, da mesma rede, para a mesma empresa
const CONVERSAS_REDE_DIA = 10;
const PEDE_LOGIN =
  'Para falar com a equipe, entre com sua conta tocando em "Entrar", aqui embaixo. Leva poucos segundos e a conversa continua de onde parou.';
const MUITA_PROCURA =
  'Estamos recebendo muitas conversas agora. Para continuar, entre com sua conta tocando em "Entrar", aqui embaixo. Leva poucos segundos.';

// conversa parada sem IA (motivos que não são um chamado aberto pelo assistente)
const SEM_IA = [MOTIVO_APRENDIZ, MOTIVO_DESLIGADO, MOTIVO_RECADO, 'Passou do limite de mensagens por atendimento.', 'As mensagens do mês do plano acabaram.'];
const COM_A_EQUIPE = 'Recebemos sua mensagem. Alguém da nossa equipe responde por aqui mesmo.';
const RECADO =
  // só quem entrou com a conta deixa recado por aqui: a equipe já tem o contato da pessoa
  'Obrigado pela mensagem! No momento o atendimento automático está indisponível, mas ela já chegou para a equipe, que responde por aqui mesmo. Se quiser, já conte tudo o que precisa.';

type ItemCarrinho = { produto: string; quantidade: number; preco: number; subtotal: number };
type Conversa = {
  carrinho?: ItemCarrinho[];
  aprendiz?: boolean | null;
  id: string;
  assistant_id: string;
  visitor_id: string;
  cliente_id?: string | null;
  status: 'bot' | 'waiting' | 'human' | 'closed';
  numero: number | null;
  assumido_nome: string | null;
  assumido_em: string | null;
  escalado_em: string | null;
  nota: number | null;
  teste: boolean;
  last_message_at: string;
  motivo?: string | null;
  ip_hash?: string | null;
};

/**
 * Prova de trabalho: o navegador acha um número que, junto do link, do
 * visitante e da hora que o servidor deu, gera um SHA-256 com
 * BITS_DESAFIO zeros no começo. Para quem conversa é invisível; para quem
 * quer abrir milhares de conversas, custa caro.
 */
async function provaOk(token: string, visitorId: string, prova: unknown): Promise<boolean> {
  const p = (prova ?? {}) as { ts?: unknown; nonce?: unknown };
  const ts = Number(p.ts);
  const nonce = Number(p.nonce);
  if (!Number.isSafeInteger(ts) || !Number.isSafeInteger(nonce)) return false;
  const idade = Date.now() - ts;
  if (idade < -60_000 || idade > 6 * 3600_000) return false;
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${token}:${visitorId}:${ts}:${nonce}`)));
  let zeros = 0;
  for (const b of h) {
    if (b === 0) {
      zeros += 8;
      continue;
    }
    zeros += Math.clz32(b) - 24;
    break;
  }
  return zeros >= BITS_DESAFIO;
}

/** IP do visitante virado em hash (com sal do servidor): dá para contar, não dá para saber quem é. */
async function hashDoIp(req: Request): Promise<string | null> {
  const ip = (req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for')?.split(',')[0] ?? '').trim();
  if (!ip) return null;
  const sal = Deno.env.get('IP_SAL') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${sal}:${ip}`));
  return [...new Uint8Array(bytes)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * A conversa só abre para quem a começou: o mesmo navegador (visitor_id
 * aleatório) ou, se ela está ligada a uma conta, essa conta logada.
 */
async function conversaDo(assistantId: string, visitorId: string, clienteId: string | null, id: unknown): Promise<Conversa | null> {
  if (!id || !visitorId || !/^[0-9a-f-]{36}$/i.test(String(id))) return null;
  const { data } = await admin
    .from('conversations')
    .select('id, assistant_id, visitor_id, cliente_id, status, numero, assumido_nome, assumido_em, escalado_em, nota, teste, last_message_at, motivo, titulo, ip_hash, carrinho, aprendiz')
    .eq('id', String(id))
    .maybeSingle();
  if (!data || data.assistant_id !== assistantId) return null;
  // ligada a uma conta: abre para essa conta em qualquer aparelho, e só para ela
  if (data.cliente_id) return data.cliente_id === clienteId ? (data as Conversa) : null;
  if (data.visitor_id !== visitorId) return null;
  return data as Conversa;
}

const estado = (c: Conversa) => ({
  conversation_id: c.id,
  numero: c.numero,
  status: c.status,
  assumido: !!c.assumido_em,
  assumido_nome: c.assumido_nome,
  ja_avaliou: c.nota != null,
  carrinho: Array.isArray(c.carrinho) ? c.carrinho : [],
});

/** O cliente vê a conversa e os avisos de agenda; avisos internos do sistema ficam só para a equipe. */
const paraOCliente = (m: { role: string; author_name?: string | null }) =>
  m.role !== 'system' || String(m.author_name ?? '').startsWith('evento:');

Deno.serve(vigiar('public-chat', async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  // WhatsApp, Instagram e Discord avisam neste mesmo endereço
  if (ehDoCanal(req)) return receberDoCanal(req);
  const bruto = await req.text().catch(() => '');
  // deno-lint-ignore no-explicit-any
  let body: any = {};
  try {
    body = JSON.parse(bruto || '{}');
  } catch {
    body = {};
  }
  // mensagem com "ao vivo": a tela recebe as etapas ("Vendo os horários…") enquanto ele trabalha e,
  // no fim, a mesma resposta de sempre (uma linha JSON por evento)
  if (body.ao_vivo === true && String(body.action ?? 'message') === 'message') {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const w = writable.getWriter();
    const enc = new TextEncoder();
    const escrever = (o: unknown) => w.write(enc.encode(`${JSON.stringify(o)}\n`)).catch(() => {});
    (async () => {
      let ultima = '';
      try {
        await escrever({ etapa: 'Pensando…' });
        const res = await etapasDoAtendimento.run((etapa) => {
          if (etapa === ultima) return;
          ultima = etapa;
          escrever({ etapa });
        }, () => tratar(req, body));
        // a resposta ao vivo sai sempre com 200: o erro de dentro também vai para o vigia
        if (res.status >= 500) avisarErro('public-chat', req, `respondeu ${res.status} (ao vivo).`);
        await escrever({ final: await res.json(), status: res.status });
      } catch (e) {
        console.error('[public-chat] ao vivo', e);
        avisarErro('public-chat', req, e);
        await escrever({ final: { error: 'Algo deu errado do nosso lado. Tente de novo em instantes.' }, status: 500 });
      } finally {
        await w.close().catch(() => {});
      }
    })();
    return new Response(readable, { headers: { ...corsHeaders, 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
  return await tratar(req, body);
}));

// deno-lint-ignore no-explicit-any
async function tratar(req: Request, body: any): Promise<Response> {
  try {
    const action = String(body.action ?? 'message');
    const visitorId = String(body.visitor_id ?? '').slice(0, 64);

    // ---- qual assistente ----
    const teste = body.teste === true;
    let assistant: (Assistant & { is_public: boolean; public_token: string; foto_url?: string | null }) | null = null;

    if (teste) {
      const user = await requireUser(req);
      const { data } = await admin.from('assistants').select('*').eq('id', String(body.assistant_id ?? '')).eq('owner_id', user.id).maybeSingle();
      assistant = data;
    } else {
      const token = String(body.token ?? '').trim();
      if (token.length < 10) throw new UserError('Link inválido.', 400);
      const { data } = await admin.from('assistants').select('*').eq('public_token', token).maybeSingle();
      // a política de privacidade continua no ar mesmo com o link desligado (a Meta confere o endereço)
      if (data && !data.is_public && action !== 'politica') throw new UserError('Este atendimento está desligado no momento.', 403);
      assistant = data;
    }
    if (!assistant) throw new UserError('Este link não existe ou foi trocado.', 404);
    const cfg = normalizeConfig(assistant.config);

    // assistente além do que o plano cobre (a conta desceu de plano): não atende
    if (action === 'info' || action === 'message') {
      const planoDono = planOf(await profileOf(assistant.owner_id));
      if (!(await assistenteNoPlano(admin, assistant.owner_id, assistant.id, planoDono))) {
        throw new UserError(
          teste
            ? `O plano ${planoDono.nome} cobre ${planoDono.assistentes} ${planoDono.assistentes === 1 ? 'assistente' : 'assistentes'}, e este passou do limite: ele não atende até você mudar de plano ou apagar outro.`
            : FORA_DO_PLANO,
          teste ? 402 : 403,
        );
      }
    }

    if (action === 'info') {
      return json({
        name: valueOf(cfg, 'nome_assistente') || assistant.name,
        negocio: valueOf(cfg, 'nome_negocio'),
        saudacao: valueOf(cfg, 'saudacao'),
        foto: assistant.foto_url ?? null,
        business_model: assistant.business_model,
        sugestoes: sugestoesIniciais(cfg, assistant.business_model ?? assistant.schema?.business_model ?? null),
        desafio: { agora: Date.now(), bits: BITS_DESAFIO },
        // assistente desligado no site: a tela avisa desde o começo que quem atende é a equipe
        ...(!teste && (assistant.meta as { site_sem_assistente?: boolean } | null)?.site_sem_assistente ? { so_equipe: true } : {}),
      });
    }

    // política de privacidade da empresa (página pública /c/:token/privacidade)
    if (action === 'politica') {
      const [{ data: dono }, { data: canais }] = await Promise.all([
        admin.from('profiles').select('company_name, full_name').eq('id', assistant.owner_id).maybeSingle(),
        admin.from('canais').select('tipo').eq('owner_id', assistant.owner_id),
      ]);
      const contatos = (cfg.collections.contatos ?? [])
        .map((c) => `${String(c.tipo ?? 'Contato').trim()}: ${String(c.valor ?? '').trim()}`)
        .filter((s) => s.length > 8)
        .slice(0, 4);
      const venda = valueOf(cfg, 'venda_no_chat');
      return json({
        empresa: valueOf(cfg, 'nome_negocio') || dono?.company_name || dono?.full_name || assistant.name,
        assistente: valueOf(cfg, 'nome_assistente') || assistant.name,
        contatos,
        canais: [...new Set((canais ?? []).map((c) => c.tipo))],
        vende: !!venda && !/^n[aã]o/i.test(venda),
        agenda: /^sim/i.test(valueOf(cfg, 'usar_agenda')),
      });
    }

    if (!visitorId) throw new UserError('Visitante não identificado.', 400);
    // visitante que entrou com a conta: pode abrir chamado e deixar recado
    const cliente = teste ? null : await userFrom(req);
    const clienteId = cliente?.id ?? null;

    if (action === 'history') {
      const c = await conversaDo(assistant.id, visitorId, clienteId, body.conversation_id);
      // conversa parada há mais de uma semana: o chat recomeça do zero. Menos quando a própria pessoa,
      // conectada, pediu para abrir aquela conversa em "Minhas conversas": aí o histórico sempre aparece.
      const pediuParaAbrir = body.abrir === true && !!c?.cliente_id && c.cliente_id === clienteId;
      if (!c || (!pediuParaAbrir && Date.now() - new Date(c.last_message_at).getTime() > 7 * 864e5)) return json({ messages: [] });
      const { data: msgs } = await admin
        .from('conversation_messages')
        .select('role, content, author_name, created_at')
        .eq('conversation_id', c.id)
        .in('role', ['user', 'assistant', 'agent', 'system'])
        // as 100 mais recentes (numa conversa longa, as novas é que importam), na ordem em que aconteceram
        .order('created_at', { ascending: false })
        .limit(100);
      return json({ ...estado(c), messages: (msgs ?? []).reverse().filter(paraOCliente) });
    }

    if (action === 'poll') {
      const c = await conversaDo(assistant.id, visitorId, clienteId, body.conversation_id);
      if (!c) return json({ messages: [] });
      let q = admin
        .from('conversation_messages')
        .select('role, content, author_name, created_at')
        .eq('conversation_id', c.id)
        // equipe, eventos e o assistente retomando a conversa depois do retorno da equipe
        .or('role.in.(agent,system),and(role.eq.assistant,author_name.eq.retorno)')
        .order('created_at', { ascending: true })
        .limit(30);
      if (body.desde) q = q.gt('created_at', String(body.desde));
      const { data: msgs } = await q;
      return json({ ...estado(c), messages: (msgs ?? []).filter(paraOCliente) });
    }

    if (action === 'carrinho') {
      // o cliente muda a quantidade ou tira um item; o preço continua o que o assistente pegou da tabela
      const c = await conversaDo(assistant.id, visitorId, clienteId, body.conversation_id);
      if (!c) throw new UserError('Conversa não encontrada.', 404);
      const atual = Array.isArray(c.carrinho) ? c.carrinho : [];
      const pedido = Array.isArray(body.itens) ? (body.itens as { produto?: unknown; quantidade?: unknown }[]) : [];
      const novo = atual
        .map((it) => {
          const mudou = pedido.find((p) => String(p?.produto ?? '') === it.produto);
          const q = mudou ? Math.max(0, Math.min(99, Math.floor(Number(mudou.quantidade) || 0))) : it.quantidade;
          return { ...it, quantidade: q, subtotal: Math.round(it.preco * q * 100) / 100 };
        })
        .filter((it) => it.quantidade > 0);
      await admin.from('conversations').update({ carrinho: novo }).eq('id', c.id);
      // fica na conversa (o cliente não vê; a equipe e o assistente veem) que foi ele que mudou
      const resumo = novo.length ? novo.map((it) => `${it.quantidade}x ${it.produto}`).join(', ') : 'carrinho vazio';
      await admin.from('conversation_messages').insert({ conversation_id: c.id, role: 'system', author_name: 'carrinho', content: `O cliente mudou o carrinho na tela: ${resumo}.` });
      return json({ ...estado({ ...c, carrinho: novo }) });
    }

    if (action === 'feedback') {
      const c = await conversaDo(assistant.id, visitorId, clienteId, body.conversation_id);
      const nota = Math.round(Number(body.nota));
      if (!c || !(nota >= 1 && nota <= 5)) throw new UserError('Avaliação inválida.');
      await admin.from('conversations').update({ nota, feedback_texto: String(body.texto ?? '').slice(0, 600) || null }).eq('id', c.id);
      return json({ ok: true });
    }

    if (action === 'encerrar') {
      const c = await conversaDo(assistant.id, visitorId, clienteId, body.conversation_id);
      if (!c) throw new UserError('Conversa não encontrada.', 404);
      await admin.from('conversations').update({ status: 'closed', fechado_em: new Date().toISOString(), encerrado_por: 'cliente' }).eq('id', c.id);
      return json({ ok: true, status: 'closed' });
    }

    if (action === 'reabrir') {
      const c = await conversaDo(assistant.id, visitorId, clienteId, body.conversation_id);
      if (!c) throw new UserError('Conversa não encontrada.', 404);
      // se já tinha ido para a equipe, volta para quem estava atendendo (ou para a fila, se ninguém tinha assumido)
      const { data: dono } = await admin.from('conversations').select('assumido_por').eq('id', c.id).maybeSingle();
      const status = !c.escalado_em ? 'bot' : dono?.assumido_por ? 'human' : 'waiting';
      await admin.from('conversations').update({ status, fechado_em: null, encerrado_por: null, nota: null, feedback_texto: null }).eq('id', c.id);
      if (c.escalado_em && !c.teste) {
        await alertar(admin, assistant.owner_id, {
          assistant_id: assistant.id, conversation_id: c.id, origem: 'sistema', chave: `reaberto:${c.id}:${Date.now()}`,
          assunto: `O cliente do atendimento ${String(c.numero ?? '').padStart(4, '0')} ainda precisa de ajuda`,
          detalhe: status === 'human'
            ? `Ele reabriu o atendimento, que voltou para ${c.assumido_nome || 'quem estava atendendo'}.`
            : 'Ele reabriu o atendimento, que voltou para a fila.',
        });
      }
      return json({ ok: true, status });
    }

    if (action !== 'message') throw new UserError(`Ação desconhecida: ${action}`);

    // ================= mensagem do visitante =================
    // número de cartão e CVV não ficam guardados nem vão para a IA
    const texto = semDadosDeCartao(String(body.content ?? '').trim().slice(0, MAX_CHARS));
    if (!texto) throw new UserError('Mensagem vazia.');

    const profile = await profileOf(assistant.owner_id);
    const plan = planOf(profile);
    const clienteInfo = cliente
      ? { id: cliente.id, email: cliente.email ?? null, nome: String(cliente.user_metadata?.full_name ?? cliente.user_metadata?.name ?? '') || null }
      : null;
    let c = await conversaDo(assistant.id, visitorId, clienteId, body.conversation_id);
    let recado = false;
    // assistente desligado no site (o dono atende por aqui agora) ou modo aprendiz: a equipe atende
    // e a IA não responde (o teste do painel continua respondendo)
    const metaSite = (assistant.meta ?? {}) as { site_sem_assistente?: boolean; aviso_sem_assistente?: string | null };
    const semAssistente = !teste && !!metaSite.site_sem_assistente;
    const aprendiz = !teste && (assistant.modo === 'aprendiz' || semAssistente);
    const motivoEquipe = semAssistente ? MOTIVO_DESLIGADO : MOTIVO_APRENDIZ;
    const avisoEquipe = semAssistente ? (String(metaSite.aviso_sem_assistente ?? '').trim() || AVISO_DESLIGADO) : COM_A_EQUIPE;
    let novaComAEquipe = false;
    const ipHash = c ? null : await hashDoIp(req);

    // em timeout ou banido nesta empresa: nem abre conversa nem chama a IA
    if (!teste) {
      const bloqueio = await bloqueioAtivo(admin, assistant.owner_id, { visitorId, ipHash: ipHash ?? c?.ip_hash, clienteId: cliente?.id });
      if (bloqueio) return json({ conversation_id: c?.id ?? null, status: c?.status ?? 'closed', message: textoDoBloqueio(bloqueio), modo: 'recado' });
    }

    if (!c) {
      if (!teste && !cliente) {
        if (!(await provaOk(assistant.public_token, visitorId, body.prova))) {
          return json({ error: 'Não consegui confirmar seu navegador. Recarregue a página e tente de novo.', desafio: true }, 400);
        }
        const dezMin = new Date(Date.now() - 10 * 60_000).toISOString();
        const { count: rajada } = await admin.from('conversations').select('id', { count: 'exact', head: true })
          .eq('assistant_id', assistant.id).eq('teste', false).is('cliente_id', null).gte('created_at', dezMin);
        if ((rajada ?? 0) >= RAJADA_ANONIMA) {
          return json({ conversation_id: null, status: 'bot', message: MUITA_PROCURA, modo: 'login', precisa_login: true });
        }
      }
      if (teste) {
        // o teste do painel não conta na cota, então tem limite próprio: só com o plano valendo e poucas conversas por dia
        if (trialExpirado(profile)) throw new UserError('O seu teste grátis terminou. Escolha um plano para continuar testando o assistente.', 402);
        const { count: testesHoje } = await admin.from('conversations').select('id', { count: 'exact', head: true })
          .eq('owner_id', assistant.owner_id).eq('teste', true).gte('created_at', new Date(Date.now() - 864e5).toISOString());
        if ((testesHoje ?? 0) >= TESTES_POR_DIA) throw new UserError(`Você já abriu ${TESTES_POR_DIA} conversas de teste hoje. Continue numa delas ou tente amanhã.`, 429);
      }
      if (!teste) {
        const umDia = new Date(Date.now() - 864e5).toISOString();
        const { count: hoje } = await admin.from('conversations').select('id', { count: 'exact', head: true })
          .eq('assistant_id', assistant.id).eq('visitor_id', visitorId).gte('created_at', umDia);
        if ((hoje ?? 0) >= 8) throw new UserError('Muitas conversas novas em pouco tempo. Continue na conversa que você já abriu.', 429);
        // o visitor_id vem do navegador e pode ser trocado; o IP (só o hash) segura quem abre conversa em massa
        if (ipHash) {
          const { count: doIp } = await admin.from('conversations').select('id', { count: 'exact', head: true })
            .eq('ip_hash', ipHash).gte('created_at', umDia);
          if ((doIp ?? 0) >= 20) throw new UserError('Muitas conversas novas a partir desta rede. Tente de novo mais tarde.', 429);
          // e para a mesma empresa, bem menos: ninguém de verdade abre mais que isso num dia
          const { count: doIpAqui } = await admin.from('conversations').select('id', { count: 'exact', head: true })
            .eq('ip_hash', ipHash).eq('owner_id', assistant.owner_id).gte('created_at', umDia);
          if ((doIpAqui ?? 0) >= CONVERSAS_REDE_DIA) throw new UserError('Você já abriu várias conversas hoje. Continue na conversa que você já abriu ou tente amanhã.', 429);
        }

        // modo aprendiz: quem atende é a equipe; sem login não entra na fila (seria a porta do spam)
        if (aprendiz && !cliente) {
          return json({ conversation_id: null, status: 'bot', message: `Por aqui quem atende é a nossa equipe. ${PEDE_LOGIN}`, modo: 'login', precisa_login: true });
        }
        const { atendimentos: mes } = aprendiz ? { atendimentos: 0 } : await usoDoMes(admin, assistant.owner_id);
        if (aprendiz) recado = false;
        else if (trialExpirado(profile)) recado = true;
        else if (mes >= plan.atendimentos) {
          // crédito avulso gasto de um em um no banco: dois atendimentos ao mesmo tempo não usam o mesmo
          const { data: gastou } = profile.creditos_extra > 0 ? await admin.rpc('helpy_gastar_credito', { p_dono: profile.id }) : { data: false };
          if (!gastou && !(await usarExtra(admin, profile, 'atendimento'))) recado = true;
        }
        if (!aprendiz) await avisarCotaDeAtendimentos(admin, assistant.owner_id, plan, mes, { semIa: recado, testeAcabou: trialExpirado(profile) });
        // sem login não vira recado na fila da equipe (seria a porta do spam)
        if (recado && !cliente) {
          return json({
            conversation_id: null,
            status: 'bot',
            message: 'O atendimento automático está indisponível no momento. Para deixar um recado para a equipe, entre com sua conta tocando em "Entrar", aqui embaixo.',
            modo: 'login',
            precisa_login: true,
          });
        }
      }

      // a mesma primeira mensagem chegando duas vezes ao mesmo tempo (clique duplo, internet que reenvia)
      // abria duas conversas, com duas respostas e dois atendimentos na conta: só a primeira abre
      if (!teste) {
        const quem = clienteId ?? visitorId;
        const { error: repetida } = await admin.from('canal_eventos').insert({ id: `nova:${assistant.id}:${quem}:${Math.floor(Date.now() / 20_000)}`.slice(0, 200) });
        if (repetida) {
          for (let i = 0; i < 8; i++) {
            const desde = new Date(Date.now() - 60_000).toISOString();
            let q = admin.from('conversations').select('id').eq('assistant_id', assistant.id).gte('created_at', desde).order('created_at', { ascending: false }).limit(1);
            q = clienteId ? q.eq('cliente_id', clienteId) : q.eq('visitor_id', visitorId);
            const { data: ja } = await q.maybeSingle();
            const existente = ja ? await conversaDo(assistant.id, visitorId, clienteId, ja.id) : null;
            if (existente) return json({ ...estado(existente), message: null, eventos: [], modo: 'bot', repetida: true });
            await new Promise((r) => setTimeout(r, 500));
          }
        }
      }

      const { data: nova, error } = await admin
        .from('conversations')
        .insert({
          assistant_id: assistant.id,
          owner_id: assistant.owner_id,
          visitor_id: visitorId,
          ip_hash: ipHash,
          teste,
          ...(clienteInfo ? { cliente_id: clienteInfo.id, cliente_email: clienteInfo.email, lead_nome: clienteInfo.nome, lead_contato: clienteInfo.email } : {}),
          ...(aprendiz
            ? { status: 'waiting', titulo: 'Atendimento', motivo: motivoEquipe, escalado_em: new Date().toISOString(), aprendiz: true }
            : recado
            ? { status: 'waiting', titulo: 'Recado', motivo: MOTIVO_RECADO, escalado_em: new Date().toISOString() }
            : {}),
        })
        .select('id, assistant_id, visitor_id, status, numero, assumido_nome, assumido_em, escalado_em, nota, teste, last_message_at')
        .single();
      if (error) throw error;
      c = nova as Conversa;
      novaComAEquipe = aprendiz;
    } else {
      const minuto = new Date(Date.now() - 60_000).toISOString();
      const { count: recentes } = await admin.from('conversation_messages').select('id', { count: 'exact', head: true })
        .eq('conversation_id', c.id).eq('role', 'user').gte('created_at', minuto);
      if ((recentes ?? 0) >= 12) throw new UserError('Muitas mensagens seguidas. Espere alguns segundos e envie de novo.', 429);
      if (teste) {
        const { count: testadas } = await admin.from('conversation_messages')
          .select('id, conversations!inner(owner_id, teste)', { count: 'exact', head: true })
          .eq('role', 'user').eq('conversations.owner_id', assistant.owner_id).eq('conversations.teste', true)
          .gte('created_at', new Date(Date.now() - 864e5).toISOString());
        if ((testadas ?? 0) >= MSGS_TESTE_POR_DIA) {
          throw new UserError(`Você já mandou ${MSGS_TESTE_POR_DIA} mensagens de teste nas últimas 24 horas. O teste volta amanhã; o atendimento dos clientes segue normal.`, 429);
        }
        const { count: noMes } = await admin.from('conversation_messages')
          .select('id, conversations!inner(owner_id, teste)', { count: 'exact', head: true })
          .eq('role', 'user').eq('conversations.owner_id', assistant.owner_id).eq('conversations.teste', true)
          .gte('created_at', new Date(Date.now() - 30 * 864e5).toISOString());
        if ((noMes ?? 0) >= MSGS_TESTE_POR_MES) {
          throw new UserError(`Você já mandou ${MSGS_TESTE_POR_MES} mensagens de teste nos últimos 30 dias. Para continuar testando, converse com o assistente pelo link público (conta como atendimento); o atendimento dos clientes segue normal.`, 429);
        }
      }
      // várias conversas abertas da mesma rede não somam mais que um teto de mensagens
      if (c.ip_hash && !teste) {
        const { count: daRede } = await admin.from('conversation_messages')
          .select('id, conversations!inner(ip_hash)', { count: 'exact', head: true })
          .eq('role', 'user').eq('conversations.ip_hash', c.ip_hash)
          .gte('created_at', new Date(Date.now() - 10 * 60_000).toISOString());
        if ((daRede ?? 0) >= MSGS_POR_REDE) throw new UserError('Muitas mensagens a partir desta rede. Espere alguns minutos e tente de novo.', 429);
        const { count: daRedeHoje } = await admin.from('conversation_messages')
          .select('id, conversations!inner(ip_hash, owner_id)', { count: 'exact', head: true })
          .eq('role', 'user').eq('conversations.ip_hash', c.ip_hash).eq('conversations.owner_id', assistant.owner_id)
          .gte('created_at', new Date(Date.now() - 864e5).toISOString());
        if ((daRedeHoje ?? 0) >= MSGS_REDE_DIA) throw new UserError('Você já mandou muitas mensagens hoje por aqui. Volte amanhã ou fale com a equipe pelos outros canais da empresa.', 429);
      }
      if (clienteInfo) {
        await admin.from('conversations').update({ cliente_id: clienteInfo.id, cliente_email: clienteInfo.email })
          .eq('id', c.id).is('cliente_id', null);
        // quem entrou na conta no meio da conversa passa a aparecer pelo nome no atendimento (não "Visitante")
        const nome = clienteInfo.nome
          || String((await admin.from('profiles').select('full_name').eq('id', clienteInfo.id).maybeSingle()).data?.full_name ?? '').trim() || null;
        if (nome) await admin.from('conversations').update({ lead_nome: nome }).eq('id', c.id).is('lead_nome', null);
        if (clienteInfo.email) await admin.from('conversations').update({ lead_contato: clienteInfo.email }).eq('id', c.id).is('lead_contato', null);
      }

      if (c.status === 'closed') {
        // escreveu numa conversa encerrada: reabre no lugar certo
        const status = c.escalado_em ? 'waiting' : 'bot';
        await admin.from('conversations').update({ status, fechado_em: null, encerrado_por: null }).eq('id', c.id);
        c.status = status;
      }
    }

    // a mesma mensagem chegando duas vezes em poucos segundos (clique duplo, reenvio da rede) era gravada e
    // respondida duas vezes, às vezes com respostas diferentes: só a primeira segue
    if (!teste) {
      let marca = 0;
      for (let i = 0; i < texto.length; i++) marca = (marca * 31 + texto.charCodeAt(i)) | 0;
      const { error: repetida } = await admin.from('canal_eventos').insert({ id: `msg:${c.id}:${marca}:${Math.floor(Date.now() / 15_000)}`.slice(0, 200) });
      if (repetida) return json({ ...estado(c), message: null, eventos: [], modo: c.status === 'bot' ? 'bot' : 'humano', repetida: true });
    }

    await admin.from('conversation_messages').insert({ conversation_id: c.id, role: 'user', content: texto });

    if (recado) {
      await admin.from('conversation_messages').insert({ conversation_id: c.id, role: 'system', content: RECADO });
      return json({ ...estado(c), message: RECADO, modo: 'recado' });
    }

    // conversa que estava com o assistente quando ele foi desligado (ou o modo aprendiz ligado): passa para a equipe
    if (aprendiz && c.status === 'bot') {
      await admin.from('conversations').update({
        status: 'waiting', titulo: 'Atendimento', motivo: motivoEquipe, escalado_em: new Date().toISOString(),
      }).eq('id', c.id);
      c.status = 'waiting';
      c.motivo = motivoEquipe;
      novaComAEquipe = true;
    }
    if (novaComAEquipe) {
      await admin.from('conversation_messages').insert({ conversation_id: c.id, role: 'system', content: avisoEquipe });
      return json({ ...estado(c), message: avisoEquipe, modo: 'recado' });
    }
    // o assistente foi religado no site: a conversa que esperava a equipe (e ninguém assumiu) volta para ele
    if (!aprendiz && c.status === 'waiting' && c.motivo === MOTIVO_DESLIGADO) {
      await admin.from('conversations').update({ status: 'bot', motivo: null, titulo: null, escalado_em: null }).eq('id', c.id);
      c.status = 'bot';
      c.motivo = null;
    }

    // a equipe assumiu: a IA sai de cena e não custa nada. Chamado aberto pelo assistente e ainda não assumido:
    // ele segue ajudando no que a ficha permite (antes ficava mudo até a equipe chegar, mesmo para pergunta simples).
    // Conversa parada por limite, recado, aprendiz ou uso à toa continua sem IA.
    const chamadoAberto = c.status === 'waiting' && !SEM_IA.includes(String(c.motivo ?? '')) && (c as { titulo?: string }).titulo !== 'Uso à toa';
    if (c.status === 'human' || (c.status === 'waiting' && !chamadoAberto)) {
      return json({ ...estado(c), message: null, modo: 'humano' });
    }

    // conversa do modo aprendiz que a equipe devolveu ao assistente: a partir daqui é atendimento
    // da IA e entra na cota como qualquer outro (o banco soma ao desmarcar)
    if (!teste && !aprendiz && c.aprendiz) {
      await admin.from('conversations').update({ aprendiz: false }).eq('id', c.id);
      c.aprendiz = false;
      if (!(await recadoPodeSeguir(admin, c.id, profile, plan))) {
        await admin.from('conversation_messages').insert({ conversation_id: c.id, role: 'system', content: RECADO });
        return json({ ...estado(c), status: 'waiting', message: RECADO, modo: 'recado' });
      }
    }

    // recado que a equipe devolveu ao assistente: só responde se a conta cobrir este atendimento
    if (!teste && c.motivo === MOTIVO_RECADO && !(await recadoPodeSeguir(admin, c.id, profile, plan))) {
      await admin.from('conversation_messages').insert({ conversation_id: c.id, role: 'system', content: RECADO });
      return json({ ...estado(c), status: 'waiting', message: RECADO, modo: 'recado' });
    }

    // teto por atendimento: passa para a equipe em vez de girar
    const { count: doVisitante } = await admin.from('conversation_messages').select('id', { count: 'exact', head: true })
      .eq('conversation_id', c.id).eq('role', 'user');
    if ((doVisitante ?? 0) > limitePorConversa(plan, profile)) {
      // no meio de uma compra (carrinho ou pedido em aberto) a conversa não fecha: a equipe termina com a pessoa
      let comprando = Array.isArray(c.carrinho) && c.carrinho.length > 0;
      if (!comprando && !cliente && !teste) {
        const { count: abertos } = await admin.from('pedidos').select('id', { count: 'exact', head: true })
          .eq('conversation_id', c.id).in('status', ['anotado', 'aguardando']);
        comprando = (abertos ?? 0) > 0;
      }
      if (!cliente && !teste && !comprando) {
        // sem login a conversa longa termina aqui, em vez de virar chamado
        await admin.from('conversations').update({ status: 'closed', fechado_em: new Date().toISOString(), encerrado_por: 'assistente' }).eq('id', c.id);
        const fimTexto = `Nossa conversa chegou ao limite por aqui. ${PEDE_LOGIN}`;
        await admin.from('conversation_messages').insert({ conversation_id: c.id, role: 'assistant', content: fimTexto });
        return json({ ...estado(c), status: 'closed', message: fimTexto, modo: 'login', precisa_login: true });
      }
      await admin.from('conversations').update({
        status: 'waiting', titulo: 'Conversa longa', motivo: 'Passou do limite de mensagens por atendimento.', escalado_em: new Date().toISOString(),
      }).eq('id', c.id);
      const aviso = 'Nossa conversa já está longa, então vou passar para alguém da equipe continuar daqui. Pode deixar seu contato que respondemos por aqui mesmo.';
      await admin.from('conversation_messages').insert({ conversation_id: c.id, role: 'assistant', content: aviso });
      return json({ ...estado(c), status: 'waiting', message: aviso, modo: 'humano' });
    }

    // total de mensagens do mês, somando todas as conversas: passou do plano, a equipe assume
    if (!teste) {
      const n = (await usoDoMes(admin, assistant.owner_id)).mensagens;
      // passou do plano: o uso extra cobre esta mensagem, se estiver ligado e couber no limite
      const acabou = n > plan.mensagens && !(await usarExtra(admin, profile, 'mensagem'));
      await avisarCotaDeMensagens(admin, assistant.owner_id, plan, n, acabou);
      if (acabou) {
        if (!cliente) {
          await admin.from('conversations').update({ status: 'closed', fechado_em: new Date().toISOString(), encerrado_por: 'assistente' }).eq('id', c.id);
          const fimTexto = `O atendimento automático está indisponível no momento. ${PEDE_LOGIN}`;
          await admin.from('conversation_messages').insert({ conversation_id: c.id, role: 'assistant', content: fimTexto });
          return json({ ...estado(c), status: 'closed', message: fimTexto, modo: 'login', precisa_login: true });
        }
        await admin.from('conversations').update({
          status: 'waiting', titulo: c.escalado_em ? undefined : 'Recado', motivo: 'As mensagens do mês do plano acabaram.', escalado_em: new Date().toISOString(),
        }).eq('id', c.id);
        await admin.from('conversation_messages').insert({ conversation_id: c.id, role: 'system', content: RECADO });
        return json({ ...estado(c), status: 'waiting', message: RECADO, modo: 'recado' });
      }
    }

    const { data: ultimas, count: totalMsgs } = await admin
      .from('conversation_messages')
      .select('role, content, author_name', { count: 'exact' })
      .eq('conversation_id', c.id)
      .or('role.in.(user,assistant,agent),and(role.eq.system,author_name.eq.carrinho)')
      .order('created_at', { ascending: false })
      .limit(46);
    // janela em blocos (ver janelaAlinhada): o histórico continua saindo do cache nas conversas longas
    const brutas = janelaAlinhada((ultimas ?? []).slice().reverse(), totalMsgs ?? (ultimas ?? []).length, 30).reverse();
    // mudança no carrinho pela tela: vira um recado no começo da mensagem seguinte do cliente
    // (só a última mudança antes de cada mensagem vale)
    const hist: { role: string; content: string }[] = [];
    let nota: string | null = null;
    for (const m of (brutas ?? []).slice().reverse()) {
      if (m.role === 'system') {
        nota = m.content;
        continue;
      }
      hist.push(m.role === 'user' && nota ? { role: 'user', content: `[${nota}]\n${m.content}` } : { role: m.role, content: m.content });
      if (m.role === 'user') nota = null;
    }
    hist.reverse();

    let resposta: string;
    const sinais: { pedirLogin?: boolean; motivoLogin?: string } = {};
    const inicioRodada = new Date().toISOString();
    try {
      // o plano decide o que dos chamados vale, não importa o que está no documento
      const cfgDoPlano = structuredClone(cfg);
      if (!plan.chamados) cfgDoPlano.fields.chamados_ativos = { value: 'Não, ele resolve sozinho', status: 'confirmado' };
      if (!plan.chamadosAvancados) {
        delete cfgDoPlano.fields.codigo_chamado;
        delete cfgDoPlano.fields.nunca_chamar_humano;
      }
      const r = await responder(
        {
          db: admin,
          assistant: { ...assistant, config: cfgDoPlano },
          conversationId: c.id,
          maxTicketsAbertos: plan.ticketsAbertos,
          integracoes: plan.integracoes,
          vendaInteligente: plan.vendaInteligente,
          chamadoAberto: c.status === 'waiting',
          cliente: clienteInfo,
          teste,
          sinais,
        },
        (hist ?? []).reverse(),
      );
      resposta = r.texto;
      await logUsage(admin, assistant.owner_id, assistant.id, teste ? 'teste' : 'atendimento', r.model, r.usage);
    } catch (e) {
      console.error('[public-chat] IA falhou:', e);
      throw new UserError('Não consegui responder agora. Pode mandar de novo?', 502);
    }

    // avisos que as ferramentas deixaram nesta rodada (horário marcado, remarcado, cancelado)
    const { data: eventos } = await admin
      .from('conversation_messages')
      .select('role, content, author_name, created_at')
      .eq('conversation_id', c.id)
      .eq('role', 'system')
      .like('author_name', 'evento:%')
      .gte('created_at', inicioRodada)
      .order('created_at');
    // a equipe assumiu (ou respondeu) enquanto o assistente pensava: quem fala agora é ela, a resposta dele não sai
    if (c.status === 'waiting') {
      const agora = (await conversaDo(assistant.id, visitorId, clienteId, c.id)) ?? c;
      const { count: daEquipe } = await admin.from('conversation_messages').select('id', { count: 'exact', head: true })
        .eq('conversation_id', c.id).eq('role', 'agent').gte('created_at', inicioRodada);
      if (agora.status === 'human' || (daEquipe ?? 0) > 0) return json({ ...estado(agora), message: null, eventos: eventos ?? [], modo: 'humano' });
    }
    await admin.from('conversation_messages').insert({ conversation_id: c.id, role: 'assistant', content: resposta });
    const atual = (await conversaDo(assistant.id, visitorId, clienteId, c.id)) ?? c;
    return json({
      ...estado(atual),
      message: resposta,
      eventos: eventos ?? [],
      modo: atual.status === 'bot' || atual.status === 'closed' ? 'bot' : 'humano',
      precisa_login: sinais.pedirLogin === true,
      motivo_login: sinais.motivoLogin ?? null,
    });
  } catch (err) {
    if (err instanceof UserError) return json({ error: err.message }, err.status);
    console.error('[public-chat]', err);
    return json({ error: 'Algo deu errado do nosso lado. Tente de novo em instantes.' }, 500);
  }
}
