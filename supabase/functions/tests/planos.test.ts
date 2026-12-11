// O servidor (_shared/plans.ts) e a tela (src/lib/plans.js) precisam ter os mesmos planos e preços:
// se divergirem, o cliente vê um limite ou um preço e paga ou recebe outro.
import { assertEquals } from 'jsr:@std/assert@1';
import * as servidor from '../_shared/plans.ts';
import * as tela from '../../../src/lib/plans.js';

const CAMPOS = ['nome', 'preco', 'precoMensal', 'assistentes', 'builderIA', 'builderMsgs', 'atendimentos', 'mensagens', 'ticketsAbertos',
  'chamados', 'chamadosAvancados', 'integracoes', 'vendaInteligente', 'canaisMeta', 'tabelas', 'msgsPorAtendimento', 'funcionarios'];

Deno.test('planos: os mesmos planos no servidor e na tela', () => {
  assertEquals(Object.keys(tela.PLANS).sort(), Object.keys(servidor.PLANS).sort());
});

for (const id of Object.keys(servidor.PLANS) as servidor.PlanId[]) {
  Deno.test(`planos: ${id} igual no servidor e na tela`, () => {
    const s = servidor.PLANS[id] as unknown as Record<string, unknown>;
    const t = (tela.PLANS as Record<string, Record<string, unknown>>)[id];
    for (const c of CAMPOS) assertEquals(t[c], s[c], `${id}.${c}`);
  });
}

Deno.test('planos: preços do uso extra e da vaga iguais', () => {
  assertEquals(tela.PRECO_EXTRA, servidor.PRECO_EXTRA);
  assertEquals(tela.PRECO_EXTRA_BUSINESS, servidor.PRECO_EXTRA_BUSINESS);
  assertEquals(tela.PRECO_FUNCIONARIO_EXTRA, servidor.PRECO_FUNCIONARIO_EXTRA);
});

Deno.test('planos: preços cobrados iguais aos que a tela mostra', () => {
  const p = servidor.precosVigentes(false);
  assertEquals(tela.PRECOS_PADRAO.planos, p.planos);
  assertEquals(tela.PRECOS_PADRAO.vaga, p.vaga);
  assertEquals(tela.PRECOS_PADRAO.extraPlano, p.extraPlano);
  assertEquals(tela.PRECOS_PADRAO.vendas, servidor.TAXA_VENDAS);
});

Deno.test('planos: conta sem plano conhecido cai no teste grátis', () => {
  assertEquals(servidor.planOf(null).id, 'trial');
  assertEquals(servidor.planOf({ plan: 'inexistente' as servidor.PlanId }).id, 'trial');
});

Deno.test('planos: valor da assinatura com vagas extras', () => {
  const p = servidor.precosVigentes(false);
  assertEquals(servidor.valorDaAssinatura(p, 'profissional', 'mensal', 0), 247);
  assertEquals(servidor.valorDaAssinatura(p, 'profissional', 'mensal', 2), 247 + 2 * 19);
  assertEquals(servidor.valorDaAssinatura(p, 'business', 'anual', 1), 497 * 12 + 19 * 12);
  assertEquals(servidor.valorDaAssinatura(p, 'essencial', 'mensal', -3), 97);
});

Deno.test('planos: uso extra mais barato no Business', () => {
  const p = servidor.precosVigentes(false);
  assertEquals(servidor.precoExtraDoPlano(p, 'business'), servidor.PRECO_EXTRA_BUSINESS);
  assertEquals(servidor.precoExtraDoPlano(p, 'essencial'), servidor.PRECO_EXTRA);
});
