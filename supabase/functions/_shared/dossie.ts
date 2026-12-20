// ============================================================
// Dossiê do especialista: o que um profissional sênior do ramo sabe.
//
// O modelo forte escreve uma vez (ao publicar, ou na primeira conversa de um
// assistente antigo) e o modelo barato lê em toda conversa, guardado no cache
// do prompt (custa quase nada por mensagem). Os dados do negócio continuam
// vindo só da ficha: o dossiê traz o conhecimento do ramo, não preços nem prazos.
// ============================================================

import { addUsage, anthropic, emptyUsage, logUsage, MODELS, textOf } from './ai.ts';
import { admin } from './db.ts';
import { allCollections, normalizeConfig, type Schema, valueOf } from './schema.ts';

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

const PAPEL: Record<string, string> = {
  produto: 'vendedor sênior de loja deste ramo',
  servico: 'consultor de vendas sênior deste ramo',
  curso: 'consultor educacional sênior que vende cursos deste ramo',
  assinatura: 'vendedor sênior de planos e assinaturas deste ramo',
  agendamento: 'recepcionista sênior deste ramo, que conhece os procedimentos',
  informativo: 'atendente sênior que domina este assunto',
  educacional: 'professor sênior desta matéria e desta faixa de idade',
  suporte: 'analista de suporte sênior deste produto ou serviço',
};

const ROTEIRO_VENDA = [
  'Perguntas de diagnóstico que um profissional sênior faz antes de recomendar, e o que cada resposta muda.',
  'O que o cliente deste ramo realmente quer e o que ele teme (o que não diz, mas pesa na decisão).',
  'Objeções típicas deste ramo e como um sênior responde a cada uma, com o argumento que funciona.',
  'Detalhes técnicos e termos do ramo que dão segurança ao cliente, explicados de um jeito simples.',
  'Erros comuns de atendente neste ramo, que fazem perder a venda ou a confiança.',
  'Sinais de que o cliente está pronto para fechar, e sinais de que ainda não está.',
];

const ROTEIRO_PROFESSOR = [
  'Como pessoas desta idade e desta série aprendem melhor esta matéria (linguagem, exemplos, ritmo).',
  'Os erros e confusões mais comuns dos alunos nesta matéria, e a pista certa para cada um.',
  'Analogias e exemplos concretos do dia a dia que funcionam para estes conteúdos.',
  'Como conferir se o aluno entendeu de verdade, sem só perguntar "entendeu?".',
  'Como manter a motivação de quem trava ou desanima nesta idade.',
];

const ROTEIRO_SUPORTE = [
  'Os problemas mais comuns deste tipo de produto ou serviço e a causa mais provável de cada um.',
  'A ordem de diagnóstico de um analista sênior (do mais simples e mais provável para o mais raro).',
  'Perguntas que separam rápido um problema do outro.',
  'Como acalmar o cliente frustrado deste ramo e o que nunca dizer.',
  'Quando o caso precisa de uma pessoa da equipe.',
];

