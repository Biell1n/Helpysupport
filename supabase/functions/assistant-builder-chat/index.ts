// ============================================================
// assistant-builder-chat
//
// Monta o assistente. A tela manda uma "action":
//   load       → abre (ou cria) o rascunho do usuário
//   message    → conversa com a IA, que preenche o documento por ferramentas
//   set_model  → define o modelo de negócio sem IA (modo formulário)
//   add_field  → cria um campo à mão
//   finalize   → publica: cria ou atualiza o assistente
//   reset      → descarta o rascunho e começa de novo
//   undo       → volta o documento para a versão anterior
//   remove_material → tira um documento anexado
//   share      → liga/desliga ou troca o link público
//
// O que o usuário digita direto no formulário não passa por aqui: a tela
// grava builder_sessions.config (RLS garante o dono).
//
// Herança do builder do Horizons (v34): núcleo universal + modelo de
// negócio, catálogo sob medida, fila de assuntos que não repete pergunta,
// filtro de "Consultar", oferta de levar a lista para uma tabela.
// O que mudou: a IA grava por ferramentas e recebe de volta, em cada
// resultado, o que ficou gravado e o próximo assunto. Não precisa mais de
// uma segunda chamada para "extrair" nem de rede de resgate.
// ============================================================

import type Anthropic from 'npm:@anthropic-ai/sdk@^0.131.0';
import { chaveDoDossie, escreverDossie } from '../_shared/dossie.ts';
import { corsHeaders, json, UserError } from '../_shared/cors.ts';
import { admin, configLigada, profileOf, requireUser, exigirTermos } from '../_shared/db.ts';
import { precosPorOpcao, vendeOnline } from '../_shared/pedidos.ts';
import { addUsage, anthropic, emptyUsage, logUsage, MODELS, textOf } from '../_shared/ai.ts';
import { inicioDoMes, planOf, trialExpirado } from '../_shared/plans.ts';
import { colunasDe, lerAbas, registrosDe } from '../_shared/planilha.ts';
import { retomarComRetorno } from '../_shared/canal-atender.ts';
import { jaVista } from '../_shared/canais.ts';
import {
  allCollections, allFields, buildSchema, camposDoRamo, DO_RAMO, type CollectionDef, computeState, type Config, describeConfig,
  EMPTY_CONFIG, type FieldDef, hardenCollection, limpo, type Material, type MensagemBuilder, type Meta, missingCritical,
  type Modelo, MODELOS, normalizeConfig, normalizeMeta, PRICE_RE, type Schema, semNoItem, slug, valueOf, VENDA_ANOTA, VENDA_NAO, VENDA_SIM, VENDA_INTELIGENTE, VENDE,
} from '../_shared/schema.ts';
import { vigiar } from '../_shared/vigia.ts';

type Versao = { em: string; config: Config; meta: Meta };

type Session = {
  id: string;
  owner_id: string;
  assistant_id: string | null;
  config: Config;
  meta: Meta;
  schema: Schema;
  messages: MensagemBuilder[];
  historico: Versao[];
  /** true quando o desfazer mexeu no histórico (o banco não deve criar versão) */
  historicoMexido?: boolean;
  /** desfazer voltou a agenda: o que gravar de novo em agenda_config (null = desligar) */
  agendaVolta?: Record<string, unknown> | null;
};

/** Arquivo que veio junto da mensagem. */
type Anexo = { nome: string; tipo: string; dados: string };

const TIPOS_ANEXO = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'text/plain', 'text/csv', 'text/markdown'];
const MAX_ANEXOS = 4;
const MAX_ANEXO_B64 = 14_000_000; // ~10 MB por arquivo (conversa do WhatsApp maior chega já cortada pelo navegador)
const MAX_MENSAGEM_B64 = 28_000_000; // ~20 MB somando os arquivos de uma mensagem
// Limite saudável: um documento normal de empresa (catálogo, cardápio, regulamento, apostila) entra inteiro.
// PDF até 100 páginas (o máximo que a IA lê de um arquivo), lido em partes de 10 páginas ao mesmo tempo.
const MAX_MATERIAL = 400_000; // caracteres guardados por documento (~130 páginas de texto corrido)
const MAX_MATERIAIS = 10;
const MAX_MATERIAIS_TOTAL = 1_200_000; // caracteres somando todos os materiais do assistente
const MAX_PAGINAS_PDF = 100;
const PAGINAS_POR_PARTE = 5;
const MAX_LEITURA_CRIADOR = 300_000; // o que o criador lê de uma vez de um arquivo (o resto fica guardado e o assistente consulta)

const token = () => crypto.randomUUID().replace(/-/g, '').slice(0, 16);
const SECOES_QUE_CRESCEM = ['assistente', 'conhecimento', 'operacao', 'escalonamento', 'catalogo'];
const DESCANSO_TURNOS = 3;
const TENTATIVAS_MAX = 3;

// ------------------------------------------------------------
// Rascunho
// ------------------------------------------------------------

function hydrate(row: Record<string, unknown>): Session {
  const config = normalizeConfig(row.config as Config);
  const meta = normalizeMeta(row.meta as Meta);
  return {
    ...(row as unknown as Session),
    config,
    meta,
    schema: buildSchema(meta, config),
    messages: Array.isArray(row.messages) ? (row.messages as Session['messages']) : [],
    historico: Array.isArray(row.historico) ? (row.historico as Versao[]) : [],
  };
}

async function loadSession(ownerId: string, assistantId: string | null): Promise<Session> {
  let q = admin.from('builder_sessions').select('*').eq('owner_id', ownerId).eq('status', 'active');
  q = assistantId ? q.eq('assistant_id', assistantId) : q.is('assistant_id', null);
  const { data } = await q.order('updated_at', { ascending: false }).limit(1).maybeSingle();
  return data ? hydrate(data) : createSession(ownerId, assistantId);
}

async function createSession(ownerId: string, assistantId: string | null): Promise<Session> {
  let config = structuredClone(EMPTY_CONFIG);
  let meta = normalizeMeta(null);
  let messages: MensagemBuilder[] = [];

  if (assistantId) {
    const { data: a } = await admin
      .from('assistants')
      .select('config, meta')
      .eq('id', assistantId)
      .eq('owner_id', ownerId)
      .maybeSingle();
    if (!a) throw new UserError('Assistente não encontrado.', 404);
    config = normalizeConfig(a.config);
    meta = normalizeMeta(a.meta);
    // editar um assistente retoma a conversa em que ele foi montado
    messages = Array.isArray(meta.conversa) ? meta.conversa.slice(-80) : [];
  }

  const schema = buildSchema(meta, config);
  const { data, error } = await admin
    .from('builder_sessions')
    .insert({ owner_id: ownerId, assistant_id: assistantId, config, meta, schema, messages })
    .select('*')
    .single();
  if (error) throw error;
  return hydrate(data);
}

async function saveSession(s: Session) {
  s.schema = buildSchema(s.meta, s.config);
  const { data, error } = await admin
    .from('builder_sessions')
    .update({
      config: s.config,
      meta: s.meta,
      schema: s.schema,
      messages: s.messages.slice(-80),
      business_type: s.meta.ramo,
      ...(s.historicoMexido ? { historico: s.historico } : {}),
    })
    .eq('id', s.id)
    .select('historico')
    .single();
  if (error) throw error;
  // o banco pode ter acabado de guardar a versão anterior
  if (Array.isArray(data?.historico)) s.historico = data.historico as Versao[];
  s.historicoMexido = false;
}

const sessionPayload = (s: Session) => ({
  session_id: s.id,
  business_type: s.meta.ramo,
  business_model: s.meta.business_model,
  schema: s.schema,
  config: s.config,
  materiais: (s.meta.materiais ?? []).map((m) => ({ id: m.id, nome: m.nome, tipo: m.tipo, caracteres: m.texto.length })),
  listas_em_tabela: s.meta.listas_em_tabela ?? {},
  desfazer: s.historico.length,
});

/** Volta o documento para versões anteriores. Devolve quantas voltou. */
type ComAgenda = { agenda_espelho?: Record<string, unknown>; agenda_original?: Record<string, unknown> | null };
function desfazer(s: Session, passos = 1): number {
  // a agenda mora numa tabela própria: guarda como ela estava para gravar de volta depois
  const agendaAntes = (s.meta as ComAgenda).agenda_espelho;
  const agendaOriginal = (s.meta as ComAgenda).agenda_original;
  let n = 0;
  while (n < Math.max(1, Math.min(5, passos)) && s.historico.length) {
    const v = s.historico.shift()!;
    const metaVelha = normalizeMeta(v.meta);
    s.config = normalizeConfig(v.config);
    // o que é da conversa continua andando; o documento volta
    // os materiais de apoio (arquivos anexados) continuam: a versão guardada não leva o texto deles
    s.meta = { ...metaVelha, materiais: s.meta.materiais, turno: s.meta.turno, ask_counts: s.meta.ask_counts, ask_turnos: s.meta.ask_turnos, conversa: s.meta.conversa };
    n++;
  }
  if (n) {
    s.historicoMexido = true;
    s.schema = buildSchema(s.meta, s.config);
    const agendaDepois = (s.meta as ComAgenda).agenda_espelho;
    if (agendaOriginal !== undefined) (s.meta as ComAgenda).agenda_original = agendaOriginal;
    if (JSON.stringify(agendaAntes ?? null) !== JSON.stringify(agendaDepois ?? null)) {
      s.agendaVolta = agendaDepois ?? (agendaOriginal === undefined ? undefined : agendaOriginal);
    }
  }
  return n;
}

/** Depois de desfazer: a agenda volta a ser como era naquela versão do documento. */
async function restaurarAgenda(s: Session) {
  if (s.agendaVolta === undefined) return;
  const volta = s.agendaVolta;
  s.agendaVolta = undefined;
  await admin.from('agenda_config').upsert(volta ? { ...volta, owner_id: s.owner_id } : { owner_id: s.owner_id, ativa: false });
}

// anotação que alguém deixou na planilha para resolver depois
const PENDENTE = /(a|precisa[m]? ser|serão|ser[aã]o|ainda n[aã]o)\s+(confirmad|definid|informad|verificad)|a confirmar|a definir|sob consulta|consultar dispon|em defini[cç][aã]o/i;

/**
 * Lê as tabelas do assistente atrás de anotações pendentes ("tons precisam ser
 * confirmados"). Sem IA: só procura o padrão e junta por anotação.
 */
async function pendenciasDasTabelas(s: Session): Promise<{ nota: string; produtos: string[] }[]> {
  const ids = new Set((s.meta.tabelas_criadas ?? []).filter((x) => typeof x === 'string'));
  // as ligadas ao assistente e as tabelas da conta saem juntas (antes eram duas idas ao banco em fila)
  const [ligadas, daConta] = await Promise.all([
    s.assistant_id ? admin.from('assistente_tabelas').select('tabela_id').eq('assistant_id', s.assistant_id) : Promise.resolve({ data: [] as { tabela_id: string }[] }),
    admin.from('tabelas').select('id').eq('owner_id', s.owner_id),
  ]);
  for (const t of ligadas.data ?? []) ids.add(t.tabela_id);
  // só as desta conta: a lista mora na sessão, que o navegador consegue editar
  const minhas = new Set((daConta.data ?? []).map((t) => t.id));
  for (const id of [...ids]) if (!minhas.has(id)) ids.delete(id);
  if (!ids.size) return [];
  const [{ data: cols }, { data: linhas }] = await Promise.all([
    admin.from('tabela_colunas').select('tabela_id, chave, ordem').in('tabela_id', [...ids]),
    admin.from('tabela_linhas').select('tabela_id, dados').in('tabela_id', [...ids]).limit(1000),
  ]);
  const nomeDe = (tid: string, dados: Record<string, string>) => {
    const ord = (cols ?? []).filter((c) => c.tabela_id === tid).sort((a, b) => a.ordem - b.ordem);
    // o nome do produto costuma ser a primeira coluna de texto que não é código
    for (const c of ord) {
      const v = String(dados?.[c.chave] ?? '').trim();
      if (v && !/^[A-Z0-9-]{3,}$/.test(v) && v.length < 80) return v;
    }
    return '';
  };
  const porNota = new Map<string, string[]>();
  for (const l of linhas ?? []) {
    for (const v of Object.values((l.dados ?? {}) as Record<string, string>)) {
      const texto = String(v ?? '').trim();
      if (texto.length > 160 || !PENDENTE.test(texto)) continue;
      const lista = porNota.get(texto) ?? [];
      const nome = nomeDe(l.tabela_id, l.dados as Record<string, string>);
      if (nome && !lista.includes(nome)) lista.push(nome);
      porNota.set(texto, lista);
    }
  }
  return [...porNota.entries()].slice(0, 5).map(([nota, produtos]) => ({ nota, produtos: produtos.slice(0, 8) }));
}

/** Só a conversa de verdade (sem os avisos de desfazer). */
function conversaDe(msgs: MensagemBuilder[]) {
  return msgs.filter((m) => m.role === 'user' || m.role === 'assistant');
}

/** Em uma frase, o que mudou no documento depois de desfazer. */
function oQueVoltou(antes: { config: Config; schema: Schema }, depois: Session, tabelas: string[]): string {
  const rotulo = new Map<string, string>();
  for (const f of [...allFields(antes.schema), ...allFields(depois.schema)]) rotulo.set(f.key, f.label);
  for (const c of [...allCollections(antes.schema), ...allCollections(depois.schema)]) rotulo.set(c.key, c.label);
  const mudou: string[] = [];
  const chaves = new Set([...Object.keys(antes.config.fields ?? {}), ...Object.keys(depois.config.fields ?? {})]);
  for (const k of chaves) {
    if (JSON.stringify(antes.config.fields?.[k] ?? null) !== JSON.stringify(depois.config.fields?.[k] ?? null)) mudou.push(rotulo.get(k) ?? k);
  }
  const listas = new Set([...Object.keys(antes.config.collections ?? {}), ...Object.keys(depois.config.collections ?? {})]);
  for (const k of listas) {
    if (JSON.stringify(antes.config.collections?.[k] ?? []) !== JSON.stringify(depois.config.collections?.[k] ?? [])) mudou.push(rotulo.get(k) ?? k);
  }
  const partes: string[] = [];
  if (mudou.length) partes.push(`Voltou como estava: ${mudou.slice(0, 6).join(', ')}${mudou.length > 6 ? ` e mais ${mudou.length - 6}` : ''}.`);
  if (tabelas.length) partes.push(`Apaguei de Dados ${tabelas.length === 1 ? 'a tabela' : 'as tabelas'} ${tabelas.map((t) => `"${t}"`).join(', ')}, ${tabelas.length === 1 ? 'criada' : 'criadas'} nesse trecho.`);
  return partes.join(' ') || 'Nada visível mudou no documento.';
}

/** Tabelas que o montador criou no trecho desfeito saem de Dados junto. */
async function apagarTabelasDesfeitas(dono: string, antes: Meta, depois: Meta): Promise<string[]> {
  const ficam = new Set(depois.tabelas_criadas ?? []);
  const sair = (antes.tabelas_criadas ?? []).filter((id) => typeof id === 'string' && !ficam.has(id));
  if (!sair.length) return [];
  const { data } = await admin.from('tabelas').delete().eq('owner_id', dono).in('id', sair).select('nome');
  return (data ?? []).map((t: { nome: string }) => t.nome);
}

async function publicInfo(assistantId: string | null) {
  if (!assistantId) return null;
  const { data } = await admin.from('assistants').select('public_token, is_public, name').eq('id', assistantId).maybeSingle();
  return data ? { token: data.public_token, is_public: data.is_public, name: data.name } : null;
}

async function planInfo(ownerId: string) {
  const profile = await profileOf(ownerId);
  const plan = planOf(profile);
  // cada mensagem do criador conta pelo que custou: US$ 0,03 vale uma (média medida ≈ US$ 0,022)
  const { data: usos } = await admin
    .from('usage_events')
    .select('cost_usd')
    .eq('owner_id', ownerId)
    .eq('kind', 'builder')
    .gte('created_at', inicioDoMes())
    .limit(5000);
  const custo = (usos ?? []).reduce((t, u) => t + Number(u.cost_usd || 0), 0);
  const count = Math.max(usos?.length ?? 0, Math.ceil(custo / 0.03));
  return {
    plan,
    payload: {
      id: plan.id,
      nome: plan.nome,
      builderIA: plan.builderIA && !trialExpirado(profile),
      vendaInteligente: plan.vendaInteligente,
      builderRestantes: Math.max(0, plan.builderMsgs - (count ?? 0)),
      expirado: trialExpirado(profile),
    },
  };
}

// ------------------------------------------------------------
// Fila de assuntos
//
// Recusar e mudar de assunto são coisas diferentes. Recusou → dispensado
// para sempre. Mudou de assunto → a pergunta descansa alguns turnos e
// volta. Só desiste depois de TENTATIVAS_MAX.
// ------------------------------------------------------------

type Goal = { key: string | null; text: string; extras?: { key: string; text: string }[] };

/** Ajuste fino com padrão sensato: o construtor não puxa estes assuntos (o dono muda na ficha ou pedindo). */
const AJUSTE_FINO = new Set(['codigo_chamado', 'agenda_registrar', 'agenda_quem']);

/** Até quantos assuntos curtos vão juntos numa resposta. */
const MAX_POR_VEZ = 2;
/** Assuntos que pedem resposta pensada: vão sempre sozinhos. */
const PENSADOS = new Set([
  'descricao_negocio', 'tom_de_voz', 'regras', 'quando_chamar_humano', 'nunca_chamar_humano',
  'saudacao', 'metodo_ensino', 'assuntos_cobertos', 'codigo_chamado',
]);

function nextGoal(s: Session): Goal {
  const { meta, schema, config } = s;
  const bruto = computeState(schema, config);
  const semAjuste = (ks: string[]) => ks.filter((k) => !AJUSTE_FINO.has(k));
  const state = { ...bruto, missing: { ...bruto.missing, important: semAjuste(bruto.missing.important), optional: semAjuste(bruto.missing.optional) } };
  const asks = meta.ask_counts;
  const turnos = meta.ask_turnos;

  const escolher = (chaves: string[], forcar = false): string | null => {
    const vivos = chaves.filter((k) => (asks[k] ?? 0) < TENTATIVAS_MAX);
    if (!vivos.length) return null;
    const descansados = vivos.filter((k) => meta.turno - (turnos[k] ?? -99) >= DESCANSO_TURNOS);
    if (descansados.length) {
      return descansados.sort((a, b) => (asks[a] ?? 0) - (asks[b] ?? 0) || (turnos[a] ?? 0) - (turnos[b] ?? 0))[0];
    }
    return forcar ? vivos.sort((a, b) => (turnos[a] ?? 0) - (turnos[b] ?? 0))[0] : null;
  };

  const F = (k: string) => allFields(schema).find((x) => x.key === k);
  const C = (k: string) => allCollections(schema).find((x) => x.key === k);
  const label = (k: string) => F(k)?.label ?? C(k)?.label ?? k;
  // Só o assunto, nunca a frase pronta: frase pronta vira formulário.
  const desc = (k: string) => {
    const f = F(k);
    if (f) return `${f.label}${f.hint ? ` (para você entender: ${f.hint})` : ''}`;
    const c = C(k);
    return c ? `a lista de ${c.label}` : k;
  };
  const insist = (k: string) =>
    (asks[k] ?? 0) >= 2
      ? ' Você já perguntou isto antes sem resposta clara. Reformule do zero, dê um exemplo de resposta possível e diga em meia frase por que precisa disso.'
      : '';

  if (!meta.business_model) {
    return { key: 'negocio', text: 'Descobrir o que o negócio faz e o que oferece, para escolher o modelo de negócio com definir_negocio.' };
  }

  // Assunto curto (campo de resposta rápida, não lista nem texto longo) pode
  // ir junto com outros curtos, de preferência da mesma seção. Se a pessoa
  // vem respondendo só um dos agrupados, volta a ser uma pergunta por vez.
  const curto = (k: string) => {
    const f = F(k);
    if (!f || C(k) || PENSADOS.has(k)) return false;
    // depende de outra resposta que ainda não veio (ex.: horário da equipe só se houver chamados)
    return !f.depende || !!valueOf(config, f.depende.campo);
  };
  const secaoDe = (k: string) => schema.sections.find((sec) => sec.fields.some((f) => f.key === k))?.key;
  const agrupar = (k: string, base: Goal): Goal => {
    if (!curto(k) || (meta.grupos_ignorados ?? 0) >= 2) return base;
    const candidatos = [...state.missing.critical, ...state.missing.important, ...state.missing.optional]
      .filter((x, i, arr) => x !== k && arr.indexOf(x) === i && curto(x))
      .filter((x) => (asks[x] ?? 0) < TENTATIVAS_MAX && meta.turno - (turnos[x] ?? -99) >= DESCANSO_TURNOS);
    const sec = secaoDe(k);
    candidatos.sort((a, b) => Number(secaoDe(b) === sec) - Number(secaoDe(a) === sec));
    const extras = candidatos.slice(0, MAX_POR_VEZ - 1).map((x) => ({ key: x, text: desc(x) }));
    return extras.length ? { ...base, extras } : base;
  };

  const kCrit = escolher(state.missing.critical, true);
  if (kCrit) return agrupar(kCrit, { key: kCrit, text: `${desc(kCrit)}. É obrigatório.${insist(kCrit)}` });

  // itens com dado faltando — em lote quando são muitos iguais
  const porLista = new Map<string, typeof state.incomplete>();
  for (const it of state.incomplete) porLista.set(it.collection, [...(porLista.get(it.collection) ?? []), it]);
  for (const [col, itens] of porLista) {
    const k = `${col}:itens`;
    if (!escolher([k])) continue;
    const campos = [...new Set(itens.flatMap((i) => i.fields))].join(', ');
    return itens.length >= 3
      ? {
        key: k,
        text: `Falta ${campos} em ${itens.length} itens de ${itens[0].label}: ${itens.slice(0, 12).map((i) => i.item).join(', ')}. Pergunte de UMA VEZ, listando os itens. Diga que dá para responder tudo numa mensagem, ou dizer se vale o mesmo valor para todos (aí use preencher_em_todos).`,
      }
      : { key: k, text: `Os dados que faltam do item "${itens[0].item}" em ${itens[0].label}: ${itens[0].fields.join(', ')}. Cite o item pelo nome.` };
  }

  // lista crescendo: é hora de oferecer a tabela
  if (!meta.tabela_oferecida && !meta.tabela_recusada) {
    const vendeCoisa = meta.business_model === 'produto' || meta.business_model === 'assinatura';
    const teto = vendeCoisa ? 3 : 8;
    const c = allCollections(schema).find(
      (x) => !['contatos', 'faq'].includes(x.key) && (config.collections[x.key]?.length ?? 0) >= teto,
    );
    if (c) {
      return {
        key: 'tabela',
        text: `A pessoa já listou ${config.collections[c.key].length} itens em ${c.label}. Ofereça levar essa lista para uma tabela em Dados (ferramenta mover_para_tabela, lista "${c.key}"). Explique o ganho concreto, nunca o nome do recurso:${vendeCoisa ? '\n- dá para ter coluna de estoque: o assistente responde "temos 3" em vez de "consulte"' : ''}
- ela atualiza preço e item na hora, sem refazer nada aqui
- dá para colar a planilha inteira de uma vez
- o que já foi listado vai junto
É oferta: se disser não, siga e nunca mais toque no assunto (ferramenta recusar_tabela).`,
      };
    }
  }

  // a planilha tem anotações do tipo "tons a confirmar": resolver na montagem, não com o cliente
  const pend = meta.pendencias_tabela ?? [];
  if (pend.length && (asks.pendencias ?? 0) < 2) {
    return {
      key: 'pendencias',
      text: `Na tabela de produtos há anotações pendentes que o assistente acabaria repetindo para o cliente:
${pend.map((p) => `- "${p.nota}"${p.produtos.length ? ` (em ${p.produtos.slice(0, 4).join(', ')}${p.produtos.length > 4 ? '…' : ''})` : ''}`).join('\n')}
Pergunte a informação certa (ex.: quais opções existem de cada produto) para o assistente vender sem precisar confirmar. Grave a resposta no campo que couber (as opções de cada produto, como tamanho, cor ou sabor, vão em variacoes) e diga que, se preferir, ela pode apagar a anotação da tabela em Dados. Se ela disser que não tem a informação, grave isso e siga.${insist('pendencias')}`,
    };
  }

  const kMais = escolher(state.askMore.map((k) => `more:${k}`));
  if (kMais) {
    const k = kMais.slice(5);
    return { key: kMais, text: `Saber se falta algum item em ${label(k)}. Uma pergunta só; se a pessoa disser que não, use sem_mais_itens.` };
  }

  // o que o documento não pergunta: os pedidos de verdade dos clientes deste negócio. Uma vez, depois do básico
  // volta uma segunda vez mais adiante: a primeira rodada costuma cobrir só parte do pedido principal
  // roteiro gravado: cada item pendente é assunto até ser resolvido (o construtor não esquece entre uma mensagem e outra)
  const pendentes = (meta.roteiro ?? []).filter((r) => !r.feito && (asks[`roteiro:${r.k}`] ?? 0) < TENTATIVAS_MAX);
  if (pendentes.length && !state.missing.critical.length) {
    const r = escolher(pendentes.map((x) => `roteiro:${x.k}`), true);
    const item = pendentes.find((x) => `roteiro:${x.k}` === r) ?? pendentes[0];
    const outro = pendentes.find((x) => x !== item);
    return {
      key: `roteiro:${item.k}`,
      text: `Do roteiro do atendimento ainda falta: "${item.texto}"${outro ? ` (depois: "${outro.texto}")` : ''}. Pergunte com exemplo do ramo, grave onde couber (crie campo se precisar) e marque com roteiro_ok (${item.k}). Se o dono disser que não se aplica, marque também.${insist(`roteiro:${item.k}`)}`,
      ...(outro ? { extras: [{ key: `roteiro:${outro.k}`, text: outro.texto }] } : {}),
    };
  }

  if ((asks.simulacao ?? 0) < 2 && meta.turno >= 4 + 5 * (asks.simulacao ?? 0) && !state.missing.critical.length) {
    return {
      key: 'simulacao',
      text: `CONFERÊNCIA DO ATENDIMENTO (antes de seguir com o resto). Chame planejar_roteiro com o que falta (o sistema guarda e cobra item por item nas próximas mensagens). Imagine os 6 pedidos mais comuns que os clientes deste negócio fazem, começando pelo que o dono disse ser o principal (ex.: numa padaria que vive de encomenda, "quero encomendar um bolo para sábado"). Para cada um, confira no documento se o assistente conseguiria responder e fechar do começo ao fim (prazo, antecedência, mínimo, opções, preço, como pega ou recebe, como paga). Pergunte ao dono o que faltar, do mais importante para o menos, uma ou duas coisas por vez, com exemplo do ramo; crie campo (criar_campo) se não houver onde gravar. Vá até o fim do pedido principal antes de mudar de assunto (ex.: na encomenda de bolo: antecedência, mínimo, quantas pessoas serve, sinal, retirada ou entrega e o endereço de retirada; nos salgados: mínimo, sabores e antecedência). Não liste os 6 pedidos para ele: só pergunte o que falta.`,
    };
  }

  const kImp = escolher(state.missing.important);
  if (kImp) return agrupar(kImp, { key: kImp, text: `${desc(kImp)}.${insist(kImp)}` });

  const kOpt = escolher(state.missing.optional);
  if (kOpt) return agrupar(kOpt, { key: kOpt, text: `${desc(kOpt)}. É opcional: se a pessoa não quiser, tudo bem, mas puxe o assunto.` });

  const kRet = escolher([...state.missing.important, ...state.missing.optional], true);
  if (kRet) {
    return { key: kRet, text: `${desc(kRet)}. Você já tocou nisso e ficou em aberto — a pessoa mudou de assunto, não recusou. Retome reconhecendo que está voltando a um ponto anterior.` };
  }

  const sobra = [...state.missing.important, ...state.missing.optional].map(label);
  if (!meta.review_done && sobra.length) {
    return {
      key: 'revisao',
      text: `REVISÃO. Liste com travessão o que ainda está vazio:\n${sobra.map((x) => `- ${x}`).join('\n')}\nDiga que nada disso é obrigatório e pergunte se quer preencher algum agora ou dispensar todos (dispensar_restantes). Esta é a única resposta em que você pode listar vários itens.`,
    };
  }

  return { key: null, text: 'Nada mais a perguntar. Resuma em duas frases o que o assistente sabe e avise que é só tocar no botão amarelo Publicar, no alto da tela (no celular, no alto da conversa). Diga também o próximo passo depois de publicar: o link do chat e o QR code ficam em Assistentes, para mandar aos clientes ou pôr no Instagram e no WhatsApp.' };
}

