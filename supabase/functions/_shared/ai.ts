// ============================================================
// Cliente da IA, escolha de modelo e cálculo de custo.
//
// Trocar de modelo é mudar uma linha aqui (ou as variáveis de ambiente
// HELPY_MODEL_BUILDER / HELPY_MODEL_ATENDIMENTO).
// ============================================================

import Anthropic from 'npm:@anthropic-ai/sdk@^0.131.0';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

export const MODELS = {
  // Montar o assistente pede qualidade e acontece poucas vezes.
  builder: Deno.env.get('HELPY_MODEL_BUILDER') ?? 'claude-sonnet-5-5',
  // Atendimento é o grosso do volume: modelo rápido e barato.
  atendimento: Deno.env.get('HELPY_MODEL_ATENDIMENTO') ?? 'claude-haiku-5-5',
  // Reserva: se o modelo principal recusar uma conversa (filtro de segurança
  // com falso positivo), a mesma rodada é refeita aqui, sem o cliente perceber.
  reserva: Deno.env.get('HELPY_MODEL_RESERVA') ?? 'claude-haiku-4-5',
};

// US$ por milhão de tokens: entrada, saída, leitura de cache, escrita de cache (5 min)
const PRICES: Record<string, [number, number, number, number]> = {
  'claude-haiku-5-5': [0.1, 0.5, 0.01, 0.125], // até 100 mil tokens de entrada
  'claude-haiku-4-5': [1, 5, 0.1, 1.25],
  'claude-sonnet-5-5': [2, 10, 0.1, 2.5],
  'claude-opus-5-5': [4, 20, 0.2, 5],
};

/**
 * Crédito da IA acabou (ou a chave foi recusada): nada do Helpy responde. Avisa no painel de quem
 * administra o Helpy (contas no plano interno), uma vez por dia, para não ficar fora do ar sem ninguém saber.
 */
let avisadoEm = 0;
async function avisarFaltaDeCredito(motivo: string) {
  if (Date.now() - avisadoEm < 30 * 60_000) return; // no máximo uma tentativa a cada meia hora por instância
  avisadoEm = Date.now();
  try {
    const { admin } = await import('./db.ts');
    const dia = new Date().toISOString().slice(0, 10);
    const chave = `servico:ia-sem-credito:${dia}`;
    const { data: donos } = await admin.from('profiles').select('id').eq('plan', 'interno');
    for (const d of donos ?? []) {
      const { count } = await admin.from('alertas').select('id', { count: 'exact', head: true }).eq('owner_id', d.id).eq('chave', chave);
      if (count) continue;
      await admin.from('alertas').insert({
        owner_id: d.id, origem: 'sistema', chave,
        assunto: 'A IA do Helpy parou: ' + motivo,
        detalhe: 'Nenhum assistente nem o criador conseguem responder até isso ser resolvido. Entre em console.anthropic.com, em Plans & Billing, recarregue o crédito e ligue a recarga automática.',
      });
    }
  } catch (e) {
    console.error('[ia] aviso de crédito', (e as Error).message);
  }
}

export const anthropic = new Anthropic({
  apiKey: Deno.env.get('ANTHROPIC_API_KEY'),
  // olha toda resposta da IA: crédito no fim ou chave recusada viram aviso para quem administra o Helpy
  fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
    const r = await fetch(url, init);
    if (r.status === 400 || r.status === 401 || r.status === 403) {
      const texto = await r.clone().text().catch(() => '');
      if (/credit balance is too low/i.test(texto)) avisarFaltaDeCredito('o crédito acabou').catch(() => {});
      else if (r.status === 401 || /invalid x-api-key|authentication_error/i.test(texto)) avisarFaltaDeCredito('a chave da IA foi recusada').catch(() => {});
    }
    return r;
  },
});

// pesquisa na internet do atendente: US$ 10 por mil buscas
const PRECO_BUSCA = 0.01;

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number; // gravado por 5 minutos (1,25x a entrada)
  cacheWrite1h?: number; // gravado por 1 hora (2x a entrada)
  buscas: number;
}

export const emptyUsage = (): UsageTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, buscas: 0 });

export function addUsage(t: UsageTotals, u: Anthropic.Usage | Anthropic.Beta.BetaUsage | undefined) {
  if (!u) return;
  t.input += u.input_tokens ?? 0;
  t.output += u.output_tokens ?? 0;
  t.cacheRead += u.cache_read_input_tokens ?? 0;
  // a gravação de 1 hora custa diferente da de 5 minutos: separa pelo detalhe que a API devolve
  const umaHora = (u as { cache_creation?: { ephemeral_1h_input_tokens?: number } }).cache_creation?.ephemeral_1h_input_tokens ?? 0;
  t.cacheWrite += Math.max(0, (u.cache_creation_input_tokens ?? 0) - umaHora);
  t.cacheWrite1h = (t.cacheWrite1h ?? 0) + umaHora;
  t.buscas += u.server_tool_use?.web_search_requests ?? 0;
}

export function costUsd(model: string, t: UsageTotals): number {
  const p = PRICES[model] ?? PRICES['claude-sonnet-5-5'];
  return (t.input * p[0] + t.output * p[1] + t.cacheRead * p[2] + t.cacheWrite * p[3] + (t.cacheWrite1h ?? 0) * p[0] * 2) / 1_000_000 + (t.buscas ?? 0) * PRECO_BUSCA;
}

export async function logUsage(
  db: SupabaseClient,
  ownerId: string,
  assistantId: string | null,
  // atendimento: conversa real com cliente (conta na cota) · teste: modo Testar do dono ·
  // interno: custo do próprio Helpy (resumo, leitura de anexo, relatório, suporte, aprendizado). Os dois últimos não contam na cota.
  kind: 'builder' | 'atendimento' | 'teste' | 'interno',
  model: string,
  t: UsageTotals,
) {
  const { error } = await db.from('usage_events').insert({
    owner_id: ownerId,
    assistant_id: assistantId,
    kind,
    model,
    input_tokens: t.input,
    output_tokens: t.output,
    cache_read_tokens: t.cacheRead,
    cache_write_tokens: t.cacheWrite + (t.cacheWrite1h ?? 0),
    cost_usd: costUsd(model, t),
  });
  if (error) console.error('[usage]', error.message);
}

export const textOf = (content: Array<{ type: string; text?: string }>) =>
  content
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n')
    .trim();