/** Escreve o dossiê do ramo para este assistente. Devolve o texto (até ~3000 caracteres). */
export async function escreverDossie(
  a: { owner_id: string; id?: string | null; business_model?: string | null; business_type?: string | null; schema?: Schema | null; config?: unknown },
): Promise<string> {
  const modelo = a.business_model || a.schema?.business_model || 'servico';
  const ramo = String(a.business_type ?? '').trim() || 'o ramo descrito na ficha';
  const roteiro = modelo === 'educacional' ? ROTEIRO_PROFESSOR : modelo === 'suporte' ? ROTEIRO_SUPORTE : ROTEIRO_VENDA;
  // só o que define o ramo (o que fazem, para quem, os nomes do que oferecem): nada de preço, prazo ou condição,
  // para o manual não repetir a ficha nem ficar desatualizado quando o dono mudar um valor
  const cfg = normalizeConfig(a.config);
  const sobre = ['nome_negocio', 'descricao_negocio', 'publico_alvo', 'assuntos_cobertos', 'nivel_alunos', 'materia']
    .map((k) => valueOf(cfg, k)).filter(Boolean).join('\n').slice(0, 3000);
  const itens = (a.schema ? allCollections(a.schema) : [])
    .filter((c) => !['contatos', 'faq'].includes(c.key))
    .flatMap((c) => (cfg.collections[c.key] ?? []).map((it) => String(it?.[c.item_fields[0]?.key] ?? '').trim()).filter(Boolean))
    .slice(0, 40).join(', ');
  const ficha = `${sobre}${itens ? `\nO que oferecem: ${itens}` : ''}`;
  const usage = emptyUsage();
  const res = await anthropic.messages.create({
    model: MODELS.builder,
    max_tokens: 5000,
    output_config: { effort: 'medium' },
    messages: [{
      role: 'user',
      content:
        `Você é um ${PAPEL[modelo] ?? PAPEL.servico} com 15 anos de experiência no Brasil, no ramo: ${ramo}.\n` +
        `Escreva o MANUAL DO ESPECIALISTA para um atendente de IA deste negócio: o conhecimento de ofício que só um profissional experiente tem, ` +
        `para ele atender como um sênior. Em português do Brasil, em tópicos curtos ("- "), nestas seções:\n` +
        roteiro.map((r, i) => `${i + 1}. ${r}`).join('\n') +
        `\n${roteiro.length + 1}. COMO UM SÊNIOR CONDUZ: as três situações mais difíceis deste ramo (ex.: uma objeção forte; um cliente inseguro ou um aluno travado), ` +
        `cada uma descrita em 2 a 3 linhas: o que ele pergunta primeiro, o que mostra, o que evita e como fecha. Descreva o movimento, sem escrever falas prontas ` +
        `nem frases entre aspas (o atendente usa as próprias palavras), e sem números nem condições.` +
        `\n\nRegras: nada genérico que serviria para qualquer negócio; tudo específico deste ramo. Nenhum número, preço, prazo, ` +
        `desconto, condição ou política (nem de mercado): isso vem da ficha do negócio, que muda e manda sempre. Fale do ofício, ` +
        `nunca sugira tirar itens, mudar pacote ou condição, reservar, separar ou guardar algo (isso é decisão da ficha), nem diga quanto dura ou rende um serviço, ` +
        `não deste negócio em particular. Perguntas de diagnóstico e "erros comuns" falam só do pedido (o cabelo, o pet, a festa, o objetivo, ` +
        `o uso do produto). Saúde, gravidez, idade, peso, deficiência, renda ou família só entram nas perguntas quando o próprio serviço ` +
        `deste ramo é sobre isso (consulta, exame, tratamento, treino, crédito, a saúde do pet); fora disso, não mande perguntar nem diga que é erro ` +
        `não perguntar, e uma contraindicação só entra como algo que o atendente aplica se o cliente contar. ` +
        `Sem introdução nem conclusão. No máximo 4200 caracteres, cobrindo todas as seções.\n\n<sobre_o_negocio>\n${ficha}\n</sobre_o_negocio>`,
    }],
  });
  addUsage(usage, res.usage);
  await logUsage(admin, a.owner_id, a.id ?? null, 'interno', MODELS.builder, usage).catch(() => {});
  let texto = textOf(res.content as Array<{ type: string; text?: string }>).trim();
  // passou do tamanho: corta na última linha inteira, nunca no meio de uma palavra
  if (res.stop_reason === 'max_tokens' || texto.length > 5200) {
    const ate = texto.slice(0, 5200);
    texto = ate.slice(0, Math.max(ate.lastIndexOf('\n'), 0)) || ate;
  }
  return texto;
}

/** A chave que diz se o dossiê ainda vale: muda quando muda o ramo ou o tipo de negócio. */
export const chaveDoDossie = (a: { business_model?: string | null; business_type?: string | null }) =>
  `v7|${a.business_model ?? ''}|${String(a.business_type ?? '').trim().toLowerCase()}`; // v7: assunto pessoal só quando o serviço é sobre ele; v6: diagnóstico só sobre o pedido, nunca assunto pessoal; v5: sem reservar nem duração; v4: só ofício, sem dados da ficha, com o movimento do sênior (sem falas prontas)

/**
 * Assistente publicado antes do dossiê existir: escreve em segundo plano, sem atrasar a conversa.
 * A próxima conversa já sai com ele. Tenta no máximo uma vez por dia.
 */
export function garantirDossie(a: { id: string; owner_id: string; business_model?: string | null; business_type?: string | null; schema?: Schema | null; config?: unknown; meta?: Record<string, unknown> | null }) {
  const meta = (a.meta ?? {}) as Record<string, unknown>;
  if (meta.dossie && meta.dossie_chave === chaveDoDossie(a)) return;
  const tentou = Date.parse(String(meta.dossie_tentado ?? ''));
  // a espera de um dia vale para a mesma versão: manual de versão nova é escrito na hora
  if (tentou && meta.dossie_tentado_chave === chaveDoDossie(a) && Date.now() - tentou < 864e5) return;
  const tarefa = (async () => {
    // marca antes, para duas conversas juntas não escreverem dois dossiês
    const { data: atual } = await admin.from('assistants').select('meta').eq('id', a.id).maybeSingle();
    const m = (atual?.meta ?? {}) as Record<string, unknown>;
    if (m.dossie && m.dossie_chave === chaveDoDossie(a)) return;
    await admin.from('assistants').update({ meta: { ...m, dossie_tentado: new Date().toISOString(), dossie_tentado_chave: chaveDoDossie(a) } }).eq('id', a.id);
    const dossie = await escreverDossie(a);
    if (!dossie) return;
    const { data: depois } = await admin.from('assistants').select('meta').eq('id', a.id).maybeSingle();
    await admin.from('assistants').update({ meta: { ...(depois?.meta ?? {}), dossie, dossie_chave: chaveDoDossie(a) } }).eq('id', a.id);
  })().catch((e) => console.error('[dossie]', (e as Error).message));
  if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(tarefa);
}