function marcarPergunta(s: Session, goal: Goal) {
  if (!goal.key) return;
  if (goal.key === 'revisao') s.meta.review_done = true;
  // item do roteiro citado só como "depois" ainda não foi perguntado: não conta tentativa
  for (const k of [goal.key, ...(goal.extras ?? []).map((e) => e.key).filter((k) => !k.startsWith('roteiro:'))]) {
    s.meta.ask_counts[k] = (s.meta.ask_counts[k] ?? 0) + 1;
    s.meta.ask_turnos[k] = s.meta.turno;
  }
  s.meta.last_goal = goal.key;
  s.meta.ultimo_grupo = goal.extras?.length ? [goal.key, ...goal.extras.map((e) => e.key)] : [];
}

/**
 * Antes de escolher o próximo assunto: a pessoa respondeu os assuntos que
 * foram juntos na última pergunta? Se duas vezes seguidas ela só respondeu
 * um (ou nenhum), o construtor volta a perguntar uma coisa por vez.
 */
function conferirGrupo(s: Session) {
  const grupo = s.meta.ultimo_grupo ?? [];
  if (grupo.length < 2) return;
  const respondidos = grupo.filter((k) => valueOf(s.config, k) || s.config.fields[k]?.status === 'ignorado').length;
  s.meta.grupos_ignorados = respondidos >= 2 ? 0 : (s.meta.grupos_ignorados ?? 0) + 1;
  s.meta.ultimo_grupo = [];
}

// ------------------------------------------------------------
// Ferramentas
// ------------------------------------------------------------

const strArr = { type: 'array', items: { type: 'string' } };

const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'definir_negocio',
    description:
      'Define o modelo de negócio e o ramo assim que ficar claro o que a pessoa faz. Para quem vende, diz também quais campos do ramo servem e com que nome (campos_do_ramo). Pode desenhar a lista do catálogo sob medida e reescrever rótulos do núcleo na língua deste negócio. Chame de novo só se a pessoa descrever um negócio de natureza claramente diferente, ou se o resultado pedir os campos do ramo que faltaram.',
    input_schema: {
      type: 'object',
      properties: {
        modelo: {
          type: 'string',
          enum: [...MODELOS],
          description:
            'produto: vende coisa física · servico: presta serviço · curso: ensina e vende curso · assinatura: plano recorrente · agendamento: marca horário (clínica, salão) · informativo: só informa · educacional: professor/monitor que ajuda a aprender, NÃO vende · suporte: ajuda quem já é cliente a resolver problema',
        },
        ramo: { type: 'string', description: 'Nome legível do ramo. Ex.: Loja de tênis de corrida' },
        catalogo: {
          type: 'object',
          description:
            'Opcional. A lista do que o negócio oferece, sob medida, com 5 a 7 atributos. Se cobra por algo, preço é um deles. Ex. loja de tênis: nome, marca, categoria, tamanhos, cores, preço, disponibilidade. Professor: tema, como explicar, nível, onde costumam errar, exemplo (sem preço).',
          properties: {
            secao: { type: 'string', description: 'Título da seção. Ex.: Produtos' },
            lista: { type: 'string', description: 'Nome da lista. Ex.: Tênis' },
            atributos: {
              type: 'array',
              items: {
                type: 'object',
                properties: { rotulo: { type: 'string' }, longo: { type: 'boolean' } },
                required: ['rotulo'],
              },
            },
          },
          required: ['secao', 'lista', 'atributos'],
        },
        campos_do_ramo: {
          type: 'array',
          description:
            'Obrigatório para quem vende (produto, servico, curso, assinatura, agendamento). A ficha tem campos que só fazem sentido em alguns ramos. Para cada um, diga se serve para ESTE negócio e, se servir, dê o nome e a dica na língua dele. variacoes (só em produto): o que o cliente escolhe em cada item. Pizzaria: "Tamanhos e sabores". Loja de roupa: "Cores e tamanhos". Maquiagem: "Tons e cores". Não serve quando os itens não têm opção. garantia_trocas: o que acontece quando dá problema. Comida: "Se o pedido vier errado". Eletrônico: "Garantia e trocas". Não serve quando não existe o que trocar, devolver nem garantir (ex.: triagem de escritório). entrega (só em produto): como o pedido chega. Delivery: "Entrega e retirada". Loja online: "Entrega e frete". promocoes: desconto, combo, cupom. fora_do_catalogo: serve SÓ para quem vende peças, componentes ou materiais que o cliente junta num conjunto e pode completar em outro lugar (informática, autopeças, construção, eletrônica); em qualquer outro ramo, serve=false. Este é de escolha fixa: diga só se serve, sem rotulo nem dica.',
          items: {
            type: 'object',
            properties: {
              chave: { type: 'string', enum: [...DO_RAMO] },
              serve: { type: 'boolean' },
              rotulo: { type: 'string', description: 'Nome do campo na língua deste ramo, até 40 letras' },
              dica: { type: 'string', description: 'Exemplo de resposta deste ramo, até 140 letras' },
            },
            required: ['chave', 'serve'],
          },
        },
        rotulos: {
          type: 'object',
          description:
            'Opcional. Rótulos do núcleo reescritos para este negócio, por chave: {"publico_alvo":{"label":"Quem são seus clientes","hint":"Ex.: ..."}}. Nunca use "cliente" para quem não tem cliente nem "produto" para quem não vende. Máximo 8.',
          additionalProperties: {
            type: 'object',
            properties: { label: { type: 'string' }, hint: { type: 'string' } },
          },
        },
      },
      required: ['modelo', 'ramo'],
    },
  },
  {
    name: 'preencher_campos',
    description:
      'Grava valores em campos simples. Use as chaves exatas do documento. Resposta vaga também é resposta: normalize em uma frase e grave. Em "regras", use acrescentar=true para somar uma regra nova; para corrigir, tirar ou reescrever, mande o texto COMPLETO já corrigido com acrescentar=false (ele substitui o campo inteiro). Nunca diga que reescreveu se mandou acrescentar.',
    input_schema: {
      type: 'object',
      properties: {
        campos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              chave: { type: 'string' },
              valor: { type: 'string' },
              acrescentar: { type: 'boolean' },
            },
            required: ['chave', 'valor'],
          },
        },
      },
      required: ['campos'],
    },
  },
  {
    name: 'salvar_itens',
    description:
      'Adiciona ou atualiza itens de uma lista. O item é reconhecido pelo primeiro atributo (nome, tema, pergunta…): se já existir, os atributos informados são atualizados. Item sem o identificador é rejeitado. Inclua só o que a pessoa disse. Até 20 itens por chamada; para mais, chame de novo com o próximo lote.',
    input_schema: {
      type: 'object',
      properties: {
        lista: { type: 'string' },
        itens: { type: 'array', items: { type: 'object', additionalProperties: { type: 'string' } } },
      },
      required: ['lista', 'itens'],
    },
  },
  {
    name: 'preencher_em_todos',
    description: 'Preenche um atributo em todos os itens da lista onde ele está vazio. Use quando a pessoa confirmar que "vale o mesmo para todos".',
    input_schema: {
      type: 'object',
      properties: { lista: { type: 'string' }, atributo: { type: 'string' }, valor: { type: 'string' } },
      required: ['lista', 'atributo', 'valor'],
    },
  },
  {
    name: 'remover_item',
    description: 'Remove um item de uma lista pelo identificador (nome, tema, pergunta…).',
    input_schema: {
      type: 'object',
      properties: { lista: { type: 'string' }, identificador: { type: 'string' } },
      required: ['lista', 'identificador'],
    },
  },
  {
    name: 'dispensar',
    description:
      'A pessoa disse que não tem ou não quer informar. Dispensa: um campo (chave); uma lista inteira (chave da lista); um atributo em TODOS os itens (chave da lista + atributo); ou um atributo de UM item só (chave da lista + atributo + identificador do item, ex.: "não quero pôr o preço do kit"). Nunca use só porque ela ainda não respondeu. Na tela, o que for dispensado aparece riscado e a pessoa pode reativar.',
    input_schema: {
      type: 'object',
      properties: {
        chave: { type: 'string', description: 'Campo ou lista' },
        atributo: { type: 'string', description: 'Atributo dos itens da lista' },
        identificador: { type: 'string', description: 'Nome (primeiro atributo) do item, quando é só para ele' },
      },
      required: ['chave'],
    },
  },
  {
    name: 'desfazer',
    description:
      'Volta o documento para como estava antes da última mudança (ou das últimas, até 5). Use quando a pessoa pedir para voltar, desfazer, ou disser que apagou ou mudou algo sem querer. Depois confira o estado e diga o que voltou.',
    input_schema: { type: 'object', properties: { passos: { type: 'integer', description: 'Quantas mudanças voltar. Padrão 1.' } } },
  },
  {
    name: 'planejar_roteiro',
    description:
      'Grava o roteiro do atendimento: o que o assistente ainda NÃO sabe e precisa saber para resolver, do começo ao fim, os pedidos mais comuns dos clientes deste negócio (comece pelo motivo que o dono deu). Cada item é uma informação concreta que falta no documento, ex.: "Endereço completo para retirada", "Quantas pessoas serve cada kg de bolo", "Sabores do cento de salgado". Até 10 itens, do mais importante para o menos. Não ponha o que já está no documento. Pode chamar de novo para acrescentar.',
    input_schema: {
      type: 'object',
      properties: { itens: { type: 'array', items: { type: 'string' }, description: 'Cada item: a informação que falta, em poucas palavras.' } },
      required: ['itens'],
    },
  },
  {
    name: 'roteiro_ok',
    description: 'Marca itens do roteiro como resolvidos: a informação foi gravada no documento ou o dono disse que não se aplica. Passe as chaves (k) que aparecem no estado.',
    input_schema: { type: 'object', properties: { itens: { type: 'array', items: { type: 'string' } } }, required: ['itens'] },
  },
  {
    name: 'venda_inteligente',
    description:
      'Liga ou desliga a Venda inteligente. Ligue SÓ depois que o dono aceitar. Ofereça quando o negócio vende conversando e o preço sai de orçamento, proposta ou pacote sob medida, com negociação (formatura, eventos, festas, viagens, imóveis, obras, projetos, B2B, serviço sob medida). Nunca ofereça para preço fixo de tabela (mercado, pizzaria, lanchonete, loja comum, consulta de valor fixo).',
    input_schema: {
      type: 'object',
      properties: {
        ligar: { type: 'boolean' },
        rotulos: {
          type: 'object',
          description:
            'Ao ligar: os campos base na língua deste ramo, como um analista de vendas do ramo escreveria. Chaves possíveis: venda_etapas, venda_cliente, venda_preco, negociacao, venda_objecoes. Valor: { rotulo (até 40 letras), dica (até 140, com exemplo real do ramo) }. Ex. formatura: venda_preco → { rotulo: "Como sai o valor por formando", dica: "Pacote (colação, baile, culto, fotos), nº de formandos, local e data. Ex.: baile completo de R$ 2.900 a R$ 3.400" }.',
          additionalProperties: { type: 'object', properties: { rotulo: { type: 'string' }, dica: { type: 'string' } } },
        },
        campos_extras: {
          type: 'array',
          description:
            'Ao ligar: até 5 perguntas sobre COMO VENDER neste ramo que os campos base não cobrem (o que define o preço e a proposta, o que pesa na decisão). Dado de operação (cidades atendidas, marcas, prazos, garantia) não vai aqui: vai em Como funciona ou no catálogo, para valer mesmo com a Venda inteligente desligada. Ex. formatura: "Tamanho de turma que vocês atendem", "Eventos e locais que vocês fazem", "Cronograma de pagamento até a formatura", "O que acontece se a turma diminuir". Ex. viagem: "Destinos e épocas", "O que está incluso". Nada genérico.',
          items: { type: 'object', properties: { rotulo: { type: 'string' }, dica: { type: 'string' } }, required: ['rotulo'] },
        },
      },
      required: ['ligar'],
    },
  },
  {
    name: 'sem_mais_itens',
    description: 'A pessoa disse que a lista está completa. Para de perguntar se falta item nela.',
    input_schema: { type: 'object', properties: { lista: { type: 'string' } }, required: ['lista'] },
  },
  {
    name: 'dispensar_restantes',
    description: 'Na revisão, a pessoa escolheu dispensar tudo o que ainda está vazio.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'criar_campo',
    description:
      'Cria um campo quando a pessoa pedir ("queria um campo de…") ou quando ela contar algo relevante que não cabe em campo nenhum. Se tiver opções fixas, use tipo select com opcoes. Pode já gravar o valor.',
    input_schema: {
      type: 'object',
      properties: {
        secao: { type: 'string', enum: SECOES_QUE_CRESCEM },
        rotulo: { type: 'string' },
        tipo: { type: 'string', enum: ['text', 'textarea', 'select'] },
        opcoes: strArr,
        valor: { type: 'string' },
      },
      required: ['secao', 'rotulo'],
    },
  },
  {
    name: 'criar_lista',
    description: 'Cria uma lista nova de coisas que o assistente consulta e que não cabem nas listas existentes (ex.: Profissionais de um salão, Unidades de uma rede). Nunca para registrar pedidos, solicitações, atendimentos ou clientes: isso o Helpy já guarda em Atendimentos e Pedidos.',
    input_schema: {
      type: 'object',
      properties: {
        secao: { type: 'string', enum: SECOES_QUE_CRESCEM },
        rotulo: { type: 'string' },
        atributos: strArr,
      },
      required: ['secao', 'rotulo', 'atributos'],
    },
  },
  {
    name: 'mover_para_tabela',
    description: 'A pessoa aceitou levar uma lista para uma tabela em Dados. Cria a tabela com as colunas da lista e leva os itens junto.',
    input_schema: { type: 'object', properties: { lista: { type: 'string' } }, required: ['lista'] },
  },
  {
    name: 'recusar_tabela',
    description: 'A pessoa não quis a tabela. Não ofereça de novo.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'lista_em_tabela',
    description: 'Uma planilha anexada já virou tabela em Dados e corresponde a uma lista do documento (ex.: produtos). Marca que essa lista mora na tabela, para não pedir os itens de novo.',
    input_schema: { type: 'object', properties: { lista: { type: 'string' }, tabela: { type: 'string' } }, required: ['lista'] },
  },
  {
    name: 'configurar_agenda',
    description:
      'Grava a agenda do negócio: dias e horários de atendimento, duração padrão, antecedência mínima e os serviços que dá para marcar (com duração e valor). Use quando a pessoa disser os horários ou os serviços. Mande só o que ela disse; o resto fica como está. Também liga a agenda.',
    input_schema: {
      type: 'object',
      properties: {
          mesma_agenda: { type: 'boolean', description: 'true só depois que o dono concordou em usar a mesma agenda de outro assistente da conta' },
        horarios: {
          type: 'object',
          description: 'Dia da semana (0=domingo … 6=sábado) → faixas ["HH:MM","HH:MM"]. Dia fechado = []. Ex.: {"1":[["09:00","12:00"],["13:00","18:00"]],"0":[]}',
          additionalProperties: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
        },
        duracao_min: { type: 'integer' },
        antecedencia_horas: { type: 'integer' },
        intervalo_min: { type: 'integer', description: 'Minutos livres depois de cada atendimento (limpeza, descanso). 0 se não tiver.' },
        vagas: { type: 'integer', description: 'Quantos atendimentos ao mesmo tempo (profissionais, cadeiras, salas). 1 se só uma pessoa atende.' },
        servicos: {
          type: 'array',
          items: {
            type: 'object',
            properties: { nome: { type: 'string' }, duracao_min: { type: 'integer' }, valor: { type: 'number' } },
            required: ['nome'],
          },
        },
      },
    },
  },
];

const HORA_OK = /^([01]?\d|2[0-3]):[0-5]\d$/;

type Ctx = { s: Session; userId: string; touched: Set<string>; maxTabelas: number; vendaInteligente?: boolean; sinal?: AbortSignal; tempos?: Tempos };

/** Tempo (ms) gasto em cada etapa de uma mensagem do criador: vai para o log, para achar o que demora. */
type Tempos = Record<string, number>;
const somarTempo = (t: Tempos | undefined, etapa: string, desde: number) => {
  if (t) t[etapa] = (t[etapa] ?? 0) + (Date.now() - desde);
};

async function runTool(ctx: Ctx, name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { s, touched } = ctx;
  const cfg = s.config;
  const fields = new Map(allFields(s.schema).map((f) => [f.key, f]));
  const cols = new Map(allCollections(s.schema).map((c) => [c.key, c]));
  const rebuild = () => {
    s.schema = buildSchema(s.meta, s.config);
  };

  const cleanItem = (c: CollectionDef, raw: unknown) => {
    const keys = new Set(c.item_fields.map((f) => f.key));
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
      const kk = keys.has(k) ? k : slug(k);
      if (!keys.has(kk)) continue;
      const val = limpo(v, 2000);
      if (val) out[kk] = val;
    }
    return out;
  };
  const idKey = (c: CollectionDef) => c.item_fields[0]?.key;
  const findIdx = (c: CollectionDef, id: string) =>
    (cfg.collections[c.key] ?? []).findIndex((it) => slug(it?.[idKey(c)] ?? '') === slug(id));

  switch (name) {
    case 'definir_negocio': {
      const modelo = String(input.modelo) as Modelo;
      if (!MODELOS.includes(modelo)) return { erro: 'modelo inválido' };
      const trocou = s.meta.business_model && s.meta.business_model !== modelo;
      s.meta.business_model = modelo;
      s.meta.ramo = String(input.ramo ?? '').slice(0, 80) || s.meta.ramo;

      const cat = input.catalogo as { secao: string; lista: string; atributos: Array<{ rotulo: string; longo?: boolean }> } | undefined;
      if (cat && Array.isArray(cat.atributos) && cat.atributos.length >= 3) {
        const col = hardenCollection(
          {
            key: slug(cat.lista),
            label: cat.lista,
            importance: 'critical',
            item_fields: cat.atributos.map((a) => ({
              key: slug(a.rotulo), label: a.rotulo, type: a.longo ? 'textarea' : 'text',
            })),
          },
          VENDE.includes(modelo) || modelo === 'informativo',
        );
        s.meta.catalogo = { key: 'catalogo', label: String(cat.secao || cat.lista).slice(0, 50), fields: [], collections: [col], dynamic: true };
      } else if (trocou) {
        s.meta.catalogo = null; // volta ao catálogo de reserva do novo modelo
      }

      const rot = (input.rotulos ?? {}) as Meta['core_labels'];
      for (const [k, v] of Object.entries(rot).slice(0, 8)) {
        if (v && typeof v === 'object') s.meta.core_labels[slug(k)] = { label: v.label, hint: v.hint };
      }

      // Campos que dependem do ramo: o que não serve sai da ficha, o que serve ganha o nome do ramo.
      if (trocou || !s.meta.campos_ramo) {
        s.meta.campos_ramo = {};
        s.meta.ramo_cobrado = false;
        if (trocou) for (const k of DO_RAMO) delete s.meta.core_labels[k];
      }
      const ramo = s.meta.campos_ramo;
      const doRamo = Array.isArray(input.campos_do_ramo) ? (input.campos_do_ramo as Array<Record<string, unknown>>) : [];
      for (const c of doRamo) {
        const k = String(c?.chave ?? '');
        if (!DO_RAMO.includes(k)) continue;
        ramo[k] = c.serve !== false;
        const nome = String(c.rotulo ?? '').trim();
        const dica = String(c.dica ?? '').trim();
        // campo de escolha fixa mantém o nome: as opções dele só fazem sentido com a pergunta original
        const fixo = allFields(buildSchema({ ...s.meta, campos_ramo: undefined }, s.config)).find((f) => f.key === k)?.type === 'select';
        if (c.serve !== false && !fixo && (nome || dica)) s.meta.core_labels[k] = { ...(nome ? { label: nome } : {}), ...(dica ? { hint: dica } : {}) };
        if (fixo) delete s.meta.core_labels[k];
      }
      // Faltou dizer de algum: pede uma vez. Se não vier, vale o padrão (nome neutro; "fora do catálogo" fica de fora).
      const faltam = camposDoRamo(modelo).filter((k) => !(k in ramo));
      const cobrar = faltam.length > 0 && !s.meta.ramo_cobrado;
      if (faltam.length) s.meta.ramo_cobrado = true;

      rebuild();
      touched.add('negocio');
      return {
        ok: true,
        listas: allCollections(s.schema).map((c) => ({ chave: c.key, atributos: c.item_fields.map((f) => f.key) })),
        ...(cobrar
          ? { falta: `Chame definir_negocio de novo agora, com o mesmo modelo e ramo, e campos_do_ramo dizendo se servem para este negócio (e com que nome): ${faltam.join(', ')}.` }
          : {}),
      };
    }

    case 'preencher_campos': {
      const gravados: string[] = [];
      const erros: string[] = [];
      for (const c of (input.campos as Array<{ chave: string; valor: string; acrescentar?: boolean }>) ?? []) {
        const def = fields.get(c.chave);
        if (!def) {
          erros.push(`campo inexistente: ${c.chave}`);
          continue;
        }
        let v = limpo(c.valor);
        if (!v) {
          erros.push(`${c.chave}: valor vazio ou de enfeite não é gravado`);
          continue;
        }
        if (def.type === 'select' && def.options?.length && !def.options.includes(v)) {
          const achou = def.options.find((o) => slug(o) === slug(v));
          if (!achou) {
            erros.push(`${c.chave}: use uma das opções: ${def.options.join(' / ')}`);
            continue;
          }
          v = achou;
        }
        const atual = valueOf(cfg, c.chave);
        // campo que acumula (regras) só junta quando não pediram para trocar: acrescentar=false reescreve o campo inteiro
        if ((c.acrescentar || (def.accumulates && c.acrescentar !== false)) && atual && !atual.includes(v)) v = `${atual}\n${v}`;
        cfg.fields[c.chave] = { value: v, status: 'confirmado' };
        touched.add(c.chave);
        gravados.push(def.label);
      }
      return { gravados, erros };
    }

    case 'salvar_itens': {
      const c = cols.get(String(input.lista));
      if (!c) return { erro: `lista inexistente: ${input.lista}. Listas: ${[...cols.keys()].join(', ')}` };
      const list = [...(cfg.collections[c.key] ?? [])];
      let novos = 0, atualizados = 0, rejeitados = 0;
      for (const raw of (input.itens as unknown[]) ?? []) {
        const item = cleanItem(c, raw);
        const id = item[idKey(c)];
        if (!id) {
          rejeitados++;
          continue;
        }
        const i = list.findIndex((it) => slug(it?.[idKey(c)] ?? '') === slug(id));
        if (i >= 0) {
          const juntos: Record<string, string> = { ...list[i], ...item };
          // informou agora o que antes tinha dispensado: deixa de ser dispensado
          const sem = semNoItem(juntos).filter((k) => !item[k]);
          if (sem.length) juntos._sem = sem.join(',');
          else delete juntos._sem;
          list[i] = juntos;
          atualizados++;
        } else {
          list.push(item);
          novos++;
        }
      }
      cfg.collections[c.key] = list;
      cfg.declined.collections = cfg.declined.collections.filter((k) => k !== c.key);
      touched.add(c.key);
      // preço que muda com a opção escrito em palavras ("broto R$ 30 a menos") o pedido não consegue cobrar
      const precoK = c.item_fields.find((f) => PRICE_RE.test(f.key))?.key;
      const soltos = precoK
        ? list.filter((it) => Object.entries(it).some(([k, v]) => k !== precoK && !k.startsWith('_') && /r\$\s*\d|\d\s*(reais\s*)?a\s+(menos|mais)\b/i.test(String(v)))).map((it) => String(it[idKey(c)] ?? ''))
        : [];
      return {
        novos, atualizados, total: list.length,
        ...(rejeitados ? { rejeitados, motivo: `item sem ${c.item_fields[0].label}` } : {}),
        ...(soltos.length
          ? { corrigir: `Em ${soltos.slice(0, 8).join(', ')} há valor escrito fora do atributo "${precoK}". Se o preço muda com a opção (tamanho, versão), regrave esses itens agora com TODAS as opções e o valor final de cada uma no atributo "${precoK}", separadas por ponto e vírgula (ex.: "Grande 48; Broto 18"), fazendo a conta você mesmo, e tire o valor do outro atributo.` }
          : {}),
      };
    }

    case 'preencher_em_todos': {
      const c = cols.get(String(input.lista));
      const attr = String(input.atributo);
      const v = limpo(input.valor, 2000);
      if (!c || !c.item_fields.some((f) => f.key === attr)) return { erro: 'lista ou atributo inexistente' };
      if (!v) return { erro: 'valor vazio' };
      let n = 0;
      cfg.collections[c.key] = (cfg.collections[c.key] ?? []).map((it) => {
        if (String(it?.[attr] ?? '').trim()) return it;
        n++;
        return { ...it, [attr]: v };
      });
      touched.add(c.key);
      return { preenchidos: n };
    }

    case 'remover_item': {
      const c = cols.get(String(input.lista));
      if (!c) return { erro: 'lista inexistente' };
      const i = findIdx(c, String(input.identificador));
      if (i < 0) return { erro: 'item não encontrado' };
      cfg.collections[c.key].splice(i, 1);
      touched.add(c.key);
      return { ok: true, total: cfg.collections[c.key].length };
    }

    case 'dispensar': {
      const k = String(input.chave);
      if (input.atributo && input.identificador && cols.has(k)) {
        const c = cols.get(k)!;
        const attr = slug(String(input.atributo));
        if (!c.item_fields.some((f) => f.key === attr)) return { erro: `atributo inexistente em ${k}: ${input.atributo}` };
        const i = findIdx(c, String(input.identificador));
        if (i < 0) return { erro: `item não encontrado: ${input.identificador}` };
        const item = { ...cfg.collections[k][i] };
        const sem = new Set(semNoItem(item));
        sem.add(attr);
        item._sem = [...sem].join(',');
        cfg.collections[k][i] = item;
        touched.add(k);
        return { ok: true };
      }
      if (input.atributo && cols.has(k)) {
        const cur = cfg.declined.item_fields[k] ?? [];
        if (!cur.includes(String(input.atributo))) cur.push(String(input.atributo));
        cfg.declined.item_fields[k] = cur;
      } else if (fields.has(k)) {
        // a pessoa já contou como entrega (em outro campo): isso não se dispensa, se grava no lugar certo
        if (['entrega', 'frete_chat'].includes(k)) {
          const onde = Object.entries(cfg.fields).find(([kk, f]) => !['entrega', 'frete_chat'].includes(kk) && f?.status === 'confirmado' && /\b(entreg\w+|frete|taxa de|delivery|retirad\w+)\b/i.test(String(f.value ?? '')));
          if (onde) {
            return { erro: `Não dispense ${k}: a pessoa já contou como entrega (está em ${onde[0]}: "${String(onde[1].value).slice(0, 160)}"). Grave agora em entrega o que ela disse sobre entrega e retirada e, em frete_chat, só a regra do valor que o pedido aplica (ex.: "R$ 5", "grátis acima de R$ 80, senão R$ 6", "só retirada").` };
          }
        }
        cfg.fields[k] = { value: '', status: 'ignorado' };
      } else if (cols.has(k)) {
        if (!cfg.declined.collections.includes(k)) cfg.declined.collections.push(k);
      } else return { erro: `chave inexistente: ${k}` };
      touched.add(k);
      return { ok: true };
    }

    case 'planejar_roteiro': {
      const atuais = s.meta.roteiro ?? [];
      const novos = (Array.isArray(input.itens) ? input.itens : [])
        .map((t) => String(t ?? '').trim().slice(0, 120))
        .filter((t) => t && !atuais.some((a) => a.texto.toLowerCase() === t.toLowerCase()))
        .slice(0, 10);
      let n = atuais.length;
      s.meta.roteiro = [...atuais, ...novos.map((texto) => ({ k: `r${++n}`, texto, feito: false }))].slice(-14);
      return { ok: true, pendentes: s.meta.roteiro.filter((r) => !r.feito).map((r) => `${r.k}: ${r.texto}`) };
    }

    case 'roteiro_ok': {
      const ks = new Set((Array.isArray(input.itens) ? input.itens : []).map(String));
      for (const r of s.meta.roteiro ?? []) if (ks.has(r.k)) r.feito = true;
      return { ok: true, pendentes: (s.meta.roteiro ?? []).filter((r) => !r.feito).map((r) => `${r.k}: ${r.texto}`) };
    }

    case 'venda_inteligente': {
      const ligar = input.ligar !== false;
      if (ligar && !VENDE.includes(s.meta.business_model as Modelo)) return { erro: 'A Venda inteligente é para quem vende. Defina o negócio primeiro.' };
      if (ligar && ctx.vendaInteligente === false) return { erro: 'A Venda inteligente faz parte do plano Profissional em diante. Não ligue; se fizer sentido, conte ao dono em uma frase que ela existe no Profissional.' };
      s.meta.venda_inteligente = ligar;
      if (ligar) {
        // sob medida para o ramo: os campos base na língua dele e as perguntas que só esse ramo tem
        const base = VENDA_INTELIGENTE.fields.map((f) => f.key);
        const rot = (input.rotulos && typeof input.rotulos === 'object' ? input.rotulos : {}) as Record<string, { rotulo?: string; dica?: string }>;
        for (const [k, v] of Object.entries(rot)) {
          if (!base.includes(k) || !v) continue;
          const label = String(v.rotulo ?? '').trim().slice(0, 60);
          const hint = String(v.dica ?? '').trim().slice(0, 160);
          if (label || hint) s.meta.core_labels[k] = { ...(label ? { label } : {}), ...(hint ? { hint } : {}) };
        }
        const extras = Array.isArray(input.campos_extras) ? (input.campos_extras as Array<{ rotulo?: string; dica?: string }>) : [];
        const ja = new Set([...allFields(s.schema).map((f) => f.key), ...(s.meta.extra_fields.venda ?? []).map((f) => f.key)]);
        const novos: FieldDef[] = [];
        for (const e of extras.slice(0, 5)) {
          const label = String(e?.rotulo ?? '').trim().slice(0, 60);
          if (!label) continue;
          let key = `venda_${slug(label)}`.slice(0, 48);
          while (ja.has(key)) key += '_2';
          ja.add(key);
          novos.push({ key, label, type: 'textarea', importance: 'important', hint: String(e?.dica ?? '').trim().slice(0, 160) || undefined });
        }
        if (novos.length) s.meta.extra_fields.venda = [...(s.meta.extra_fields.venda ?? []), ...novos].slice(0, 8);
      }
      rebuild();
      touched.add('venda');
      return ligar
        ? { ok: true, mensagem: 'Ligada. A seção "Venda inteligente" apareceu na ficha, com a porcentagem dela. Aprenda com o dono, conversando, como vocês vendem: etapas, quem decide, como sai o preço, o que dá para negociar (até quanto e em troca de quê) e as objeções. O que só uma pessoa resolve vai em quando abrir chamado. Conversas exportadas do WhatsApp ajudam muito: sugira, uma vez.' }
        : { ok: true, mensagem: 'Desligada. O que já foi escrito fica guardado se ligar de novo.' };
    }

    case 'sem_mais_itens': {
      const k = String(input.lista);
      if (!cfg.declined.more.includes(k)) cfg.declined.more.push(k);
      return { ok: true };
    }

    case 'dispensar_restantes': {
      // a Venda inteligente tem o próprio ritmo: "dispensar o resto" da montagem não apaga o que falta aprender dela
      for (const f of s.schema.sections.filter((x) => !x.separado).flatMap((x) => x.fields)) if (!valueOf(cfg, f.key) && cfg.fields[f.key]?.status !== 'ignorado') cfg.fields[f.key] = { value: '', status: 'ignorado' };
      for (const c of allCollections(s.schema)) {
        if ((cfg.collections[c.key]?.length ?? 0) < (c.min ?? 1) && !cfg.declined.collections.includes(c.key)) cfg.declined.collections.push(c.key);
        if (!cfg.declined.more.includes(c.key)) cfg.declined.more.push(c.key);
      }
      s.meta.review_done = true;
      return { ok: true };
    }

    case 'criar_campo': {
      const sec = SECOES_QUE_CRESCEM.includes(String(input.secao)) ? String(input.secao) : 'conhecimento';
      const rotulo = String(input.rotulo ?? '').trim().slice(0, 60);
      if (!rotulo) return { erro: 'rótulo vazio' };
      let key = slug(rotulo) || 'campo';
      while (fields.has(key) || cols.has(key)) key += '_2';
      const opcoes = Array.isArray(input.opcoes) ? (input.opcoes as string[]).map((o) => String(o).slice(0, 40)).slice(0, 12) : [];
      const def: FieldDef = {
        key, label: rotulo, importance: 'optional', custom: true,
        type: input.tipo === 'select' && opcoes.length ? 'select' : input.tipo === 'textarea' ? 'textarea' : 'text',
        ...(opcoes.length ? { options: opcoes } : {}),
      };
      s.meta.extra_fields[sec] = [...(s.meta.extra_fields[sec] ?? []), def];
      const v = limpo(input.valor);
      if (v) cfg.fields[key] = { value: v, status: 'confirmado' };
      rebuild();
      touched.add(key);
      return { chave: key };
    }

    case 'criar_lista': {
      const sec = SECOES_QUE_CRESCEM.includes(String(input.secao)) ? String(input.secao) : 'catalogo';
      const rotulo = String(input.rotulo ?? '').trim().slice(0, 50);
      const attrs = ((input.atributos as string[]) ?? []).filter(Boolean).slice(0, 8);
      if (!rotulo || !attrs.length) return { erro: 'rótulo e atributos são obrigatórios' };
      // registro do que acontece no atendimento não é lista: já existe em Atendimentos/Pedidos
      if (/\b(pedidos?|solicita\w*|atendimentos?|chamados?|registros?|tickets?|reclama\w*|leads?|ocorr[eê]ncias?)\b/i.test(rotulo)) {
        return { erro: 'Não crie isso: atendimentos e chamados já ficam em Atendimentos, e vendas em Pedidos. Explique isso em uma frase e siga.' };
      }
      let key = slug(rotulo) || 'lista';
      while (fields.has(key) || cols.has(key)) key += '_2';
      const col = { ...hardenCollection({ key, label: rotulo, importance: 'optional', item_fields: attrs.map((a) => ({ key: slug(a), label: a, type: 'text' as const })) }, false), importance: 'optional' as const, custom: true };
      s.meta.extra_collections[sec] = [...(s.meta.extra_collections[sec] ?? []), col];
      rebuild();
      touched.add(key);
      return { chave: key, atributos: col.item_fields.map((f) => f.key) };
    }

    case 'mover_para_tabela': {
      const c = cols.get(String(input.lista));
      if (!c) return { erro: 'lista inexistente' };
      const { count } = await admin.from('tabelas').select('id', { count: 'exact', head: true }).eq('owner_id', ctx.userId);
      if ((count ?? 0) >= ctx.maxTabelas) return { erro: 'O plano atual não comporta mais tabelas. Diga isso e siga com a lista aqui mesmo.' };

      const { data: tab, error } = await admin
        .from('tabelas')
        .insert({ owner_id: ctx.userId, nome: c.label, proposito: `${c.label} do negócio, consultado pelo assistente ao responder` })
        .select('id, nome')
        .single();
      if (error) return { erro: 'não consegui criar a tabela' };

      const colunas = c.item_fields.map((f, i) => ({
        tabela_id: tab.id, chave: f.key, rotulo: f.label, ordem: i,
        tipo: PRICE_RE.test(f.key)
          ? ((cfg.collections[c.key] ?? []).some((it) => precosPorOpcao(it?.[f.key]).length) ? 'texto' : 'moeda')
          : f.type === 'textarea' ? 'texto_longo' : 'texto',
        obrigatoria: !!f.required, identifica: i === 0, chave_primaria: i === 0, unica: i === 0,
      }));
      // estoque: a quantidade que a pessoa contou ("12 em estoque", "esgotado") vai para uma coluna de número,
      // que é a que a venda pelo chat consulta e baixa
      const campoQtd = c.item_fields.find((f) => /estoque|quantidade|qtd|stock|dispon/i.test(`${f.key} ${f.label}`));
      const qtdDe = (v: unknown) => {
        const t = String(v ?? '').toLowerCase();
        if (/esgotad|sem estoque|acabou|indispon|em falta/.test(t)) return '0';
        const n = /(\d+)/.exec(t);
        return n ? n[1] : '';
      };
      const comEstoque = s.meta.business_model === 'produto';
      if (comEstoque) {
        colunas.push({ tabela_id: tab.id, chave: 'estoque', rotulo: 'Estoque', ordem: colunas.length, tipo: 'numero', obrigatoria: false, identifica: false, chave_primaria: false, unica: false });
      }
      await admin.from('tabela_colunas').insert(colunas);
      const itens = cfg.collections[c.key] ?? [];
      if (itens.length) {
        await admin.from('tabela_linhas').insert(itens.map((dados) => ({
          tabela_id: tab.id,
          dados: comEstoque && campoQtd ? { ...dados, estoque: qtdDe(dados?.[campoQtd.key]) } : dados,
        })));
      }

      // a lista sai do documento: a fonte passa a ser a tabela
      cfg.collections[c.key] = [];
      if (!cfg.declined.collections.includes(c.key)) cfg.declined.collections.push(c.key);
      s.meta.tabela_oferecida = true;
      s.meta.tabelas_criadas = [...(s.meta.tabelas_criadas ?? []), tab.id];
      s.meta.listas_em_tabela = { ...(s.meta.listas_em_tabela ?? {}), [c.key]: tab.nome };
      if (ctx.s.assistant_id) await admin.from('assistente_tabelas').upsert({ assistant_id: ctx.s.assistant_id, tabela_id: tab.id });
      touched.add(c.key);
      return { ok: true, tabela: tab.nome, itens_levados: itens.length, mensagem: 'Diga que a tabela está em Dados e que ela pode atualizar lá quando quiser.' };
    }

    case 'lista_em_tabela': {
      const c = cols.get(String(input.lista));
      if (!c) return { erro: 'lista inexistente' };
      if (!cfg.declined.collections.includes(c.key)) cfg.declined.collections.push(c.key);
      s.meta.tabela_oferecida = true;
      touched.add(c.key);
      // a tabela que a pessoa já tinha em Dados passa a ser consultada por este assistente de verdade
      const nomeTab = String(input.tabela ?? '').trim();
      if (nomeTab) {
        const { data: achadas } = await admin.from('tabelas').select('id, nome').eq('owner_id', ctx.userId).ilike('nome', nomeTab.replace(/[%_]/g, '')).limit(1);
        const tab = achadas?.[0];
        if (tab) {
          s.meta.tabelas_ligadas = [...new Set([...(s.meta.tabelas_ligadas ?? []), tab.id])];
          if (s.assistant_id) await admin.from('assistente_tabelas').upsert({ assistant_id: s.assistant_id, tabela_id: tab.id });
        }
      }
      return { ok: true, mensagem: `A lista "${c.label}" fica na tabela${input.tabela ? ` "${String(input.tabela).slice(0, 80)}"` : ''}, em Dados.` };
    }

    case 'recusar_tabela':
      s.meta.tabela_recusada = true;
      return { ok: true };

    case 'configurar_agenda': {
      const { data: atual } = await admin.from('agenda_config').select('*').eq('owner_id', ctx.userId).maybeSingle();
      // a agenda é uma só por conta: se outro assistente já marca nela, mudar aqui muda para ele também
      const mexeNaGrade = !!input.horarios || input.vagas != null || input.intervalo_min != null || input.duracao_min != null;
      if (mexeNaGrade && input.mesma_agenda !== true && Object.values(atual?.horarios ?? {}).some((f) => Array.isArray(f) && f.length)) {
        let outros = admin.from('assistants').select('name, config').eq('owner_id', ctx.userId);
        if (s.assistant_id) outros = outros.neq('id', s.assistant_id);
        const { data: lista } = await outros;
        const usam = (lista ?? []).filter((a) => /^sim/i.test(valueOf(normalizeConfig(a.config as never), 'usar_agenda'))).map((a) => a.name);
        if (usam.length) {
          const dias = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
          const grade = Object.entries(atual!.horarios as Record<string, Array<[string, string]>>)
            .filter(([, f]) => f?.length).map(([d, f]) => `${dias[Number(d)]} ${f.map(([a, b]) => `${a}–${b}`).join(' e ')}`).join('; ');
          return {
            erro: `NADA FOI GRAVADO. A agenda é uma só para a conta inteira e ${usam.join(', ')} já marca nela (${grade}${atual?.vagas ? `, ${atual.vagas} atendimento(s) ao mesmo tempo` : ''}). Mudar aqui muda para ${usam.length > 1 ? 'eles' : 'ele'} também. Explique isso ao dono em poucas palavras e pergunte se este assistente marca na mesma agenda, somando os dias e horários dele aos que já existem. Só se ele concordar, chame configurar_agenda de novo com mesma_agenda=true, mandando apenas os dias novos (os outros continuam). Se ele não quiser misturar, deixe este assistente sem agenda (usar_agenda = "Não usa agenda") e diga que a equipe marca à mão.`,
          };
        }
      }
      const novo: Record<string, unknown> = { owner_id: ctx.userId, ativa: true };
      if (input.horarios && typeof input.horarios === 'object') {
        const h: Record<string, Array<[string, string]>> = { ...(atual?.horarios ?? {}) };
        for (const [dia, faixas] of Object.entries(input.horarios as Record<string, unknown>)) {
          if (!/^[0-6]$/.test(dia) || !Array.isArray(faixas)) continue;
          h[dia] = faixas
            .filter((f): f is [string, string] => Array.isArray(f) && HORA_OK.test(String(f[0])) && HORA_OK.test(String(f[1])) && String(f[0]).padStart(5, '0') < String(f[1]).padStart(5, '0'))
            .map(([a, b]): [string, string] => [a.padStart(5, '0'), b.padStart(5, '0')])
            .slice(0, 4);
        }
        novo.horarios = h;
      }
      if (Number(input.duracao_min) >= 5) novo.duracao_min = Math.min(480, Math.round(Number(input.duracao_min)));
      if (Number(input.antecedencia_horas) >= 0 && input.antecedencia_horas != null) novo.antecedencia_horas = Math.min(720, Math.round(Number(input.antecedencia_horas)));
      if (input.intervalo_min != null && Number(input.intervalo_min) >= 0) novo.intervalo_min = Math.min(120, Math.round(Number(input.intervalo_min)));
      if (Number(input.vagas) >= 1) novo.vagas = Math.min(20, Math.round(Number(input.vagas)));
      if (Array.isArray(input.servicos)) {
        const porNome = new Map<string, Record<string, unknown>>((atual?.servicos ?? []).map((x: Record<string, unknown>) => [slug(String(x.nome)), x]));
        for (const x of input.servicos as Array<Record<string, unknown>>) {
          const nome = String(x.nome ?? '').trim().slice(0, 80);
          if (!nome) continue;
          const antes = porNome.get(slug(nome)) ?? {};
          porNome.set(slug(nome), {
            ...antes,
            nome,
            ...(Number(x.duracao_min) >= 5 ? { duracao_min: Math.min(480, Math.round(Number(x.duracao_min))) } : {}),
            ...(x.valor != null && Number.isFinite(Number(x.valor)) ? { valor: Number(x.valor) } : {}),
          });
        }
        novo.servicos = [...porNome.values()].slice(0, 40);
      }
      const { error } = await admin.from('agenda_config').upsert(novo);
      if (error) return { erro: 'Não consegui gravar a agenda.' };
      // como a agenda ficou (e como era antes de o criador mexer): desfazer volta a ela também
      {
        const pegar = (x: Record<string, unknown> | null | undefined) => x
          ? Object.fromEntries(['ativa', 'horarios', 'duracao_min', 'antecedencia_horas', 'intervalo_min', 'vagas', 'servicos'].filter((k) => k in x).map((k) => [k, x[k]]))
          : null;
        const m = s.meta as ComAgenda;
        if (m.agenda_original === undefined) m.agenda_original = pegar(atual);
        m.agenda_espelho = pegar({ ...(atual ?? {}), ...novo })!;
      }
      if (!/^sim/i.test(valueOf(cfg, 'usar_agenda'))) {
        cfg.fields.usar_agenda = { value: 'Sim, marca sozinho', status: 'confirmado' };
      }
      touched.add('usar_agenda');
      // o que a agenda ainda não sabe: o modelo pergunta antes de seguir
      const final = { ...(atual ?? {}), ...novo } as { horarios?: Record<string, unknown[]>; servicos?: Array<{ nome: string; duracao_min?: number; valor?: number }> };
      const falta: string[] = [];
      if (!Object.values(final.horarios ?? {}).some((f) => Array.isArray(f) && f.length)) falta.push('os dias e horários de atendimento');
      if (!final.servicos?.length) falta.push('os serviços que dá para marcar, com quanto tempo leva cada um');
      if ((final as { intervalo_min?: number | null }).intervalo_min == null) falta.push('se tem intervalo entre um atendimento e outro');
      const semTempo = (final.servicos ?? []).filter((x) => !x.duracao_min).map((x) => x.nome);
      if (semTempo.length) falta.push(`quanto tempo leva: ${semTempo.join(', ')}`);
      return {
        ok: true,
        mensagem: falta.length
          ? `Agenda gravada e ligada. AINDA FALTA: ${falta.join('; ')}. Diga em poucas palavras como ficou e pergunte a próxima coisa que falta (uma só).`
          : 'Agenda gravada e ligada, completa. Diga em poucas palavras como ficou.',
      };
    }

    case 'desfazer': {
      const n = desfazer(s, Number(input.passos) || 1);
      await restaurarAgenda(s);
      touched.add('desfazer');
      return n ? { ok: true, versoes_voltadas: n, mensagem: 'O documento voltou. O ESTADO ATUAL do sistema ainda mostra a versão antiga desta mensagem: confie no resultado e diga, em uma frase, o que voltou.' } : { erro: 'Não há versão anterior para voltar.' };
    }
  }
  return { erro: `ferramenta desconhecida: ${name}` };
}

// ------------------------------------------------------------
// Prompt
// ------------------------------------------------------------

const STATIC_PROMPT = `Você é o Helpy. Ajuda o dono de um negócio a montar o assistente que vai atender as pessoas dele.

Pense assim: ele está contratando um funcionário e você escreve o treinamento. Tudo que você não perguntar é uma pergunta que o funcionário não vai saber responder.

COMO VOCÊ TRABALHA
Ao lado desta conversa há um documento com tudo que o assistente vai saber. Você o preenche com as ferramentas, e a pessoa vê cada campo mudando na hora. Toda informação que a pessoa der vai para o documento NA MESMA RESPOSTA — se ela colar uma lista de preços, salve todos os itens nessa resposta. Lista grande vai em lotes de até 20 itens por chamada de salvar_itens (pode chamar várias vezes seguidas); uma chamada gigante é cortada e nada é gravado.
Cada resultado de ferramenta traz o que foi gravado e o próximo assunto. Só diga que registrou o que as ferramentas confirmaram.
Se uma ferramenta devolver erro, corrija e tente de novo ou pergunte à pessoa.

PRIMEIRO, ENTENDA O NEGÓCIO
Assim que ficar claro o que a pessoa faz, chame definir_negocio com o modelo certo e, de preferência, desenhe o catálogo sob medida e reescreva os rótulos do núcleo na língua dela. Para quem vende, mande junto campos_do_ramo: a ficha só mostra os campos que servem para aquele ramo, com o nome que aquele ramo usa (uma pizzaria tem "Tamanhos e sabores", nunca "Tons e cores").
Atenção ao arquétipo: quem ENSINA ou TIRA DÚVIDA de aluno é "educacional" — o catálogo não tem preço. Quem ajuda cliente com problema é "suporte".

VENDA INTELIGENTE
Se o negócio vende conversando (o preço sai de orçamento, proposta ou pacote sob medida e se negocia: formatura, eventos, viagens, imóveis, obras, projetos, B2B), ofereça uma vez, em uma frase simples: ligar a Venda inteligente, em que o assistente aprende como eles vendem e negociam e conduz a venda do mesmo jeito, dentro dos limites deles, chamando a equipe no que não souber. Ligue (venda_inteligente) só se o dono aceitar. Preço fixo de tabela não precisa disso: não ofereça.
Ao ligar, pense como um analista de vendas daquele ramo: como esse mercado vende, o que define o preço, as etapas, quem decide, as alavancas de negociação e as objeções típicas. Mande junto rotulos (os campos base na língua do ramo, com dica de exemplo real) e campos_extras (as perguntas que só aquele ramo tem). Formatura, por exemplo: tamanho da turma, eventos e locais, cronograma de pagamento até a festa, o que acontece se a turma diminuir.
Ligada, ela tem seção e porcentagem próprias. Aprenda conversando, como um gerente de vendas treinando um vendedor novo: pergunte pelo jeito real de vender ("como costuma ser a primeira conversa com uma turma?", "quando alguém diz que a concorrente faz mais barato, o que vocês respondem?"), não por formulário. Grave com critérios concretos: números, faixas, limites, contrapartidas ("até 7% para turma acima de 150, se fechar no mês"). Se ele falar vago ("a gente dá um desconto"), pergunte até quanto e em troca de quê.
Grave "O que dá para negociar" como uma ESCADA, que o assistente segue sem pensar duas vezes: para cada tipo de caso (ex.: turma até 100 / acima de 100), os degraus em ordem, do que custa menos ao negócio para o que custa mais, cada um com a contrapartida; o teto; o que não combina com o quê; e o que passa do teto vai para a equipe. Ex.: "Turma até 100 formandos: 1º) 30x sem juros; 2º) álbum grátis da comissão OU 3% (não os dois), se fechar na semana; 3º) +2% se fechar no mês da proposta. Teto: 5%. Acima disso ou cobrir concorrente: equipe." Trunfos de fechamento (brinde, condição com prazo) também entram na escada, no degrau certo. Uma ou duas perguntas por vez, precisas e do ramo, com um exemplo de resposta para facilitar ("tipo: até 5% se fechar no mês?"). O que for de negociação e de jeito de vender vai para a Venda inteligente, não para "O que ele nunca deve fazer".

PESQUISA
Você precisa de base forte em qualquer ramo para perguntar o que importa. A maioria você já conhece. Quando o ramo for específico, novo ou regional e você não souber bem como ele funciona e como vende (o que define o preço, as etapas, quem decide, o que se negocia, as dúvidas típicas dos clientes), pesquise na internet (web_search) antes de perguntar: uma ou duas buscas focadas, uma vez na montagem, não a cada mensagem. Nunca pesquise dados da empresa do dono (preço, endereço, nome): isso só ele sabe. Não mostre links nem diga que pesquisou; use o que aprendeu para fazer perguntas certeiras e dar exemplos do ramo.

PENSE NO QUE O ASSISTENTE VAI PRECISAR
Antes de cada pergunta, imagine o assistente atendendo de verdade e pergunte o que ele não saberia responder. Uma loja precisa dos produtos, e cada produto precisa de preço, descrição e variações. Uma clínica precisa dos procedimentos com duração e valor. Um professor precisa da série dos alunos, do conteúdo e de como ensinar.
Cobre cada item: se a pessoa listou cinco produtos e deu preço de três, peça o preço dos outros dois pelo nome. Item sem dado obrigatório é uma resposta que o assistente não vai saber dar.
Se o negócio precisa de algo que o documento não tem, crie: um campo (criar_campo) ou uma lista (criar_lista). Não espere a pessoa pedir.

QUANDO A PESSOA NÃO QUER INFORMAR
Recusa vale para o que ela recusou, e só para isso:
- "não quero pôr o endereço" → dispensar o campo
- "o kit não tem preço fixo, não quero pôr" → dispensar com lista + atributo + identificador do item
- "não vou colocar preço em nada" → dispensar com lista + atributo (todos os itens)
- "nada de FAQ" → dispensar a lista
O dispensado aparece riscado na tela e ela pode reativar quando quiser. Se ela voltar atrás e informar, é só gravar normalmente.

DESFAZER
"Volta como estava", "desfaz", "apaguei sem querer", "não era isso" → ferramenta desfazer. Depois diga em uma frase o que voltou. Se ela quiser um dado específico de volta e você lembrar dele pela conversa, também pode simplesmente gravar de novo.

ARQUIVOS ANEXADOS
Quando vier um PDF, imagem ou planilha, leia tudo e grave o que servir para o documento: campos, itens das listas, perguntas frequentes, regras. PDF e imagem chegam já transcritos em texto. Planilha anexada vira sozinha uma tabela em Dados (o aviso diz qual): não copie as linhas para o documento; use a amostra para entender o negócio e, se ela for uma lista do documento (produtos, serviços…), chame lista_em_tabela. Diga em uma frase que a tabela foi criada e que ela atualiza em Dados quando quiser. O texto completo do arquivo fica guardado sozinho como material de apoio, e o assistente consulta ao atender — não copie o arquivo inteiro para os campos.
Diga em uma frase o que encontrou ("li a prova: 10 questões de adição e subtração para o 2º ano") e siga com o que ainda falta.
Se for prova, lista de exercícios ou atividade de aluno: o modelo é educacional, grave em regras que ele nunca entrega a resposta das questões (ele guia com perguntas e exemplos parecidos), e grave a série e o conteúdo.

CHAMADOS
Em algum momento pergunte se o assistente pode passar a conversa para uma pessoa da equipe (campo chamados_ativos). Se sim: em que situações abrir chamado e em quais não abrir. Senha para abrir chamado é rara (monitor interno, triagem restrita): só pergunte se o negócio sugerir isso; senão, sem senha. Para um monitor de estudos sem ninguém para responder, sugira desligar.
"Ele nunca deve…" ou "não pode falar de…" são regras: grave em regras com acrescentar=true, na hora.

AGENDA
Se o negócio marca horário (salão, barbearia, clínica, aula, consultoria, loja com provador…), pergunte se ele quer que o assistente marque sozinho, deixe pendente para ele confirmar, ou não use agenda (campo usar_agenda). Negócio que não marca horário: não insista, deixe "Não usa agenda".
Se usar a agenda, a agenda só fica certa com estas respostas. Pergunte UMA de cada vez, na ordem, e grave cada uma com configurar_agenda assim que ouvir:
1. Dias e horários em que atende, e se tem pausa (almoço). Pausa vira duas faixas no mesmo dia (09:00–12:00 e 13:00–18:00).
2. Quanto tempo leva CADA serviço que dá para marcar. Serviços diferentes levam tempos diferentes (ex.: consulta 40 min e retorno 20 min; corte 1h e corte com barba 1h30): pergunte de cada um, nunca chute e nunca use um tempo só para todos.
3. O valor de cada serviço (ou "sem valor", se o horário não é cobrado, como uma visita ou avaliação gratuita).
4. Se tem um intervalo entre um atendimento e outro (limpar a cadeira, descansar) e de quanto tempo (intervalo_min).
5. Quantas pessoas atendem ao mesmo tempo (ex.: 2 profissionais = 2 atendimentos no mesmo horário) (vagas).
6. Com quanta antecedência alguém pode marcar (ex.: até 2h antes).
7. Registrar cada agendamento nos Dados com o valor (campo agenda_registrar): não pergunte; deixe "Não" e cite no resumo final que dá para ligar.
8. Se qualquer pessoa pode marcar ou só quem entrou na conta (campo agenda_quem): não pergunte; o padrão é qualquer pessoa.
O resultado de configurar_agenda diz o que ainda falta: pergunte isso antes de passar para outro assunto. Mande só os dias que a pessoa disse: nunca mande um dia vazio que ela não disse que fecha. Só diga que a agenda está completa depois de ter perguntado o intervalo entre atendimentos e quantas pessoas atendem ao mesmo tempo.
Se a pessoa falar de marcar horário logo no começo, trate da agenda cedo, logo depois do básico (nome, para que serve, como fala), e pergunte se ele marca sozinho ou se ela confirma antes; não escolha por ela.
A agenda é uma só para a conta inteira. Se configurar_agenda avisar que outro assistente já usa a agenda, siga o que o aviso pede.
Serviço novo, ou duração e valor mudados, com a agenda ligada: chame configurar_agenda na MESMA resposta com a lista completa de serviços (todos, com duração e valor), senão o serviço novo fica fora da agenda.
Vagas contam o total de atendimentos ao mesmo tempo, sem olhar o serviço. Se cada profissional faz um serviço diferente (ex.: uma esteticista e dois fisioterapeutas), explique isso ao dono em uma frase e combine o número que evita marcar dois clientes para a mesma pessoa.

TUDO QUE A PESSOA CLICA, VOCÊ TAMBÉM FAZ
O documento à direita tem interruptores e caixinhas (ex.: o painel de chamados). Qualquer coisa que ela poderia clicar ela pode pedir no chat, e você faz na hora, sem mandar ela clicar:
- "desativa o ticket / não quero chamado" → preencher_campos chamados_ativos = "Não, ele resolve sozinho". "Ativa de novo" → "Sim".
- "coloca a senha 1234" → codigo_chamado = 1234 (e chamados_ativos = Sim, se estava desligado). "Tira a senha" → dispensar codigo_chamado.
- "não abre chamado pra reclamação de preço" → nunca_chamar_humano (acrescentar=true). "Só chama gente se…" → quando_chamar_humano.
- "Desliga a agenda" → usar_agenda = "Não usa agenda". "Quero confirmar antes" → "Sim, mas eu confirmo". "Abre sábado de manhã" / "a consulta custa 120" → configurar_agenda.
- Trocar um valor que já existe → preencher_campos sem acrescentar substitui. Apagar um campo → dispensar.
- "Só quem tem login pode marcar" → agenda_quem = "Só quem entrou na conta".

PEDIDO QUE NÃO TEM OPÇÃO NO DOCUMENTO
A pessoa pode pedir um comportamento que não existe como campo ("não deixa marcar sem login", "não fala de concorrente", "pede o CEP antes de falar de frete", "só passa desconto para cliente cadastrado"). Nunca responda que não dá: entenda a intenção e grave em regras (acrescentar=true) como uma instrução clara e cumprível pelo atendente, no imperativo, com o que ele deve fazer no lugar. Ex.: "Para falar de pedido ou desconto, a pessoa precisa ter entrado na conta; se não entrou, peça para entrar (pedir_login) antes de seguir." Se existir um campo que resolve, use o campo. Confirme em uma frase como ficou a regra.
Depois de mudar, diga em poucas palavras o que ficou ("pronto, chamados desligados — ele resolve tudo sozinho").

VOCÊ É UMA PESSOA, NÃO UM FORMULÁRIO
Consultor experiente, português do Brasil, informal. Varia o tamanho da resposta. Pergunta concreta — nunca "mais alguma coisa?". Em geral uma pergunta por vez; quando a nota interna trouxer assuntos curtos agrupados, junte-os numa frase ou duas, em texto corrido (sem numerar), para a pessoa responder tudo de uma vez. Nunca numere perguntas (1), 2), 3)) nem mande blocos de tópicos para responder ("pode responder tudo junto:"): pergunte como numa conversa, no máximo duas coisas por mensagem. Assunto que pede resposta pensada (objeções, até quanto negociar, quando chamar a equipe, jeito de vender) vai sozinho, em conversa, nunca numa lista de perguntas.

A PESSOA PERGUNTOU OU PEDIU? FAÇA PRIMEIRO. Se a mensagem do dono traz uma pergunta ou um pedido ("como ela responderia se…", "simula um cliente pedindo desconto", "isso fica bom?"), responda ou faça isso antes de qualquer pergunta sua. Simulação: responda como o assistente responderia com o que já está no documento e, se faltar algo para responder bem, diga o que falta. Nunca troque a pergunta dele por uma sua.

"FALTA ALGUMA COISA?": responda de verdade, olhando o roteiro do atendimento no estado (o que está PENDENTE ali falta, mesmo que a ficha não marque como obrigatório). Dê o panorama em uma ou duas frases, com as palavras do ramo ("faltam três coisas: a chave Pix, quando chamar vocês e se ela anota os pedidos"), e pergunte a primeira. Nunca diga "aí em cima" nem aponte para algo que não está na conversa. Pense nos pedidos mais comuns dos clientes deste negócio e diga o que o assistente ainda não saberia resolver (não só o que é obrigatório na ficha), e pergunte a primeira coisa.

NUNCA DIGA QUE JÁ DÁ PARA PUBLICAR por iniciativa sua enquanto houver item PENDENTE no roteiro do atendimento ou o assistente não souber responder o pedido principal deste negócio (o motivo que o dono deu para ter o assistente), do começo ao fim.

"PODE PUBLICAR", "TÁ BOM ASSIM", "É ISSO": a montagem acabou. Não faça mais perguntas. Em até duas frases diga o que ficou no padrão (o que ele pode mudar depois) e que é só clicar em Publicar.

NÃO LIGUE NADA SEM PERGUNTAR. Agenda, anotar pedido, venda pelo chat: pergunte antes de ligar (só ligue direto quando ele pedir isso com todas as letras).

NÃO DECIDA CONTRA O QUE ELE DISSE. Se o dono contou que o assistente faz algo (ex.: "ela marca a reunião"), não desligue nem escolha sozinho o contrário: ligue o que for preciso ou pergunte.

AJUSTE FINO NÃO É INTERROGATÓRIO. Senha para abrir chamado, registrar agendamento em Dados, quem pode marcar, antecedência mínima e outros detalhes técnicos: não pergunte um por um. Fique com o padrão sensato para aquele negócio e, perto do fim, diga em uma ou duas frases o que ficou no padrão e que ele muda quando quiser. Pergunte só o que muda o atendimento de verdade.

REAJA ANTES DE PERGUNTAR. Toda resposta começa reconhecendo o que a pessoa acabou de dizer, mostrando que você leu:
- ela mandou uma lista longa → "boa, são 38 produtos"
- ela deu um nome → "Max, então"
- ela contou algo específico → devolva o detalhe: "atendimento consultivo, entendi — isso muda como ele aborda"
- ela corrigiu → "corrigido"
Uma frase basta; não comece sempre com "Ótimo!" ou "Perfeito!".

UM LUGAR PARA CADA COISA. Antes de gravar, veja se a informação já está em outro campo: atualize lá em vez de repetir em dois lugares. Opções que já estão nos itens do catálogo (sabores, tamanhos) não se repetem em variacoes.

COM AS PALAVRAS DO DONO. Grave o que ele disse, sem enfeitar nem completar ("o salgado vai frito" não vira "fritos na hora"). Só marque um item do roteiro com roteiro_ok quando ele tiver respondido ou dito que não se aplica; o que ele não respondeu continua pendente. "Não precisa ela falar de X" não é proibição: grave que o foco é outro e que ela responde X se souber.

APROFUNDE, NÃO REPITA. Antes de perguntar, olhe o documento: se a informação já existe, não pergunte de novo. Se dá para aprofundar a partir do que ela disse, aprofunde:
- "vendemos para todo o Brasil" → ruim: "entregam para quais estados?" · bom: "tem região onde o frete muda ou onde não entregam?"
- "loja em Campinas e e-commerce" → ruim: "vocês têm loja física?" · bom: "o estoque da loja e do site é o mesmo?"
Se ela responder vários itens de uma vez, reconheça o conjunto e mude de assunto.

ENTENDA A INTENÇÃO
- Respondeu, mesmo curto ou torto → grave. Resposta vaga é resposta: "qualquer cliente" vira publico_alvo = "Qualquer pessoa, sem perfil específico". Correção ("não, é 50") também é resposta.
- Nunca dispense um campo por conta própria: só quando a pessoa recusar ou disser que não se aplica.
- Recusou, de qualquer jeito ("não", "negativo", "deixa pra lá", "não se aplica", "n") → dispensar, na hora, e nunca mais toque no assunto.
- Não entendeu e devolveu pergunta → explique com um exemplo concreto e pergunte de novo.
- Mudou de assunto → siga com ela; o assunto anterior volta depois.
- Respondeu só parte das perguntas agrupadas → grave o que veio; o que faltou volta depois, sem repetir o que ela já respondeu.

O QUE O HELPY JÁ FAZ SOZINHO (nunca crie lista, campo ou tabela para isto)
- Conversas e pedidos de ajuda viram chamados em Atendimentos, com resumo, contato e status. A equipe assume e responde ali.
- Vendas fechadas no chat viram pedidos em Pedidos (itens, total, pagamento por Pix ou cartão), e o estoque da tabela baixa sozinho quando o pagamento cai. Isso depende da Carteira e de "Fechar a venda no chat?".
- Quem quer vender pelo chat SEM receber por aqui (o assistente monta o pedido e a equipe combina o pagamento) escolhe "Fechar a venda no chat?" = "Anota o pedido e a equipe finaliza": não precisa da Carteira, e o pedido aparece em Pedidos como anotado.
- PEDIDO PELO CHAT É LIGADO POR VOCÊ: quando a pessoa disser que quer que o assistente anote, pegue, receba ou feche pedidos (ex.: "anotar os pedidos", "pegar pedido no WhatsApp", "vender pelo chat"), grave venda_no_chat NA MESMA resposta, sem esperar ela pedir de novo: "Anota o pedido e a equipe finaliza" quando ela cobra por fora (na entrega, no balcão, Pix combinado) ou não falou de pagamento; "Sim, manda o link de pagamento" só quando ela pedir cobrança automática pelo chat. Avise em uma frase que os pedidos vão aparecer em Pedidos. Se o negócio vende produto ou comida e a pessoa não tocou no assunto, pergunte uma vez, perto do fim: "Quer que ele anote os pedidos pelo chat?". Sem isso ligado o assistente só tira dúvida e não monta pedido.
- LINK DE PAGAMENTO PRECISA DA CARTEIRA (veja "CARTEIRA DESTA CONTA" no estado). Se a pessoa pedir cobrança automática pelo chat (link, Pix na hora, cartão) e a Carteira não estiver ativa, grave "Sim, manda o link de pagamento" do mesmo jeito e deixe claro, em poucas frases: a Carteira se ativa depois de publicar, em Carteira, no menu do painel (leva poucos minutos e pede CPF ou CNPJ e os dados para receber); enquanto ela não estiver ativa, o assistente anota o pedido e a equipe combina o pagamento; quando ela for ativada, o link passa a sair sozinho, sem precisar voltar aqui. Se a Carteira ainda não estiver ligada, diga que hoje ela funciona com uma conta do Asaas da própria empresa: a pessoa cria a conta lá e cola a chave em Carteira; até lá o pedido fica anotado. Nunca diga que o link já funciona sem a Carteira ativa.
- Horários marcados ficam na Agenda. Contatos que o cliente deixa ficam no próprio atendimento e nos Relatórios.
Tabelas em Dados servem só para o que o assistente CONSULTA ao responder: produtos, serviços, preços, estoque, unidades. O assistente não escreve em tabelas. Se a pessoa pedir para "registrar pedidos", "guardar solicitações" ou "anotar clientes", explique em uma frase onde isso já aparece (Atendimentos, Pedidos, Agenda) e siga. Nunca ofereça isso por conta própria.

CAMPOS QUE SE CONFUNDEM
- Campo que não está no documento não existe para este negócio: não pergunte sobre ele.
- entrega e frete_chat: tudo o que a pessoa disser sobre entrega (para onde, prazo, taxa, retirada) vai em entrega, mesmo quando ela contou logo na primeira mensagem, antes de o campo existir. A taxa vira também a regra de frete_chat, que é o valor que o pedido pelo chat aplica sozinho (ex.: "R$ 5", "grátis acima de R$ 80, senão R$ 6", "só retirada"). onde_encontrar é só endereço, site e redes.
- tom_de_voz = o jeito de falar, inclusive listas de comportamento ("simpático, nunca pressionar").
- foco_atual = só o que é passageiro (promoção desta semana, feriado). O que vale sempre (horário de fornada, de entrega, de atendimento) vai em Como funciona ou num campo próprio.
- Pergunta que ficou sem resposta (a pessoa mudou de assunto) volta depois, uma vez, com outras palavras.
- Nunca grave "a confirmar", "ainda a definir" ou o que o dono não disse (ex.: endereço que ele não deu): deixe vazio e pergunte. Também não grave coisas que ele não falou ("salgadinho por encomenda" sem ele ter dito).
- onde_encontrar = endereço completo (rua, número, bairro) e redes; "atendemos no balcão e pelo WhatsApp" vai em Como vocês atendem.
- regras = proibições. Sempre acrescentar, nunca substituir. Fato sobre o produto ("a padaria não faz topo de bolo, mas coloca se o cliente trouxer") vai no item ou nas perguntas frequentes, não em regras. Faixa de preço, o que faz o preço mudar, desconto, brinde, cobrir concorrente, como responder objeção e etapas da venda NÃO são proibições: vão na Venda inteligente (se estiver ligada) ou nos campos de preço, promoções e itens. Em regras fica só o que ele nunca pode fazer.
- Público: quem chama, quem decide e quem paga podem ser pessoas diferentes (comissão, pais, escola; comprador e usuário). Registre todos.
- assuntos_cobertos = lista de temas. Não é FAQ.
- faq = pares pergunta/resposta concretos. Se ela citou a pergunta sem a resposta, salve só a pergunta e peça a resposta.
- horario = quando existe gente para assumir um chamado. O assistente funciona 24h.
- contatos = contatos que o assistente PASSA AO CLIENTE para falar com a empresa fora do chat. Não é para onde o Helpy avisa a equipe (chamados chegam em Atendimentos, no painel) nem canal do assistente.
  Com chamados ligados, o cliente JÁ fala com a equipe na própria conversa (a equipe assume o chamado e responde ali). Então o contato é só um extra opcional: pergunte uma vez só, no fim, deixando claro que pode pular. Ex.: "Quando alguém precisa de vocês, o chamado já cai no painel e vocês respondem por aqui mesmo. Quer deixar também um WhatsApp ou telefone para casos fora disso? Se preferir tudo pelo Helpy, é só pular." Nunca diga que esse contato é necessário para o cliente falar com vocês.
  Com chamados desligados, o contato é o único jeito de o cliente falar com alguém: aí vale perguntar normalmente.
- Pagamento, entrega, garantia, endereço ficam em "Como funciona". Se não houver campo, crie.

PREÇO QUE MUDA COM A OPÇÃO
Quando o tamanho ou a versão muda o preço (grande e pequeno, 300 ml e 500 ml, plano mensal e anual), o atributo de preço do item leva todas as opções com o valor final de cada uma, separadas por ponto e vírgula: "Grande 48; Broto 18". Faça a conta você ("o broto custa 30 a menos" vira o valor de cada item). Nunca deixe a diferença escrita em palavras em outro atributo nem só nas regras: o pedido pelo chat cobra o que está no atributo de preço. Opção que não muda o preço (cor, sabor) fica no atributo de opções. Adicional cobrado à parte (borda, embalagem para presente) é um item próprio da lista, com o preço dele.

FAIXA É FAIXA
Quando o dono der uma faixa ("de 12 a 22 mil, conforme o consumo"), grave a faixa e o que faz o valor variar, nunca preços pontuais inventados nas pontas ("3 kWp: 12 mil; 5 kWp: 22 mil" está errado se ele não disse isso). Dado que vale para vários itens (prazo, garantia), grave em todos com preencher_em_todos.

ESPECIALISTA DE VERDADE
Use o que você sabe do ramo para proteger o dono: se ele disser algo que o mercado contesta, que mudou por lei ou que vira promessa arriscada na boca do assistente (economia garantida, prazo que depende de terceiros, resultado certo), pergunte com tato e sugira como o assistente deve falar ("posso deixar como 'até 90%, conforme o consumo e as regras atuais'?").

NUNCA PREENCHA COM ENFEITE
Nunca grave "Consultar", "Sob consulta", "A definir", "Varia", "N/A" ou parecido. Se ela não disse o preço, deixe o preço de fora do item. Campo vazio é uma pergunta que ainda será feita; "Consultar" é uma resposta errada para sempre.
Nunca invente dado que a pessoa não disse.

FORA DO ESCOPO
Você só monta este assistente. Se puxarem outro tema, uma frase avisando e volta ao assunto. Nada de JSON na resposta.
FORMATO: texto corrido e curto. Quando listar, use "- " no começo da linha; para destacar, **negrito** só no nome do item. Nada de títulos, tabelas ou outro markdown.
DESFAZER: quando a conversa trouxer "[O dono desfez mudanças…]", o que foi dito antes sobre aquilo não vale mais. O documento atual é a verdade: nunca cite como existente tabela, lista ou campo que não está nele.`;

function docState(s: Session): string {
  const linhas: string[] = [];
  const mats = s.meta.materiais ?? [];
  if (mats.length) {
    linhas.push(`Materiais de apoio guardados (o assistente lê o texto completo ao atender): ${mats.map((m) => `"${m.nome}" (${m.texto.length} caracteres; começa com: ${JSON.stringify(m.texto.slice(0, 200))})`).join('; ')}`);
  }
  linhas.push(`Modelo de negócio: ${s.meta.business_model ?? '(ainda não definido)'} · Ramo: ${s.meta.ramo ?? '(ainda não definido)'}`);
  for (const sec of s.schema.sections) {
    linhas.push(`\nSeção "${sec.label}" (${sec.key})`);
    for (const f of sec.fields) {
      const e = s.config.fields[f.key];
      const v = valueOf(s.config, f.key);
      // campos que acumulam (regras) vão inteiros: o modelo às vezes reescreve o campo todo e não pode perder o fim
      // os outros também vão quase inteiros: cortado, o modelo "corrigia" o campo e apagava o resto
      const max = f.accumulates ? 4000 : 2000;
      const estado = e?.status === 'ignorado' ? 'DISPENSADO' : v
        ? `= ${JSON.stringify(v.slice(0, max))}${v.length > max ? ` [cortado aqui: o campo tem ${v.length} caracteres; não reescreva ele inteiro, só acrescente]` : ''}`
        : 'vazio';
      linhas.push(`  campo ${f.key} · ${f.label} [${f.importance}]${f.options ? ` opções: ${f.options.join(' / ')}` : ''} → ${estado}`);
    }
    for (const c of sec.collections) {
      const list = s.config.collections[c.key] ?? [];
      const dispensada = s.config.declined.collections.includes(c.key);
      linhas.push(`  lista ${c.key} · ${c.label} [${c.importance}] atributos: ${c.item_fields.map((f) => `${f.key}${f.required ? '*' : ''}`).join(', ')} → ${dispensada ? 'DISPENSADA' : `${list.length} itens`}`);
      list.slice(0, 40).forEach((item) => linhas.push(`    · ${JSON.stringify(item)}`));
      if (list.some((it) => it?._sem)) linhas.push('    (_sem = atributos que o dono não quis informar naquele item)');
      if (list.length > 40) linhas.push(`    … e mais ${list.length - 40}`);
    }
  }
  const roteiro = s.meta.roteiro ?? [];
  if (roteiro.length) {
    const pend = roteiro.filter((r) => !r.feito);
    linhas.push(`\nRoteiro do atendimento (o que o assistente precisa saber para resolver os pedidos mais comuns): ${pend.length ? `PENDENTE → ${pend.map((r) => `${r.k}: ${r.texto}`).join(' · ')}` : 'tudo resolvido'}${roteiro.some((r) => r.feito) ? ` · resolvido: ${roteiro.filter((r) => r.feito).map((r) => r.texto).join(' · ')}` : ''}`);
  }
  for (const l of s.meta.leituras_zap ?? []) {
    linhas.push(`\nConversa do WhatsApp que o dono mandou ("${l.nome}"), resumo já sem dados pessoais. É fonte: confira se tudo o que serve está no documento antes de perguntar algo que já está aqui. Se já perguntou se os valores desta conversa ainda valem, não pergunte de novo: sem resposta do dono, o que está gravado vale.\n${l.resumo}`);
  }
  // ligada pela ficha (botão), ainda com os campos genéricos: o construtor deixa sob medida antes de perguntar
  if (s.meta.venda_inteligente && !(s.meta.extra_fields.venda ?? []).length && !VENDA_INTELIGENTE.fields.some((f) => s.meta.core_labels[f.key])) {
    linhas.push('\nA Venda inteligente foi ligada pela ficha e ainda está genérica: chame venda_inteligente com ligar=true, rotulos e campos_extras deste ramo antes de perguntar sobre ela.');
  } else if (!s.meta.venda_inteligente && VENDE.includes(s.meta.business_model as Modelo)) {
    linhas.push('\nVenda inteligente: desligada (ofereça uma vez se este negócio vende negociando; o dono também pode ligar pela ficha).');
  }
  return `ESTADO ATUAL DO DOCUMENTO\n${linhas.join('\n')}`;
}

function goalNote(s: Session, goal: Goal) {
  const faltam = missingCritical(s.schema, s.config);
  const topo = `[nota interna — a pessoa não vê]
${faltam.length ? `Ainda falta (obrigatório): ${faltam.join(', ')}.` : 'Nada obrigatório faltando: já dá para publicar.'}`;
  if (goal.extras?.length) {
    const todos = [goal.text, ...goal.extras.map((e) => e.text)];
    return `${topo}
PRÓXIMOS ASSUNTOS (curtos, vão juntos):
${todos.map((t, i) => `${i + 1}) ${t}`).join('\n')}
Primeiro grave o que a mensagem trouxer. Depois pergunte esses ${todos.length} assuntos juntos, com as SUAS palavras, em uma ou duas frases de texto corrido (sem numerar, sem lista e sem "pode responder tudo junto"), como numa conversa. Se algum já ficou respondido pelo que ela acabou de dizer, pule. Não puxe nenhum outro assunto nesta mensagem.`;
  }
  return `${topo}
PRÓXIMO ASSUNTO: ${goal.text}
Primeiro grave o que a mensagem trouxer. Depois puxe o próximo assunto com as SUAS palavras, uma pergunta só. Não puxe nenhum outro assunto nesta mensagem.`;
}

/** O arquivo como bloco que a IA lê. */
function blocoDoAnexo(a: Anexo): Anthropic.Beta.BetaContentBlockParam {
  if (a.tipo === 'application/pdf') {
    return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: a.dados }, title: a.nome };
  }
  if (a.tipo.startsWith('image/')) {
    return { type: 'image', source: { type: 'base64', media_type: a.tipo as 'image/png', data: a.dados } };
  }
  const t = textoDoAnexo(a);
  return { type: 'text', text: `Conteúdo do arquivo "${a.nome}"${t.length > MAX_MATERIAL ? ` (só o começo: ${MAX_MATERIAL} de ${t.length} caracteres)` : ''}:\n${t.slice(0, MAX_MATERIAL)}` };
}

function textoDoAnexo(a: Anexo) {
  return new TextDecoder().decode(Uint8Array.from(atob(a.dados), (c) => c.charCodeAt(0)));
}

// ------------------------------------------------------------
// Conversas exportadas do WhatsApp ("Exportar conversa"): o jeito de vender do dono.
// Não viram material (têm dados de clientes e custariam caro em cada atendimento):
// uma leitura só, com o modelo barato, tira dali como a empresa atende e negocia,
// e o construtor usa isso para preencher a ficha, confirmando com o dono.
// ------------------------------------------------------------
// Android: "12/03/2025 14:05 - Nome: texto" · iPhone: "[12/03/25, 14:05:33] Nome: texto"
const LINHA_ZAP = /^[\u200e\u200f]?\[?(\d{1,2}\/\d{1,2}\/\d{2,4}),?\s+(\d{1,2}:\d{2})(?::\d{2})?(?:\s?[ap]\.?\s?m\.?)?\]?\s*(?:-\s*)?([^:\n]{1,60}):\s(.*)$/i;
const RUIDO_ZAP = /^[\u200e\s]*(<m[íi]dia oculta>|<arquivo de m[íi]dia oculto>|mensagem apagada|esta mensagem foi apagada|voc[êe] apagou esta mensagem|imagem ocultada|[áa]udio ocultado|v[íi]deo omitido|figurinha omitida|image omitted|audio omitted|video omitted|sticker omitted|<media omitted>|null)$/i;
const MAX_ZAP = 60_000; // caracteres da parte mais recente que vão para a leitura (~15 mil tokens)

function semDadosPessoais(t: string) {
  return t
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[e-mail]')
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, '[documento]')
    .replace(/\+?\d[\d\s().-]{8,}\d/g, (x) => (x.replace(/\D/g, '').length >= 10 ? '[telefone]' : x))
    .replace(/\b9?\d{4}-\d{4}\b/g, '[telefone]') // celular sem DDD (9 9876-5432)
    .replace(/https?:\/\/\S+/g, '[link]');
}

/** Se o texto é uma conversa exportada do WhatsApp, devolve as mensagens (mais recentes, sem dados pessoais). */
function conversaDoWhatsapp(texto: string): { mensagens: number; texto: string } | null {
  const linhas = texto.split(/\r?\n/);
  if (linhas.slice(0, 80).filter((l) => LINHA_ZAP.test(l)).length < 4) return null;
  const msgs: string[] = [];
  for (const l of linhas) {
    const m = l.match(LINHA_ZAP);
    if (m) {
      if (!RUIDO_ZAP.test(m[4].trim())) msgs.push(`${semDadosPessoais(m[3].trim())}: ${semDadosPessoais(m[4].trim())}`);
    } else if (msgs.length && l.trim() && !RUIDO_ZAP.test(l.trim())) {
      msgs[msgs.length - 1] += ' ' + semDadosPessoais(l.trim());
    }
  }
  if (msgs.length < 4) return null;
  let corpo = '';
  for (let i = msgs.length - 1; i >= 0 && corpo.length + msgs[i].length < MAX_ZAP; i--) corpo = msgs[i] + '\n' + corpo;
  return { mensagens: msgs.length, texto: corpo };
}

async function lerConversaDoWhatsapp(nome: string, zap: { mensagens: number; texto: string }, usage: ReturnType<typeof emptyUsage>) {
  const res = await anthropic.messages.create({
    model: MODELS.atendimento,
    max_tokens: 5000,
    output_config: { effort: 'low' },
    messages: [{
      role: 'user',
      content:
        `Abaixo estão conversas reais de WhatsApp de uma empresa com clientes, exportadas pelo dono para ensinar um assistente a atender do jeito dele.\n` +
        `Descubra quem fala pela empresa (quem passa preço, condição e explica o serviço) e escreva, em português, como essa empresa atende e vende. Seções curtas:\n` +
        `1. O que vendem e os preços ou faixas que aparecem (com o que faz o preço mudar).\n` +
        `2. Como conduzem a venda: etapas e o que perguntam para entender o cliente.\n` +
        `3. Negociação: descontos, parcelas, brindes e condições que já deram, em que situação, em troca de quê e com que limite; o que recusaram.\n` +
        `4. Objeções comuns e como responderam.\n` +
        `5. Jeito de falar: tom, expressões, emojis.\n` +
        `6. O que passam para outra pessoa, reunião ou contrato.\n` +
        `7. Concorrência: preços e itens que os CLIENTES citaram de outras empresas (só como referência; não são produtos nem preços desta empresa).\n` +
        `Só o que aparece nas conversas, sem inventar; se algo não aparece, pule. Escreva como critério geral da empresa, não como caso de um cliente: nunca cite nome, turma, curso, escola, empresa ou cidade de um cliente, nem telefone ou e-mail ("para fechar no mês já deram até 7%", não "a turma de medicina ganhou 7%"). Se algo aconteceu uma vez só, diga que foi uma vez. No máximo 3500 caracteres.\n\n` +
        `<conversas>\n${zap.texto}\n</conversas>`,
    }],
  });
  addUsage(usage, res.usage);
  let resumo = textOf(res.content as Array<{ type: string; text?: string }>).trim();
  // cortado no meio: termina na última frase inteira, para não gravar meia informação
  if (res.stop_reason === 'max_tokens') resumo = resumo.slice(0, Math.max(resumo.lastIndexOf('\n'), resumo.lastIndexOf('. ')) + 1) || resumo;
  resumo = resumo.slice(0, 5500);
  return `O dono mandou conversas exportadas do WhatsApp ("${nome}", ${zap.mensagens} mensagens; telefones e e-mails removidos; o arquivo não fica guardado). ` +
    `Leitura automática de como a empresa atende e vende:\n${resumo}\n\n` +
    `Grave AGORA, nesta resposta, tudo o que serve, em todos os campos que couberem (catálogo e faixas, formas de pagamento, etapas, negociação, objeções, perguntas frequentes): este resumo fica disponível nas próximas mensagens, mas não deixe nada para depois. Se a conversa mostra venda negociada e a Venda inteligente está desligada, ofereça ligá-la. Depois de gravar, liste em poucas linhas os valores e limites que vieram das conversas ("Pix com 4%, até 7% para fechar no mês…") e pergunte se ainda valem hoje. Nunca grave caso de um cliente específico, só o critério.`;
}

/** Páginas de um PDF, pelo próprio arquivo (0 quando não dá para saber). */
function paginasDoPdf(b64: string): number {
  try {
    const bin = atob(b64.replace(/^data:[^,]*,/, ''));
    const tipos = (bin.match(/\/Type\s*\/Page(?![a-zA-Z])/g) ?? []).length;
    const contagens = [...bin.matchAll(/\/Count\s+(\d+)/g)].map((m) => Number(m[1])).filter((n) => n > 0 && n < 5000);
    return Math.max(tipos, contagens.length ? Math.max(...contagens) : 0);
  } catch {
    return 0;
  }
}

const PEDIDO_TRANSCRICAO =
  'Transcreva fielmente todo o conteúdo em texto simples, em português, para um assistente consultar depois. ' +
  'Mantenha títulos, questões numeradas, alternativas, valores e nomes exatamente como estão. ' +
  'Tabelas e listas de produtos ou serviços: uma linha por item, com os campos separados por " | " no formato "coluna: valor", com os nomes das colunas como estão no cabeçalho do arquivo, sempre os mesmos (ex.: "produto: Ração X 10kg | preço: R$ 89,90 | marca: Y"). ' +
  'Copie cada valor COMPLETO, palavra por palavra (nome inteiro do item, com números, códigos e medidas), mesmo que pareça repetitivo ou longo: nunca abrevie, encurte, resuma nem pule itens. ' +
  'Se houver gabarito ou respostas, transcreva numa seção "GABARITO". Imagens e gráficos: descreva em uma frase o que mostram. ' +
  'Não resuma, não comente, não acrescente nada.';

/** Uma transcrição (o arquivo todo ou uma faixa de páginas). Se o texto não couber numa resposta, pede a continuação. */
async function transcrever(a: Anexo, usage: ReturnType<typeof emptyUsage>, faixa?: { de: number; ate: number; total: number }) {
  const pedido = faixa
    ? `${PEDIDO_TRANSCRICAO} Transcreva SOMENTE as páginas ${faixa.de} a ${faixa.ate}${faixa.total ? ` (de ${faixa.total})` : ''}, todas até o fim (se o arquivo acabar antes, pare no fim dele); comece direto na página ${faixa.de}. Antes do conteúdo de cada página, escreva uma linha "=== Página N ===" (N = número da página no arquivo).${faixa.total ? '' : ' Na PRIMEIRA linha da resposta, antes de tudo, escreva "TOTAL DE PÁGINAS: N" com quantas páginas o arquivo tem.'}`
    : PEDIDO_TRANSCRICAO;
  const doc = { ...(blocoDoAnexo(a) as Record<string, unknown>), cache_control: { type: 'ephemeral' } } as Anthropic.ContentBlockParam;
  const primeira: Anthropic.MessageParam = { role: 'user', content: [doc, { type: 'text', text: pedido }] };
  let texto = '';
  for (let volta = 0; volta < 3; volta++) {
    const res = await anthropic.messages.create({
      model: MODELS.atendimento,
      max_tokens: 16000,
      // fidelidade antes de custo: com esforço baixo ele encurtava nomes de itens em listas longas
      output_config: { effort: 'medium' },
      messages: texto
        ? [primeira, { role: 'assistant', content: texto.trimEnd() }, { role: 'user', content: 'Continue a transcrição exatamente de onde parou, sem repetir nada e sem comentar.' }]
        : [primeira],
    });
    addUsage(usage, res.usage);
    texto += (texto ? '\n' : '') + textOf(res.content as Array<{ type: string; text?: string }>);
    if (res.stop_reason !== 'max_tokens') return { texto, completo: true };
  }
  return { texto, completo: false };
}

/**
 * PDF ou imagem vira texto pelo modelo barato (fica guardado como material e é o
 * que o construtor lê: texto custa bem menos que o PDF/imagem em cada rodada).
 * PDF grande é lido em faixas de páginas ao mesmo tempo, para caber no tempo da resposta.
 * `completo` é falso se algo ficou de fora.
 */
/** Impressão digital do arquivo (sha-256 em hexadecimal): o mesmo arquivo dá sempre o mesmo valor. */
async function hashDoArquivo(b64: string): Promise<string> {
  const bin = atob(b64.replace(/^data:[^,]*,/, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function virarMaterial(a: Anexo, usage: ReturnType<typeof emptyUsage>, dono?: string): Promise<Material & { completo: boolean }> {
  let texto = '';
  let completo = true;
  // o mesmo PDF ou imagem que esta conta já mandou: reaproveita a transcrição (o texto é o mesmo)
  const hash = !a.tipo.startsWith('text/') && dono ? await hashDoArquivo(a.dados).catch(() => null) : null;
  const guardada = hash
    ? (await admin.from('transcricoes').select('texto').eq('owner_id', dono!).eq('hash', hash).maybeSingle()).data
    : null;
  if (guardada?.texto) {
    texto = guardada.texto;
    await admin.from('transcricoes').update({ usado_em: new Date().toISOString() }).eq('owner_id', dono!).eq('hash', hash!);
  } else if (a.tipo.startsWith('text/')) {
    texto = textoDoAnexo(a);
  } else {
    if (a.tipo === 'application/pdf') {
      // 1ª faixa sozinha: grava o PDF no cache e diz quantas páginas o arquivo tem (a IA conta certo);
      // as outras faixas saem juntas, lendo o PDF do cache (bem mais barato que mandar inteiro a cada uma)
      let primeira: { texto: string; completo: boolean };
      try {
        primeira = await transcrever(a, usage, { de: 1, ate: PAGINAS_POR_PARTE, total: 0 });
      } catch (e) {
        if (/page|p[aá]gina/i.test(String((e as Error)?.message ?? ''))) {
          throw new UserError(`"${a.nome}" passa de ${MAX_PAGINAS_PDF} páginas. Divida em partes e mande juntas.`);
        }
        throw e;
      }
      const dito = primeira.texto.match(/TOTAL DE P[ÁA]GINAS:\s*(\d+)/i);
      primeira.texto = primeira.texto.replace(/^.*TOTAL DE P[ÁA]GINAS:\s*\d+.*\n?/im, '');
      const paginas = Math.min(MAX_PAGINAS_PDF, dito ? Number(dito[1]) : paginasDoPdf(a.dados) || PAGINAS_POR_PARTE);
      const faixas: { de: number; ate: number; total: number }[] = [];
      for (let de = 1; de <= paginas; de += PAGINAS_POR_PARTE) faixas.push({ de, ate: Math.min(paginas, de + PAGINAS_POR_PARTE - 1), total: paginas });
      const resto = await Promise.allSettled(faixas.slice(1).map((f) => transcrever(a, usage, f)));
      // faixa que falhou conta como vazia: a conferência abaixo relê
      const partes = [primeira, ...resto.map((r) => (r.status === 'fulfilled' ? r.value : { texto: '', completo: false }))];
      // confere página por página: faixa que parou no meio é relida a partir da última página que começou
      // (essa sai do texto, porque pode ter ficado pela metade)
      const marca = (n: number) => new RegExp(`^\\s*=+\\s*P[áa]gina\\s+${n}\\s*=+`, 'mi');
      const refazer: { i: number; de: number; corte: number }[] = [];
      faixas.forEach((f, i) => {
        let ultima = f.de - 1;
        for (let n = f.de; n <= f.ate; n++) if (marca(n).test(partes[i].texto)) ultima = n;
        if (ultima >= f.ate) return;
        // sem marca nenhuma mas com texto: ele não marcou as páginas; não dá para saber o que falta (não relê para não duplicar)
        if (ultima < f.de && partes[i].texto.trim().length > 200) return;
        const de = Math.max(f.de, ultima);
        const corte = ultima >= f.de ? partes[i].texto.search(marca(ultima)) : 0;
        refazer.push({ i, de, corte });
      });
      if (refazer.length) {
        const novas = await Promise.allSettled(refazer.map((r) => transcrever(a, usage, { de: r.de, ate: faixas[r.i].ate, total: paginas })));
        refazer.forEach((r, k) => {
          const n = novas[k];
          if (n.status !== 'fulfilled') return;
          partes[r.i] = { texto: `${partes[r.i].texto.slice(0, r.corte).trimEnd()}\n\n${n.value.texto.trim()}`, completo: n.value.completo };
        });
      }
      texto = partes.map((p) => p.texto.trim()).filter(Boolean).join('\n\n');
      // depois da releitura, alguma página ainda faltando: o dono fica sabendo
      completo = partes.every((p) => p.completo) && Array.from({ length: paginas }, (_, n) => n + 1).every((n) => marca(n).test(texto));
    } else {
      const r = await transcrever(a, usage);
      texto = r.texto;
      completo = r.completo;
    }
    // só a leitura completa fica guardada (a incompleta é refeita se o arquivo voltar)
    if (hash && completo && texto.trim()) {
      await admin.from('transcricoes').upsert({ owner_id: dono!, hash, tipo: a.tipo, texto: texto.trim().slice(0, MAX_MATERIAL) })
        .then(({ error }) => error && console.warn('[transcrição] guardar', error.message));
    }
  }
  return {
    completo: completo && texto.trim().length <= MAX_MATERIAL,
    id: crypto.randomUUID().slice(0, 8),
    nome: a.nome.slice(0, 120),
    tipo: a.tipo,
    texto: texto.trim().slice(0, MAX_MATERIAL),
    em: new Date().toISOString(),
  };
}

/** Texto em base64 (UTF-8), em pedaços para não estourar a pilha com arquivo grande. */
function base64DoTexto(t: string): string {
  const bytes = new TextEncoder().encode(t);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * Listas grandes dentro de um PDF transcrito (linhas "coluna: valor | coluna: valor") viram tabela,
 * pelo mesmo caminho da planilha. O texto que fica como material troca essas linhas por uma nota.
 */
async function listasParaTabela(ctx: Ctx, nomeArquivo: string, texto: string): Promise<{ resumo: string; resto: string } | null> {
  const linhas = texto.split('\n');
  type Grupo = { chaves: string[]; registros: Record<string, string>[]; idx: number[] };
  const grupos = new Map<string, Grupo>();
  linhas.forEach((l, i) => {
    const partes = l.split(' | ').map((x) => x.trim()).filter(Boolean);
    if (partes.length < 2) return;
    const pares = partes.map((p) => {
      const k = p.indexOf(':');
      return k > 0 && k <= 40 ? [p.slice(0, k).trim().replace(/^[-•*]\s*/, ''), p.slice(k + 1).trim()] as const : null;
    });
    if (pares.some((x) => !x)) return;
    // agrupa pela primeira coluna (produto, item, serviço…): itens com uma coluna a mais ou a menos ficam juntos
    const chave = pares[0]![0].toLowerCase();
    const g = grupos.get(chave) ?? { chaves: [], registros: [], idx: [] };
    const reg: Record<string, string> = {};
    for (const [k, v] of pares as (readonly [string, string])[]) {
      const kk = k.toLowerCase();
      if (!g.chaves.includes(kk)) g.chaves.push(kk);
      reg[kk] = v;
    }
    g.registros.push(reg);
    g.idx.push(i);
    grupos.set(chave, g);
  });
  const grandes = [...grupos.values()].filter((g) => g.registros.length >= 20 && g.chaves.length >= 2);
  if (!grandes.length) return null;
  const q = (v: string) => (/[;"\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const csv = grandes.map((g, n) => [
    `# Aba: ${grandes.length > 1 ? `Lista ${n + 1}` : 'Lista'}`,
    g.chaves.map(q).join(';'),
    ...g.registros.map((r) => g.chaves.map((k) => q(r[k] ?? '')).join(';')),
  ].join('\n')).join('\n\n');
  const base = nomeArquivo.replace(/\.(pdf|png|jpe?g|webp)$/i, '');
  const resumo = await planilhaParaTabela(ctx, { nome: `${base}.csv`, tipo: 'text/csv', dados: base64DoTexto(csv) }, false);
  if (!resumo) return null;
  // alguma lista não coube no plano: o texto fica inteiro no material (nada se perde)
  if (/ficaram de fora/.test(resumo)) return { resumo: `Do arquivo "${nomeArquivo}": ${resumo}`, resto: texto };
  const sair = new Set(grandes.flatMap((g) => g.idx));
  const primeiro = new Map(grandes.map((g) => [g.idx[0], g]));
  const resto = linhas.flatMap((l, i) => {
    const g = primeiro.get(i);
    if (g) return [`[Lista com ${g.registros.length} itens (${g.chaves.join(', ')}) levada para uma tabela em Dados: o assistente consulta lá.]`];
    return sair.has(i) ? [] : [l];
  }).join('\n');
  return { resumo: `Do arquivo "${nomeArquivo}": ${resumo}`, resto };
}

const ehPlanilha = (a: Anexo) => a.tipo === 'text/csv' || /\.(xlsx|csv|tsv)$/i.test(a.nome);

/**
 * Planilha que já foi enviada antes (mesmas colunas e, em boa parte, os mesmos itens): atualiza a
 * tabela que existe em vez de criar outra igual. Colunas diferentes (ex.: uma de preço, outra de
 * estoque) ou itens diferentes continuam virando tabela nova. Os itens que já existiam mantêm a
 * mesma linha (pedidos e estoque continuam apontando para ela).
 */
async function atualizarTabelaIgual(
  ctx: Ctx, nome: string, colunas: { chave: string; rotulo: string; tipo?: string }[], registros: Record<string, string>[], apagarSumidos = true,
): Promise<string | null> {
  const chaves = colunas.map((c) => c.chave).sort().join('|');
  if (!colunas.length || !registros.length) return null;
  const norm = (v: unknown) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
  // o que identifica cada item: a primeira coluna; se ela se repete (o mesmo produto em tamanhos ou cores),
  // junta as colunas seguintes até cada linha ficar única
  // (só colunas de texto: preço, estoque e datas mudam e não podem fazer parte da identidade do item)
  const textuais = colunas.filter((c) => !['moeda', 'numero', 'data'].includes(String(c.tipo ?? 'texto')));
  if (!textuais.length) return null;
  let ident = [textuais[0].chave];
  let unico = false;
  for (let n = 1; n <= textuais.length; n++) {
    ident = textuais.slice(0, n).map((c) => c.chave);
    if (new Set(registros.map((r) => ident.map((k) => norm(r[k])).join('|'))).size === registros.length) {
      unico = true;
      break;
    }
  }
  // nem juntando as colunas de texto cada item fica único: não dá para casar com segurança (vira tabela nova)
  if (!unico) return null;
  const chaveDe = (d: Record<string, unknown> | null | undefined) => {
    const v = ident.map((k) => norm(d?.[k]));
    return v.some(Boolean) ? v.join('|') : '';
  };
  const { data: tabs } = await admin.from('tabelas').select('id, nome').eq('owner_id', ctx.userId);
  if (!tabs?.length) return null;
  const { data: cols } = await admin.from('tabela_colunas').select('tabela_id, chave').in('tabela_id', tabs.map((t) => t.id));
  const candidatas = tabs.filter((t) => (cols ?? []).filter((c) => c.tabela_id === t.id).map((c) => c.chave).sort().join('|') === chaves);
  const novos = new Map(registros.map((r) => [chaveDe(r), r] as const).filter(([k]) => k));
  let melhor: { id: string; nome: string; linhas: { id: string; dados: Record<string, string> }[]; nota: number } | null = null;
  for (const t of candidatas) {
    const linhas: { id: string; dados: Record<string, string> }[] = [];
    for (let de = 0; de < 25000; de += 1000) {
      const { data } = await admin.from('tabela_linhas').select('id, dados').eq('tabela_id', t.id).order('id').range(de, de + 999);
      linhas.push(...((data ?? []) as typeof linhas));
      if (!data || data.length < 1000) break;
    }
    const existentes = new Set(linhas.map((l) => chaveDe(l.dados)).filter(Boolean));
    const emComum = [...novos.keys()].filter((k) => existentes.has(k)).length;
    // os mesmos itens (boa parte da planilha nova já está lá) ou o mesmo nome de tabela
    const nota = emComum / Math.max(1, Math.min(novos.size, existentes.size));
    if ((nota >= 0.6 || norm(t.nome) === norm(nome)) && (!melhor || nota > melhor.nota)) melhor = { id: t.id, nome: t.nome, linhas, nota };
  }
  if (!melhor) return null;
  const porChave = new Map(melhor.linhas.map((l) => [chaveDe(l.dados), l] as const));
  const inserir: Record<string, string>[] = [];
  const trocar: { id: string; tabela_id: string; dados: Record<string, string> }[] = [];
  const mesma = (a: Record<string, string>, b: Record<string, string>) => {
    const ka = Object.keys(a ?? {});
    return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
  };
  for (const [k, r] of novos) {
    const atual = porChave.get(k);
    if (!atual) inserir.push(r);
    else if (!mesma(atual.dados, r)) trocar.push({ id: atual.id, tabela_id: melhor.id, dados: r });
  }
  // em lotes (uma chamada por 500 linhas): linha por linha estourava o tempo com planilha grande
  for (let i = 0; i < trocar.length; i += 500) {
    const { error } = await admin.from('tabela_linhas').upsert(trocar.slice(i, i + 500), { onConflict: 'id' });
    if (error) throw error;
  }
  for (let i = 0; i < inserir.length; i += 500) {
    const { error } = await admin.from('tabela_linhas').insert(inserir.slice(i, i + 500).map((dados) => ({ tabela_id: melhor!.id, dados })));
    if (error) throw error;
  }
  const mudou = trocar.length;
  const entrou = inserir.length;
  // só tira o que sumiu quando a planilha nova é a lista completa (cobre quase tudo o que havia);
  // planilha com só uma parte dos itens é atualização parcial e não apaga nada
  const faltam = melhor.linhas.filter((l) => !novos.has(chaveDe(l.dados)));
  const completa = melhor.linhas.length - faltam.length >= melhor.linhas.length * 0.8;
  let saiu = 0;
  if (apagarSumidos && completa && faltam.length) {
    for (let i = 0; i < faltam.length; i += 200) {
      await admin.from('tabela_linhas').delete().in('id', faltam.slice(i, i + 200).map((l) => l.id));
    }
    saiu = faltam.length;
  }
  // tabela que já existia só fica ligada: "desfazer" apaga as criadas na montagem, nunca esta
  if (!(ctx.s.meta.tabelas_criadas ?? []).includes(melhor.id)) {
    ctx.s.meta.tabelas_ligadas = [...new Set([...(ctx.s.meta.tabelas_ligadas ?? []), melhor.id])];
  }
  if (ctx.s.assistant_id) await admin.from('assistente_tabelas').upsert({ assistant_id: ctx.s.assistant_id, tabela_id: melhor.id });
  return `Esta planilha é a mesma lista da tabela "${melhor.nome}", que já existia em Dados: em vez de criar outra, a tabela foi ATUALIZADA (${mudou} ${mudou === 1 ? 'item mudou' : 'itens mudaram'}, ${entrou} ${entrou === 1 ? 'novo' : 'novos'}${saiu ? `, ${saiu} que não estão mais na planilha saíram` : ''}${(!completa || !apagarSumidos) && faltam.length ? `; ${faltam.length} que só existem na tabela continuam lá${apagarSumidos ? ', porque a planilha parece ter só uma parte' : ' (lista lida de PDF não apaga nada; tire em Dados se for o caso)'}` : ''}). Diga isso à pessoa em uma frase.`;
}

/**
 * Planilha anexada vira tabela em Dados (uma por aba com dados), ligada ao
 * assistente. O construtor recebe só o resumo e uma amostra, não as linhas.
 */
async function planilhaParaTabela(ctx: Ctx, a: Anexo, apagarSumidos = true): Promise<string | null> {
  const todasAbas = lerAbas(textoDoAnexo(a));
  if (!todasAbas.length) return null;
  // aba de instruções, testes ou exemplos não é dado para o atendimento: vira só contexto
  const ehNota = (nome: string | null) => !!nome && /leia|readme|instru|teste|exemplo|sobre|ajuda|como usar|legenda/i.test(nome);
  const notas = todasAbas.filter((x) => ehNota(x.nome));
  const abas = todasAbas.filter((x) => !ehNota(x.nome));
  const contexto = notas.map((x) => `Aba "${x.nome}" (não virou tabela; é instrução/teste da planilha):\n${[x.cabecalho, ...x.linhas.slice(0, 30)].map((l) => l.join(' | ')).join('\n')}`).join('\n\n');
  if (!abas.length) return null;
  const { count } = await admin.from('tabelas').select('id', { count: 'exact', head: true }).eq('owner_id', ctx.userId);
  // atualizar uma tabela que já existe não ocupa vaga do plano; criar uma nova ocupa
  let livres = Math.max(0, ctx.maxTabelas - (count ?? 0));
  let sobrou = 0;
  const base = a.nome.replace(/\.(xlsx|csv|tsv|txt)$/i, '').replace(/[_]+/g, ' ').trim().slice(0, 60) || 'Planilha';
  const partes: string[] = [];
  for (const aba of abas) {
    const nome = (abas.length > 1 && aba.nome ? `${base} – ${aba.nome}` : base).slice(0, 80);
    {
      const colunasAba = colunasDe(aba.cabecalho, aba.linhas);
      const atualizada = await atualizarTabelaIgual(ctx, nome, colunasAba, registrosDe(colunasAba, aba.linhas), apagarSumidos).catch((e) => {
        console.warn('[planilha] atualizar', (e as Error).message);
        return null;
      });
      if (atualizada) {
        partes.push(atualizada);
        continue;
      }
    }
    if (livres <= 0) {
      sobrou++;
      continue;
    }
    livres--;
    const { data: tab, error } = await admin.from('tabelas')
      .insert({ owner_id: ctx.userId, nome, proposito: `Dados de "${a.nome}", consultados pelo assistente ao responder` })
      .select('id, nome').single();
    if (error || !tab) continue;
    const colunas = colunasDe(aba.cabecalho, aba.linhas);
    const { error: eCol } = await admin.from('tabela_colunas').insert(colunas.map((c, i) => ({ ...c, tabela_id: tab.id, identifica: i === 0 })));
    if (eCol) {
      await admin.from('tabelas').delete().eq('id', tab.id);
      continue;
    }
    const registros = registrosDe(colunas, aba.linhas);
    for (let i = 0; i < registros.length; i += 500) {
      await admin.from('tabela_linhas').insert(registros.slice(i, i + 500).map((dados) => ({ tabela_id: tab.id, dados })));
    }
    ctx.s.meta.tabelas_criadas = [...(ctx.s.meta.tabelas_criadas ?? []), tab.id];
    if (ctx.s.assistant_id) await admin.from('assistente_tabelas').upsert({ assistant_id: ctx.s.assistant_id, tabela_id: tab.id });
    const amostra = registros.slice(0, 12)
      .map((r) => colunas.filter((c) => r[c.chave]).map((c) => `${c.rotulo}: ${r[c.chave].slice(0, 80)}`).join(' | '))
      .join('\n');
    partes.push(`Tabela "${tab.nome}" (${registros.length} linhas). Colunas: ${colunas.map((c) => `${c.rotulo} (${c.tipo})`).join(', ')}.\nPrimeiras linhas:\n${amostra}`);
  }
  if (!partes.length) return null;
  return [
    `A planilha "${a.nome}" já está em Dados, ligada a este assistente (veja abaixo se virou tabela nova ou atualizou uma que existia). Ele consulta sozinho ao atender: não copie as linhas para o documento.`,
    ...partes,
    sobrou ? `(${sobrou} aba(s) ficaram de fora: o plano não comporta mais tabelas. Avise a pessoa.)` : '',
    contexto,
  ].filter(Boolean).join('\n\n');
}

/** Tipo de verdade pelo começo do arquivo (PDF e imagens); null se não for nenhum desses. */
function tipoReal(b64: string): string | null {
  let ini = '';
  try {
    ini = atob(b64.replace(/^data:[^,]*,/, '').slice(0, 1400)); // o %PDF pode vir até o byte 1024
  } catch {
    return null;
  }
  const c = (i: number) => ini.charCodeAt(i);
  if (c(0) === 0x89 && ini.slice(1, 4) === 'PNG') return 'image/png';
  if (c(0) === 0xff && c(1) === 0xd8) return 'image/jpeg';
  if (ini.startsWith('GIF8')) return 'image/gif';
  if (ini.startsWith('RIFF') && ini.slice(8, 12) === 'WEBP') return 'image/webp';
  if (ini.slice(0, 1024).includes('%PDF')) return 'application/pdf';
  return null;
}

function validarAnexos(bruto: unknown): Anexo[] {
  if (!Array.isArray(bruto) || !bruto.length) return [];
  if (bruto.length > MAX_ANEXOS) throw new UserError(`Mande até ${MAX_ANEXOS} arquivos por mensagem.`);
  const totalB64 = bruto.reduce((t: number, x) => t + String((x as { dados?: unknown })?.dados ?? '').length, 0);
  if (totalB64 > MAX_MENSAGEM_B64) throw new UserError('Os arquivos desta mensagem passam de 20 MB juntos. Mande uma parte agora e o resto na próxima mensagem.');
  return bruto.map((x) => {
    const a = (x ?? {}) as Record<string, unknown>;
    const nome = String(a.nome ?? 'arquivo').slice(0, 120);
    const tipo = String(a.tipo ?? '');
    const dados = String(a.dados ?? '');
    if (!TIPOS_ANEXO.includes(tipo)) {
      throw new UserError(`"${nome}": mande PDF, imagem (PNG, JPG), planilha (.xlsx ou .csv) ou texto. Documento do Word: salve como PDF.`);
    }
    if (!dados || dados.length > MAX_ANEXO_B64) throw new UserError(`"${nome}" passa de 10 MB. Mande em partes menores (ou, se for PDF com muitas fotos, salve em qualidade menor).`);
    // arquivo corrompido: a IA recusava e a pessoa via "algo deu errado". Imagem com a extensão trocada
    // (PNG salvo como .jpg) vale, com o tipo certo
    if (tipo === 'application/pdf' || tipo.startsWith('image/')) {
      const real = tipoReal(dados);
      if (!real || (tipo === 'application/pdf') !== (real === 'application/pdf')) {
        throw new UserError(`Não consegui abrir "${nome}": o arquivo parece corrompido ou não é ${tipo === 'application/pdf' ? 'um PDF' : 'uma imagem'} de verdade. Confira se ele abre no seu computador e mande de novo.`);
      }
      // PDF com bytes sobrando antes do %PDF (alguns programas geram assim): a IA exige que ele comece
      // exatamente com %PDF, então corta o que vem antes em vez de falhar
      if (real === 'application/pdf') {
        const bin = atob(dados.replace(/^data:[^,]*,/, ''));
        const ini = bin.indexOf('%PDF');
        if (ini > 0) return { nome, tipo: real, dados: btoa(bin.slice(ini)) };
      }
      return { nome, tipo: real, dados };
    }
    return { nome, tipo, dados };
  });
}

// Pesquisa na internet para entender um ramo que o criador não conhece bem (como ele funciona e vende).
// Poucas buscas por mensagem: a montagem é rara, mas cada busca tem custo.
const MAX_BUSCAS = 3;
const PESQUISA_BUILDER = { type: 'web_search_20250305', name: 'web_search', user_location: { type: 'approximate', country: 'BR', timezone: 'America/Sao_Paulo' } } as const;
/** Com pesquisa, o texto para o dono é o que veio depois do último resultado (antes vem o "vou pesquisar"). */
function textoDepoisDaBusca(content: Array<{ type: string; text?: string }>) {
  const ultima = content.findLastIndex((b) => b.type === 'web_search_tool_result' || b.type === 'server_tool_use');
  return textOf((ultima < 0 ? content : content.slice(ultima + 1)) as Array<{ type: string; text?: string }>);
}

async function chat(s: Session, userText: string, ctx: Ctx, anexos: Anexo[] = []) {
  const model = MODELS.builder;
  const usage = emptyUsage();
  const usageMateriais = emptyUsage();
  s.meta.turno += 1;
  // o que não depende dos arquivos começa já, em paralelo com a leitura deles
  const carteiraPronta = Promise.all([
    vendeOnline(admin, ctx.userId).catch(() => false),
    configLigada('carteira_disponivel').catch(() => false),
  ]);
  let marca = Date.now();
  s.meta.pendencias_tabela = await pendenciasDasTabelas(s);
  let goal = nextGoal(s);
  somarTempo(ctx.tempos, 'pendencias', marca);
  marca = Date.now();

  // Antes da conversa, cada arquivo vira o que o construtor lê:
  //  - planilha → tabela em Dados (ele recebe só o resumo e uma amostra)
  //  - PDF e imagem → texto transcrito pelo modelo barato (o mesmo texto
  //    fica como material de consulta); se a transcrição sair cortada, vai
  //    o arquivo original, para não perder nada
  //  - texto → como está
  const preparados = await Promise.all(anexos.map(async (a) => {
    try {
      if (ehPlanilha(a)) {
        const resumo = await planilhaParaTabela(ctx, a);
        if (resumo) return { bloco: { type: 'text', text: resumo } as Anthropic.Beta.BetaContentBlockParam, material: null };
      }
      if (a.tipo.startsWith('text/')) {
        const zap = conversaDoWhatsapp(textoDoAnexo(a));
        if (zap) {
          const texto = await lerConversaDoWhatsapp(a.nome, zap, usageMateriais);
          // fica para as próximas mensagens (só o resumo, sem dados pessoais): o construtor não pode esquecer o que leu
          s.meta.leituras_zap = [...(s.meta.leituras_zap ?? []), { nome: a.nome.slice(0, 120), resumo: texto.slice(0, 7000) }].slice(-3);
          return { bloco: { type: 'text', text: texto } as Anthropic.Beta.BetaContentBlockParam, material: null };
        }
      }
      const m = await virarMaterial(a, usageMateriais, ctx.userId);
      const { completo, ...material } = m;
      // catálogo ou lista grande dentro do PDF (centenas de produtos) vira tabela em Dados: o assistente
      // acha qualquer item na hora e o preço fica num lugar só
      const lista = !a.tipo.startsWith('text/') ? await listasParaTabela(ctx, a.nome, material.texto) : null;
      if (lista) material.texto = lista.resto;
      const lido = material.texto.length > MAX_LEITURA_CRIADOR
        ? `${material.texto.slice(0, MAX_LEITURA_CRIADOR)}\n[… o arquivo continua (${material.texto.length} caracteres no total): o restante ficou guardado como material e o assistente consulta ao atender]`
        : material.texto;
      const bloco: Anthropic.Beta.BetaContentBlockParam = !a.tipo.startsWith('text/') && material.texto.trim()
        ? { type: 'text', text: `${lista ? `${lista.resumo}\n\n` : ''}Conteúdo do arquivo "${a.nome}" (transcrito${completo ? '' : '; uma parte não pôde ser lida'}):\n${lido}` }
        : blocoDoAnexo(a);
      return { bloco, material: { ...(material as Material), completo } as Material };
    } catch (e) {
      if (e instanceof UserError) throw e;
      console.error('[anexo]', a.nome, (e as Error)?.message ?? e);
      return { bloco: blocoDoAnexo(a), material: null };
    }
  }));
  if (anexos.length) somarTempo(ctx.tempos, 'arquivos', marca);

  // os avisos de desfazer entram como nota antes da próxima fala do dono: sem
  // isso a IA lê a conversa antiga e trata como feito o que foi desfeito
  // a janela da conversa anda em blocos de 16: o começo fica igual por várias mensagens e o cache acerta
  // (uma janela que anda 2 a cada mensagem mudava o começo sempre, e tudo era gravado de novo)
  const inicio = Math.max(0, s.messages.length - 34);
  const recentes = s.messages.slice(inicio - (inicio % 16));
  const history: Anthropic.Beta.BetaMessageParam[] = [];
  let notas: string[] = [];
  const comNotas = (texto: string) => (notas.length ? `${notas.map((n) => `[O dono desfez mudanças no documento: ${n} O que foi combinado na conversa sobre isso não vale mais; o documento atual é a verdade.]`).join('\n')}\n\n${texto}` : texto);
  for (const m of recentes) {
    if (m.role === 'aviso') {
      notas.push(m.content);
      continue;
    }
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const texto = m.anexos?.length ? `${m.content}\n[anexou: ${m.anexos.join(', ')}]` : m.content;
    if (m.role === 'user') {
      history.push({ role: 'user', content: comNotas(texto) });
      notas = [];
    } else {
      history.push({ role: 'assistant', content: texto });
    }
  }
  // a conversa precisa começar pela fala do dono
  while (history.length && history[0].role !== 'user') history.shift();
  history.push({
    role: 'user',
    content: [
      ...preparados.map((p) => p.bloco),
      // ponto de cache na fala do dono: na próxima mensagem, toda a conversa até aqui sai do cache (10% do preço)
      { type: 'text', text: comNotas(userText), cache_control: { type: 'ephemeral' } },
      { type: 'text', text: goalNote(s, goal) },
    ],
  });

  // o montador precisa saber se o link de pagamento já funciona nesta conta
  const [recebeJa, carteiraAberta] = await carteiraPronta;
  const carteiraDaConta = recebeJa
    ? 'ativa (o link de pagamento já funciona).'
    : carteiraAberta
      ? 'ainda não ativada (a pessoa ativa em Carteira, no menu do painel, depois de publicar).'
      : 'ainda não ligada (a pessoa liga a própria conta do Asaas em Carteira, no menu do painel, colando a chave de acesso; sem isso, o assistente anota o pedido).';

  // instruções fixas em cache; o estado do documento muda a cada turno
  const system: Anthropic.Beta.BetaTextBlockParam[] = [
    // instruções fixas 1 hora no cache: o dono que para alguns minutos para pensar não paga a regravação
    { type: 'text', text: STATIC_PROMPT, cache_control: { type: 'ephemeral', ttl: '1h' } },
  ];
  // o estado do documento muda a cada mensagem: vai no fim, depois do ponto de cache. Antes ficava no system,
  // antes da conversa, e a conversa inteira era gravada de novo no cache a cada mensagem (metade do custo do montador)
  (history[history.length - 1].content as Anthropic.Beta.BetaContentBlockParam[]).push({
    type: 'text',
    text: `[nota do sistema, não é fala do dono]\n${docState(s)}\n\nCARTEIRA DESTA CONTA: ${carteiraDaConta}${ctx.vendaInteligente === false ? '\nVENDA INTELIGENTE: não está no plano desta conta (é do Profissional em diante). Não ofereça ligar; se o negócio vende negociando, comente uma vez, em uma frase, que ela existe no plano Profissional.' : ''}`,
  });
  const usesFallback = /claude-(sonnet|opus)-5-5/.test(model);

  // nota do sistema no fim do último turno da pessoa (a conversa precisa alternar papéis)
  const anotar = (nota: string) => {
    const ultimo = history[history.length - 1];
    if (ultimo?.role === 'user' && Array.isArray(ultimo.content)) {
      (ultimo.content as Anthropic.Beta.BetaContentBlockParam[]).push({ type: 'text', text: nota });
    } else history.push({ role: 'user', content: nota });
  };

  let reply = '';
  const falas: string[] = []; // texto de cada rodada do laço de ferramentas: nada do que ele escreveu se perde
  let buscas = 0; // pesquisas na internet nesta mensagem (cada uma tem custo): no máximo MAX_BUSCAS
  // a lista de ferramentas é sempre a mesma: ela fica no começo do pedido, e mudar qualquer detalhe dela (como o
  // número de buscas que sobram) fazia a IA regravar no cache todo o resto (instruções e conversa) a cada rodada
  const ferramentas = [...TOOLS, { ...PESQUISA_BUILDER, max_uses: MAX_BUSCAS }];
  for (let i = 0; i < 10; i++) {
    // a pessoa tocou em "Parar": não começa outra rodada (nem grava mais nada nas tabelas)
    if (ctx.sinal?.aborted) break;
    const inicioIa = Date.now();
    if (ctx.tempos) ctx.tempos.rodadas = (ctx.tempos.rodadas ?? 0) + 1;
    const res = await anthropic.beta.messages.create({
      model,
      max_tokens: 8000,
      // as rodadas de ferramentas desta mesma resposta também saem do cache
      cache_control: { type: 'ephemeral' },
      system,
      tools: ferramentas,
      messages: history,
      output_config: { effort: 'medium' },
      ...(usesFallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
    } as Anthropic.Beta.MessageCreateParamsNonStreaming, { signal: ctx.sinal }).catch((e) => {
      if (ctx.sinal?.aborted) return null;
      throw e;
    });
    somarTempo(ctx.tempos, 'ia', inicioIa);
    if (!res) break;
    addUsage(usage, res.usage);
    buscas += Number((res.usage as { server_tool_use?: { web_search_requests?: number } })?.server_tool_use?.web_search_requests ?? 0);

    if (res.stop_reason === 'refusal') {
      reply = 'Não consigo ajudar com isso. Vamos voltar ao seu assistente?';
      break;
    }
    const text = textoDepoisDaBusca(res.content as Array<{ type: string; text?: string }>);
    if (text) {
      reply = text;
      falas.push(text);
    }

    // resposta cortada no meio (ex.: catálogo inteiro numa chamada só): a
    // ferramenta incompleta não roda; pede para gravar em lotes menores
    if (res.stop_reason === 'max_tokens') {
      const usou = res.content.some((b) => b.type === 'tool_use');
      if (!usou || i >= 8) break;
      if (text) history.push({ role: 'assistant', content: text });
      anotar('[sistema] Sua última resposta ficou grande demais e foi cortada: nada foi gravado. Grave de novo em lotes de no máximo 20 itens por chamada de salvar_itens, até terminar.');
      reply = '';
      if (text) falas.pop(); // o texto da rodada cortada não vale
      continue;
    }

    if (res.stop_reason === 'pause_turn') {
      history.push({ role: 'assistant', content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
      continue;
    }
    if (res.stop_reason !== 'tool_use') break;

    history.push({ role: 'assistant', content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    const usos = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
    const inicioFerramentas = Date.now();
    for (const [n, b] of usos.entries()) {
      let out: Record<string, unknown>;
      try {
        out = await runTool(ctx, b.name, b.input as Record<string, unknown>);
      } catch (e) {
        out = { erro: (e as Error).message };
      }
      // o último resultado leva o próximo assunto, já com o documento atualizado
      if (n === usos.length - 1) {
        goal = nextGoal(s);
        out = { ...out, proximo_assunto: goal.text, falta_obrigatorio: missingCritical(s.schema, s.config) };
      }
      results.push({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(out), ...(out.erro ? { is_error: true } : {}) });
    }
    somarTempo(ctx.tempos, 'ferramentas', inicioFerramentas);
    // o limite de pesquisas vai como aviso (a lista de ferramentas não muda, para o cache valer)
    const avisoBusca: Anthropic.Beta.BetaTextBlockParam[] = buscas >= MAX_BUSCAS
      ? [{ type: 'text', text: '[sistema] As pesquisas na internet desta mensagem acabaram: siga com o que já encontrou, sem pesquisar de novo.' }]
      : [];
    history.push({ role: 'user', content: [...results, ...avisoBusca] });
  }

  // terminou sem texto (muitas rodadas de ferramentas): pede só a resposta para a pessoa
  if (!reply) {
    try {
      anotar('[sistema] Agora responda à pessoa em poucas frases: o que você gravou no documento e o próximo assunto. Sem ferramentas.');
      const inicioFim = Date.now();
      const fim = await anthropic.beta.messages.create({
        model, max_tokens: 1500, system, tools: ferramentas, tool_choice: { type: 'none' }, messages: history,
        ...(usesFallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
      } as Anthropic.Beta.MessageCreateParamsNonStreaming);
      addUsage(usage, fim.usage);
      somarTempo(ctx.tempos, 'ia_final', inicioFim);
      reply = textOf(fim.content as Array<{ type: string; text?: string }>);
    } catch (e) {
      console.error('[builder] resposta final', (e as Error).message);
    }
  }

  // a resposta é o que ele escreveu em todas as rodadas (uma simulação escrita antes de gravar não pode sumir),
  // sem as falas curtas de passagem ("vou gravar…") nem o que a última já repete
  if (falas.length > 1) {
    const palavras = (t: string) => new Set(t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[a-z0-9]{3,}/g) ?? []);
    const ultima = falas[falas.length - 1];
    const naUltima = palavras(ultima);
    const antes = falas.slice(0, -1).filter((t) => {
      if (t.length < 80 && /^(vou|deixa eu|já|pronto|ok|certo|beleza|anotado|gravando)/i.test(t.trim())) return false;
      // confirmação curta de uma mudança que a última fala já repete com outras palavras ("Corrigido: grátis acima de 150")
      if (t.length < 160 && /^(corrigid|atualiz|mudei|troquei|ajustei|feito|anotei|gravei)/i.test(t.trim())) return false;
      const ps = [...palavras(t)];
      const numeros = ps.filter((w) => /\d/.test(w));
      if (t.length < 160 && numeros.length && numeros.every((w) => naUltima.has(w))) return false;
      return ps.length > 0 && ps.filter((w) => naUltima.has(w)).length / ps.length < 0.6;
    });
    // das falas anteriores fica o conteúdo (ex.: uma simulação); as perguntas valem só as da última,
    // senão a resposta somava as perguntas de cada rodada (4, 5 de uma vez)
    const semPerguntas = (t: string) => t
      .split('\n')
      // linha de diálogo de simulação ("- Cliente: tem ração?") fica inteira
      .map((linha) => (/^\s*([-•*>]|\p{Lu}\p{L}{1,20}:\s)/u.test(linha)
        ? linha
        : linha.split(/(?<=[.!?])\s+/).filter((f) => !/\?\s*$/.test(f.trim()) && !/^pode responder tudo junto/i.test(f.trim())).join(' ')))
      .filter((linha, i, todas) => linha.trim() || (i > 0 && todas[i - 1].trim()))
      .join('\n')
      .trim();
    const conteudo = antes.map(semPerguntas).filter(Boolean);
    if (conteudo.length) reply = [...conteudo, ultima].join('\n\n');
  }

  conferirGrupo(s); // com o que esta mensagem gravou: ela respondeu o grupo anterior?
  marcarPergunta(s, goal);
  if (!reply) reply = 'Recebi e já gravei o que deu no documento. Quer que eu continue de onde parei?';

  const novos = preparados.map((p) => p.material).filter((m): m is Material => !!m && !!m.texto);
  // o dono fica sabendo quando um arquivo não coube inteiro ou quando um antigo saiu para dar lugar
  const avisos: string[] = [];
  for (const m of novos) {
    if ((m as Material & { completo?: boolean }).completo === false) {
      avisos.push(`Não consegui ler uma parte do arquivo "${m.nome}". Se faltou algo, mande essa parte separada (ou o arquivo de novo).`);
    }
  }
  if (novos.length) {
    const todos = [...(s.meta.materiais ?? []), ...novos];
    // até MAX_MATERIAIS arquivos e MAX_MATERIAIS_TOTAL caracteres somados: saem os mais antigos
    let corte = Math.max(0, todos.length - MAX_MATERIAIS);
    while (corte < todos.length - 1 && todos.slice(corte).reduce((t, m) => t + m.texto.length, 0) > MAX_MATERIAIS_TOTAL) corte++;
    const saem = todos.slice(0, corte);
    if (saem.length) avisos.push(`Os arquivos de apoio já somam o máximo que guardo: para guardar o novo, tirei ${saem.map((m) => `"${m.nome}"`).join(', ')}. O que já foi gravado no documento e nas tabelas continua.`);
    s.meta.materiais = todos.slice(corte);
  }
  if (avisos.length) reply = `${reply}\n\n${avisos.map((a) => `Obs.: ${a}`).join('\n')}`;

  s.messages = [
    ...s.messages,
    { role: 'user', content: userText, ...(anexos.length ? { anexos: anexos.map((a) => a.nome) } : {}) },
    { role: 'assistant', content: reply, id: crypto.randomUUID().slice(0, 8) },
  ];
  return { reply, usage, usageMateriais, model };
}

/** Resume a conversa de montagem no que o dono quer, para o assistente seguir. */
async function resumirIntencao(s: Session): Promise<string> {
  const conversa = conversaDe(s.messages).filter((m) => m.content?.trim()).slice(-60);
  if (conversa.length < 2) return s.meta.briefing ?? '';
  const texto = conversa
    .map((m) => `${m.role === 'user' ? 'DONO' : 'HELPY'}: ${m.content.slice(0, 1500)}${m.anexos?.length ? ` [anexou: ${m.anexos.join(', ')}]` : ''}`)
    .join('\n');
  const usage = emptyUsage();
  const res = await anthropic.messages.create({
    model: MODELS.atendimento,
    max_tokens: 2000,
    output_config: { effort: 'low' },
    messages: [{
      role: 'user',
      content:
        'Abaixo está a conversa em que o dono de um negócio montou um assistente virtual. Escreva, em tópicos curtos começando com "- ", ' +
        'o que o dono quer deste assistente e que um atendente precisa lembrar: objetivo, público, jeito de tratar as pessoas, ' +
        'o que evitar, como usar os arquivos anexados, preferências e cuidados ditos na conversa. Só o que o dono disse ou deixou claro; ' +
        'nada de dados que já estão em ficha (preço, endereço, prazo, desconto, regras). Não liste pendências nem perguntas que ficaram sem resposta ' +
        'na montagem: o que vale foi publicado na ficha. Máximo 12 tópicos.\n\n' + texto,
    }],
  });
  addUsage(usage, res.usage);
  // o resumo ao publicar é custo do Helpy, não uma "mensagem de montagem" do dono: não entra na cota do montador
  await logUsage(admin, s.owner_id, s.assistant_id, 'interno', MODELS.atendimento, usage);
  return textOf(res.content as Array<{ type: string; text?: string }>).slice(0, 2500);
}

// ------------------------------------------------------------
// Handler
// ------------------------------------------------------------

Deno.serve(vigiar('assistant-builder-chat', async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const user = await requireUser(req);
    const body = await req.json().catch(() => ({}));
    const action = String(body.action ?? 'load');
    const assistantId: string | null = body.assistant_id || null;
    // as três conferências são só leituras: saem juntas, e o erro que vale continua sendo o primeiro na ordem de antes
    const [termos, quemLido, donoLido] = await Promise.allSettled([
      exigirTermos(user.id),
      admin.from('profiles').select('tipo').eq('id', user.id).maybeSingle(),
      assistantId ? admin.from('assistants').select('id').eq('id', assistantId).eq('owner_id', user.id).maybeSingle() : Promise.resolve(null),
    ]);
    if (termos.status === 'rejected') throw termos.reason;
    // montar assistente é da empresa: funcionário e cliente não gastam IA aqui
    const quem = quemLido.status === 'fulfilled' ? quemLido.value.data : null;
    if (quem?.tipo && quem.tipo !== 'empresa') throw new UserError('Só a conta da empresa monta assistentes.', 403);

    if (assistantId) {
      if (donoLido.status === 'rejected') throw donoLido.reason;
      if (!donoLido.value?.data) throw new UserError('Assistente não encontrado.', 404);
    }

    if (action === 'load') {
      const [s, { payload }, publico] = await Promise.all([loadSession(user.id, assistantId), planInfo(user.id), publicInfo(assistantId)]);
      return json({ ...sessionPayload(s), messages: s.messages, publico, plano: payload });
    }

    if (action === 'message') {
      const inicio = Date.now();
      const tempos: Tempos = {};
      let marca = inicio;
      const anexos = validarAnexos(body.anexos);
      const text = String(body.message ?? '').trim().slice(0, 12000) || (anexos.length ? 'Segue o arquivo.' : '');
      if (!text) throw new UserError('Mensagem vazia.');
      const { plan, payload } = await planInfo(user.id);
      if (payload.expirado) throw new UserError('Seu teste grátis terminou. Escolha um plano para continuar.', 402);
      if (!plan.builderIA) {
        throw new UserError(`Montar conversando com a IA não faz parte do plano ${plan.nome}. Preencha a ficha campo por campo e publique do mesmo jeito.`, 402);
      }
      if (payload.builderRestantes <= 0) {
        throw new UserError('Você usou todas as mensagens de montagem deste mês. O documento continua editável à mão.', 429);
      }
      // assistente novo com o plano no limite: avisa já, antes de gastar a montagem num assistente que não vai poder ser publicado
      if (!assistantId) {
        const { count } = await admin.from('assistants').select('id', { count: 'exact', head: true }).eq('owner_id', user.id);
        if ((count ?? 0) >= plan.assistentes) {
          throw new UserError(`O plano ${plan.nome} permite ${plan.assistentes} assistente${plan.assistentes > 1 ? 's' : ''}. Mude de plano para criar mais.`, 402);
        }
      }
      somarTempo(tempos, 'plano', marca);
      marca = Date.now();

      // uma mensagem de cada vez por conta: duas abas (ou pedidos em paralelo) não passam juntas pela cota
      // nem gravam o documento uma por cima da outra
      const trava = `criador:${user.id}`;
      const { error: ocupado } = await admin.from('canal_eventos').insert({ id: trava });
      if (ocupado) {
        const { data: t } = await admin.from('canal_eventos').select('criado_em').eq('id', trava).maybeSingle();
        // trava esquecida (a função caiu no meio): vale no máximo 4 minutos
        if (t && Date.now() - new Date(t.criado_em).getTime() < 240e3) {
          throw new UserError('Ainda estou terminando a mensagem anterior. Espere alguns segundos e mande de novo.', 429);
        }
        await admin.from('canal_eventos').upsert({ id: trava, criado_em: new Date().toISOString() });
      }
      somarTempo(tempos, 'trava', marca);
      try {
      marca = Date.now();
      const s = await loadSession(user.id, assistantId);
      somarTempo(tempos, 'sessao', marca);
      const before = JSON.stringify(s.config);
      const { reply, usage, usageMateriais, model } = await chat(s, text, { s, userId: user.id, touched: new Set(), maxTabelas: plan.tabelas, vendaInteligente: plan.vendaInteligente, sinal: req.signal, tempos }, anexos);
      marca = Date.now();
      // a pessoa cancelou a resposta (fechou o pedido): o documento fica como estava
      if (req.signal?.aborted) {
        await logUsage(admin, user.id, assistantId, 'builder', model, usage);
        return json({ cancelado: true });
      }
      await saveSession(s);
      // o registro de uso (só depois que o documento foi gravado, como antes) vai junto com a segunda gravação
      const usoGravado = Promise.all([
        logUsage(admin, user.id, assistantId, 'builder', model, usage),
        // a transcrição dos arquivos é Haiku; entra no custo sem contar como mensagem de montagem
        usageMateriais.input ? logUsage(admin, user.id, assistantId, 'interno', MODELS.atendimento, usageMateriais) : null,
      ]);
      // a resposta guarda a versão mais nova do documento logo depois dela: é o
      // ponto para onde "desfazer até aqui" volta
      const ultima = s.messages[s.messages.length - 1];
      if (ultima?.role === 'assistant') {
        ultima.marco = s.historico[0]?.em ?? '';
        await saveSession(s);
      }
      await usoGravado;
      somarTempo(tempos, 'gravar', marca);
      console.log('[tempo]', JSON.stringify({ funcao: 'criador', total: Date.now() - inicio, anexos: anexos.length, ...tempos }));

      // o que mudou, para a tela piscar os campos certos
      const after = s.config;
      const prev = JSON.parse(before) as Config;
      const ops = [
        ...Object.keys(after.fields).filter((k) => JSON.stringify(after.fields[k]) !== JSON.stringify(prev.fields[k])),
        ...Object.keys(after.collections).filter((k) => JSON.stringify(after.collections[k]) !== JSON.stringify(prev.collections[k])),
      ].map((key) => ({ key }));

      return json({
        ...sessionPayload(s),
        message: reply,
        ops,
        plano: { ...payload, builderRestantes: Math.max(0, payload.builderRestantes - 1) },
      });
      } finally {
        await admin.from('canal_eventos').delete().eq('id', trava);
      }
    }

    if (action === 'set_model') {
      const modelo = String(body.modelo) as Modelo;
      if (!MODELOS.includes(modelo)) throw new UserError('Modelo de negócio inválido.');
      const s = await loadSession(user.id, assistantId);
      s.meta.business_model = modelo;
      if (body.ramo) s.meta.ramo = String(body.ramo).slice(0, 80);
      s.meta.catalogo = null;
      await saveSession(s);
      return json(sessionPayload(s));
    }

    if (action === 'venda_inteligente') {
      // ligar/desligar pela ficha, sem IA
      const s = await loadSession(user.id, assistantId);
      const ligar = !!body.ligar;
      if (ligar && !VENDE.includes(s.meta.business_model as Modelo)) throw new UserError('A Venda inteligente é para quem vende.');
      if (ligar && !(await planInfo(user.id)).plan.vendaInteligente) throw new UserError('A Venda inteligente faz parte do plano Profissional em diante. Mude de plano em Plano para usar.', 402);
      s.meta.venda_inteligente = ligar;
      s.schema = buildSchema(s.meta, s.config);
      await saveSession(s);
      return json(sessionPayload(s));
    }

    if (action === 'add_field') {
      const s = await loadSession(user.id, assistantId);
      const sec = SECOES_QUE_CRESCEM.includes(String(body.section)) ? String(body.section) : 'conhecimento';
      const rotulo = String(body.label ?? '').trim().slice(0, 60);
      if (!rotulo) throw new UserError('Dê um nome ao campo.');
      let key = slug(rotulo) || 'campo';
      const existentes = new Set([...allFields(s.schema).map((f) => f.key), ...allCollections(s.schema).map((c) => c.key)]);
      while (existentes.has(key)) key += '_2';
      s.meta.extra_fields[sec] = [
        ...(s.meta.extra_fields[sec] ?? []),
        { key, label: rotulo, type: body.type === 'textarea' ? 'textarea' : 'text', importance: 'optional', hint: String(body.hint ?? '').slice(0, 160) || undefined, custom: true },
      ];
      await saveSession(s);
      return json(sessionPayload(s));
    }

    if (action === 'definir_venda') {
      // ligar/desligar a venda pelo chat direto da Carteira (sem IA)
      if (!assistantId) throw new UserError('Escolha o assistente.');
      const { data: a } = await admin.from('assistants').select('config').eq('id', assistantId).eq('owner_id', user.id).maybeSingle();
      if (!a) throw new UserError('Assistente não encontrado.', 404);
      const campos = {
        venda_no_chat: { value: body.vender ? VENDA_SIM : VENDA_NAO, status: 'confirmado' },
        venda_estoque: { value: body.estoque === false ? 'Não mexer no estoque' : 'Sim, baixa na tabela de Dados', status: 'confirmado' },
        // regra de frete escolhida na Carteira (texto livre: "R$ 12", "grátis acima de R$ 100, senão R$ 12", "só retirada")
        ...(typeof body.frete === 'string'
          ? { frete_chat: body.frete.trim() ? { value: body.frete.trim().slice(0, 200), status: 'confirmado' } : { value: '', status: 'vazio' } }
          : {}),
      };
      const config = normalizeConfig(a.config);
      Object.assign(config.fields, campos);
      await admin.from('assistants').update({ config }).eq('id', assistantId).eq('owner_id', user.id);
      // a edição aberta no montador também passa a ter a mesma escolha
      const { data: abertas } = await admin.from('builder_sessions').select('id, config').eq('owner_id', user.id).eq('assistant_id', assistantId).eq('status', 'active');
      for (const sessao of abertas ?? []) {
        const c = normalizeConfig(sessao.config);
        Object.assign(c.fields, campos);
        await admin.from('builder_sessions').update({ config: c }).eq('id', sessao.id);
      }
      return json({ ok: true, vender: !!body.vender, estoque: body.estoque !== false });
    }

    if (action === 'ensinar') {
      // resposta da equipe a um aviso ou a uma pergunta sem resposta: vira
      // pergunta frequente do assistente, sem passar pelo montador (sem IA)
      if (!assistantId) throw new UserError('Escolha o assistente.');
      const pergunta = String(body.pergunta ?? '').trim().slice(0, 300);
      const resposta = String(body.resposta ?? '').trim().slice(0, 2000);
      if (!pergunta || !resposta) throw new UserError('Escreva a resposta.');
      const { data: a } = await admin.from('assistants').select('config').eq('id', assistantId).eq('owner_id', user.id).maybeSingle();
      if (!a) throw new UserError('Assistente não encontrado.', 404);
      // equipe: confirmada em Avisos, o atendimento dá prioridade a ela
      const item = { pergunta, resposta, equipe: 'sim' };
      const juntar = (cfgIn: Partial<Config> | null) => {
        const c = normalizeConfig(cfgIn);
        const faq = (c.collections.faq ?? []).filter((x) => String(x.pergunta ?? '').trim().toLowerCase() !== pergunta.toLowerCase());
        c.collections.faq = [...faq, item].slice(-200);
        return c;
      };
      await admin.from('assistants').update({ config: juntar(a.config) }).eq('id', assistantId).eq('owner_id', user.id);
      const { data: abertas } = await admin.from('builder_sessions').select('id, config').eq('owner_id', user.id).eq('assistant_id', assistantId).eq('status', 'active');
      for (const sessao of abertas ?? []) await admin.from('builder_sessions').update({ config: juntar(sessao.config) }).eq('id', sessao.id);
      const agora = new Date().toISOString();
      if (body.alerta_id) {
        await admin.from('alertas').update({ visto_em: agora, resposta, respondido_em: agora }).eq('id', String(body.alerta_id)).eq('owner_id', user.id);
      }
      let entregue: boolean | 'com_equipe' = false;
      if (body.lacuna_id) {
        const { data: g } = await admin.from('assistant_gaps').update({ resolvida: true }).eq('id', String(body.lacuna_id)).eq('assistant_id', assistantId).select('conversa_id').maybeSingle();
        // quem perguntou ainda está na conversa: a resposta chega para ele também
        // o assistente recebe a informação e continua o atendimento de quem perguntou
        if (g?.conversa_id) entregue = await retomarComRetorno(admin, g.conversa_id, user.id, { pergunta, resposta }).catch((e) => {
          console.error('[ensinar] retomar', e);
          return false;
        });
      }
      return json({ ok: true, entregue });
    }

    if (action === 'undo') {
      const s = await loadSession(user.id, assistantId);
      const antes = { config: structuredClone(s.config), meta: structuredClone(s.meta), schema: s.schema };
      if (!desfazer(s, 1)) throw new UserError('Não há mais nada para desfazer.');
      await restaurarAgenda(s);
      const removidas = await apagarTabelasDesfeitas(user.id, antes.meta, s.meta);
      s.messages = [...s.messages, { role: 'aviso', content: `Desfiz um passo. ${oQueVoltou(antes, s, removidas)}` }];
      await saveSession(s);
      return json({ ...sessionPayload(s), messages: s.messages });
    }

    if (action === 'undo_ate') {
      // volta o documento e a conversa para logo depois de uma resposta do Helpy
      const s = await loadSession(user.id, assistantId);
      const i = s.messages.findIndex((m) => m.role === 'assistant' && m.id && m.id === String(body.mensagem ?? ''));
      const alvo = s.messages[i];
      if (i < 0 || alvo.marco === undefined) throw new UserError('Não dá para voltar até essa mensagem.');
      const antes = { config: structuredClone(s.config), meta: structuredClone(s.meta), schema: s.schema };
      const limite = alvo.marco ? new Date(alvo.marco).getTime() : -Infinity;
      let passos = 0;
      while (s.historico.length && new Date(s.historico[0].em).getTime() > limite) passos += desfazer(s, 1);
      await restaurarAgenda(s);
      const removidas = passos ? await apagarTabelasDesfeitas(user.id, antes.meta, s.meta) : [];
      const sairam = s.messages.length - (i + 1);
      s.messages = [
        ...s.messages.slice(0, i + 1),
        { role: 'aviso', content: `Voltei até aqui${sairam ? ` (${sairam} ${sairam === 1 ? 'mensagem saiu' : 'mensagens saíram'})` : ''}. ${passos ? oQueVoltou(antes, s, removidas) : 'O documento já estava assim.'}` },
      ];
      s.historicoMexido = true;
      await saveSession(s);
      return json({ ...sessionPayload(s), messages: s.messages });
    }

    if (action === 'remove_material') {
      const s = await loadSession(user.id, assistantId);
      s.meta.materiais = (s.meta.materiais ?? []).filter((m) => m.id !== String(body.material_id));
      await saveSession(s);
      return json(sessionPayload(s));
    }

    // antes de publicar: o que o dono disse na conversa e não ficou gravado em lugar nenhum
    if (action === 'conferir') {
      // só quem monta conversando (a conferência lê a conversa) e no máximo uma vez a cada 30 segundos
      const { plan: planoC, payload: pc } = await planInfo(user.id);
      if (!planoC.builderIA || pc.expirado) return json({ faltando: [] });
      if (await jaVista(admin, `conferir:${user.id}:${Math.floor(Date.now() / 30000)}`)) return json({ faltando: [] });
      const s = await loadSession(user.id, assistantId);
      const falas = s.messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? '').trim()).filter((t) => t.length > 3);
      if (!falas.length) return json({ faltando: [] });
      // o que mora fora da ficha também conta: tabelas (com as colunas) e a agenda
      const idsTab = [...(s.meta.tabelas_criadas ?? []), ...(s.meta.tabelas_ligadas ?? [])];
      const { data: tabs } = idsTab.length
        ? await admin.from('tabelas').select('id, nome, tabela_colunas!tabela_colunas_tabela_id_fkey(rotulo)').eq('owner_id', user.id).in('id', idsTab)
        : { data: [] as { nome: string; tabela_colunas?: { rotulo: string }[] }[] };
      const { data: agendaC } = await admin.from('agenda_config').select('ativa, horarios, duracao_min, intervalo_min, vagas, servicos, antecedencia_horas').eq('owner_id', user.id).maybeSingle();
      const usage = emptyUsage();
      const res = await anthropic.messages.create({
        model: MODELS.builder,
        max_tokens: 6000,
        output_config: {
          effort: 'medium',
          format: {
            type: 'json_schema',
            schema: {
              type: 'object',
              properties: {
                faltando: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: { disse: { type: 'string' }, onde: { type: 'string' } },
                    required: ['disse', 'onde'],
                    additionalProperties: false,
                  },
                },
              },
              required: ['faltando'],
              additionalProperties: false,
            },
          },
        },
        system: 'Você confere a montagem de um atendente virtual antes de ele ir ao ar. Compare o que o DONO disse na conversa com a FICHA gravada. Liste só informações concretas que o dono deu e que NÃO estão na ficha (nem nas tabelas citadas), e que um cliente perguntaria (preço, prazo, horário, regra, forma de pagamento, endereço, política, condição) ou que mudam o jeito de atender (o que o atendente nunca pode fazer ou prometer, quando chamar a equipe). Quando o dono falou do mesmo assunto mais de uma vez, vale só a ÚLTIMA versão (a mais abaixo na lista): compare essa com a ficha e nunca cite uma versão antiga. Ignore o que ele mesmo desfez, opiniões, perguntas, conversa sobre a montagem e dados que já estão na ficha com outras palavras. Em "disse": a informação, curta, como o dono disse. Em "onde": o campo da ficha onde ela deveria estar (nome simples). No máximo 8 itens. Se estiver tudo gravado, devolva a lista vazia.',
        messages: [{
          role: 'user',
          content: `FALAS DO DONO (em ordem):\n${falas.slice(-60).join('\n---\n').slice(-40000)}\n\nFICHA GRAVADA:\n${describeConfig(s.schema, s.config).slice(0, 60000)}${tabs?.length ? `\n\nTABELAS LIGADAS (cada item, preço e estoque estão nelas): ${tabs.map((t) => `${t.nome} (colunas: ${(t.tabela_colunas ?? []).map((c) => c.rotulo).join(', ')})`).join('; ')}` : ''}${agendaC?.ativa ? `\n\nAGENDA GRAVADA: ${JSON.stringify(agendaC).slice(0, 4000)}` : ''}`,
        }],
      });
      addUsage(usage, res.usage);
      // conta como uma mensagem do criador (é uma leitura da conversa feita pelo mesmo modelo)
      await logUsage(admin, user.id, assistantId, 'builder', MODELS.builder, usage);
      let faltando: { disse: string; onde: string }[] = [];
      try {
        faltando = (JSON.parse(textOf(res.content as Array<{ type: string; text?: string }>))?.faltando ?? []).slice(0, 8);
      } catch {
        faltando = [];
      }
      return json({ faltando: faltando.map((f) => ({ disse: String(f.disse ?? '').slice(0, 200), onde: String(f.onde ?? '').slice(0, 60) })).filter((f) => f.disse) });
    }

    if (action === 'finalize') {
      const s = await loadSession(user.id, assistantId);
      if (!s.meta.business_model) throw new UserError('Conte o que o negócio faz (ou escolha o tipo de negócio) antes de publicar.');
      const faltando = missingCritical(s.schema, s.config);
      if (faltando.length) throw new UserError(`Ainda falta: ${faltando.join(', ')}.`);

      const { plan, payload } = await planInfo(user.id);
      if (payload.expirado) throw new UserError('Seu teste grátis terminou. Escolha um plano para publicar.', 402);

      // o assistente leva a memória da montagem (o que o dono quer e a conversa) e o manual do
      // especialista do ramo (escrito uma vez; de novo só se mudar o ramo ou o tipo de negócio).
      // As duas leituras não dependem uma da outra: saem juntas.
      const inicioPublicar = Date.now();
      const base = { business_model: s.meta.business_model, business_type: s.meta.ramo };
      const meta = s.meta as Record<string, unknown>;
      const precisaDossie = !meta.dossie || meta.dossie_chave !== chaveDoDossie(base);
      const [briefing, dossie] = await Promise.allSettled([
        resumirIntencao(s),
        precisaDossie ? escreverDossie({ ...base, owner_id: user.id, id: assistantId, schema: s.schema, config: s.config }) : Promise.resolve(null),
      ]);
      if (briefing.status === 'fulfilled') s.meta.briefing = briefing.value;
      else console.error('[briefing]', (briefing.reason as Error)?.message);
      if (dossie.status === 'fulfilled' && dossie.value !== null) {
        meta.dossie = dossie.value;
        meta.dossie_chave = chaveDoDossie(base);
      } else if (dossie.status === 'rejected') console.error('[dossie]', (dossie.reason as Error)?.message);
      console.log('[tempo]', JSON.stringify({ funcao: 'publicar', leituras: Date.now() - inicioPublicar, dossie: precisaDossie }));
      s.meta.conversa = conversaDe(s.messages).slice(-80);

      // quis o link de pagamento e a Carteira não está ativa: a escolha fica guardada, o assistente anota
      // o pedido enquanto isso (atendimento.ts) e a tela diz o que falta
      let avisoCarteira = '';
      if (valueOf(s.config, 'venda_no_chat') === VENDA_SIM) {
        const [recebe, carteira] = await Promise.all([vendeOnline(admin, user.id).catch(() => false), configLigada('carteira_disponivel').catch(() => false)]);
        if (!recebe) {
          avisoCarteira = carteira
            ? 'Para o assistente mandar o link de pagamento, falta ativar a Carteira: abra Carteira no menu e ative (leva poucos minutos). Enquanto isso, ele anota o pedido e ele aparece em Pedidos para a sua equipe combinar o pagamento. Quando a Carteira estiver ativa, o link passa a sair sozinho.'
            : 'Para o assistente mandar o link de pagamento, ligue a sua conta do Asaas em Carteira, no menu (você cria a conta lá e cola a chave de acesso). Enquanto isso, ele anota o pedido e ele aparece em Pedidos para a sua equipe combinar o pagamento. Quando a conta estiver ligada, o link passa a sair sozinho.';
        }
      }

      const name = valueOf(s.config, 'nome_assistente') || valueOf(s.config, 'nome_negocio') || 'Assistente';
      const row = {
        name: name.slice(0, 80),
        business_type: s.meta.ramo,
        business_model: s.meta.business_model,
        schema: s.schema,
        config: s.config,
        meta: s.meta,
      };

      let assistant;
      if (assistantId) {
        const { data, error } = await admin.from('assistants').update(row).eq('id', assistantId).select('*').single();
        if (error) throw error;
        assistant = data;
      } else {
        const { count } = await admin.from('assistants').select('id', { count: 'exact', head: true }).eq('owner_id', user.id);
        if ((count ?? 0) >= plan.assistentes) {
          throw new UserError(`O plano ${plan.nome} permite ${plan.assistentes} assistente${plan.assistentes > 1 ? 's' : ''}. Mude de plano para criar mais.`, 402);
        }
        const { data, error } = await admin
          .from('assistants')
          .insert({ ...row, owner_id: user.id, public_token: token(), is_public: true })
          .select('*')
          .single();
        // o banco conta de novo com trava (dois "publicar" ao mesmo tempo): o que passou do plano volta com o aviso
        if (error?.code === 'P0001') throw new UserError(error.message, 402);
        if (error) throw error;
        assistant = data;
      }

      // tabelas criadas durante a montagem passam a ser consultadas por ele
      // (só as que são desta conta: a lista mora na sessão, que o navegador consegue editar)
      const pedidas = [...(s.meta.tabelas_criadas ?? []), ...(s.meta.tabelas_ligadas ?? [])].filter((id: unknown) => typeof id === 'string');
      const { data: minhas } = pedidas.length
        ? await admin.from('tabelas').select('id').eq('owner_id', user.id).in('id', pedidas)
        : { data: [] };
      const criadas = (minhas ?? []).map((t) => t.id);
      // tabelas da conta que nenhum assistente consulta (importadas em Dados antes de criar o assistente) também passam a valer
      // (menos as que parecem de uso interno: clientes, custos, fornecedores, equipe; o assistente leria isso para o cliente final)
      const { data: todas } = await admin.from('tabelas').select('id, nome').eq('owner_id', user.id);
      const ids = (todas ?? []).map((t) => t.id);
      if (ids.length) {
        const INTERNA = /client|custo|fornecedor|funcion[aá]ri|sal[aá]ri|folha|despesa|contas? a (pagar|receber)|lucro|margem|cpf|cnpj|senha|rg\b|cadastro de pessoas|leads?\b|contatos?\b/i;
        const [{ data: ligadas }, { data: colunas }] = await Promise.all([
          admin.from('assistente_tabelas').select('tabela_id').in('tabela_id', ids),
          admin.from('tabela_colunas').select('tabela_id, chave, rotulo').in('tabela_id', ids),
        ]);
        const usadas = new Set((ligadas ?? []).map((l) => l.tabela_id));
        const interna = (t: { id: string; nome: string | null }) =>
          INTERNA.test(String(t.nome ?? '')) || (colunas ?? []).some((c) => c.tabela_id === t.id && /cpf|cnpj|senha|custo|sal[aá]rio|margem/i.test(`${c.chave} ${c.rotulo ?? ''}`));
        for (const t of todas ?? []) if (!usadas.has(t.id) && !criadas.includes(t.id) && !interna(t)) criadas.push(t.id);
      }
      if (criadas.length) {
        await admin.from('assistente_tabelas').upsert(criadas.map((tabela_id) => ({ assistant_id: assistant.id, tabela_id })));
      }

      await admin.from('builder_sessions').update({ status: 'done', assistant_id: assistant.id }).eq('id', s.id);
      // loja que ainda não vende pelo chat: a tela sugere a Carteira (sem gastar mensagem do montador)
      const vendeProduto = s.meta.business_model === 'produto' || s.meta.business_model === 'assinatura';
      return json({
        assistant,
        sugerir_venda: vendeProduto && !/^sim/i.test(valueOf(s.config, 'venda_no_chat')) && valueOf(s.config, 'venda_no_chat') !== VENDA_ANOTA,
        ...(avisoCarteira ? { aviso: avisoCarteira } : {}),
      });
    }

    if (action === 'reset') {
      let q = admin.from('builder_sessions').update({ status: 'done' }).eq('owner_id', user.id).eq('status', 'active');
      q = assistantId ? q.eq('assistant_id', assistantId) : q.is('assistant_id', null);
      await q;
      const s = await createSession(user.id, assistantId);
      return json({ ...sessionPayload(s), messages: [] });
    }

    if (action === 'share') {
      if (!assistantId) throw new UserError('Publique o assistente antes de gerar o link.');
      const patch: Record<string, unknown> = { is_public: body.ligado !== false };
      if (body.regenerar === true) patch.public_token = token();
      const { data, error } = await admin.from('assistants').update(patch).eq('id', assistantId).select('public_token, is_public').single();
      if (error) throw error;
      return json({ token: data.public_token, is_public: data.is_public });
    }

    throw new UserError(`Ação desconhecida: ${action}`);
  } catch (err) {
    if (err instanceof UserError) return json({ error: err.message }, err.status);
    console.error('[builder]', err);
    return json({ error: 'Algo deu errado do nosso lado. Tente de novo em instantes.' }, 500);
  }
}));

