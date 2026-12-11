// Cotas: limite por conversa, teste grátis, uso extra e o recado quando a cota acaba.
import { assert, assertEquals } from 'jsr:@std/assert@1';
import { ambienteDeTeste, bancoFalso } from './banco_falso.ts';

ambienteDeTeste();
const { limitePorConversa, PLANS, trialExpirado } = await import('../_shared/plans.ts');
const { extraLigado, MOTIVO_RECADO, recadoPodeSeguir, usarExtra } = await import('../_shared/extra.ts');
// deno-lint-ignore no-explicit-any
type Db = any;

const perfil = (extra: Record<string, unknown> = {}) => ({
  id: 'dono-1', plan: 'profissional', extra_ativo: false, extra_limite: 0, creditos_extra: 0, trial_ends_at: null, ...extra,
});

Deno.test('cota: limite de mensagens por conversa segue o plano (ou o do dono)', () => {
  assertEquals(limitePorConversa(PLANS.essencial, null), PLANS.essencial.msgsPorAtendimento);
  assertEquals(limitePorConversa(PLANS.business, { msgs_por_conversa: null }), PLANS.business.msgsPorAtendimento);
});

Deno.test('cota: teste grátis vencido', () => {
  assert(trialExpirado({ plan: 'trial', trial_ends_at: '2000-01-01T00:00:00Z' }));
  assert(!trialExpirado({ plan: 'trial', trial_ends_at: '2999-01-01T00:00:00Z' }));
  assert(!trialExpirado({ plan: 'profissional', trial_ends_at: '2000-01-01T00:00:00Z' }), 'plano pago não depende do teste');
});

Deno.test('uso extra: só ligado, com limite e fora do teste grátis', () => {
  assert(!extraLigado(perfil()));
  assert(!extraLigado(perfil({ extra_ativo: true, extra_limite: 0 })));
  assert(!extraLigado(perfil({ plan: 'trial', extra_ativo: true, extra_limite: 50 })));
  assert(extraLigado(perfil({ extra_ativo: true, extra_limite: 50 })));
});

Deno.test('uso extra desligado: não cobra nem pergunta ao banco', async () => {
  const { db, rpcs } = bancoFalso();
  assertEquals(await usarExtra(db as Db, perfil(), 'atendimento'), false);
  assertEquals(rpcs.length, 0);
});

Deno.test('uso extra: cabe no limite, cobra o preço do plano e avisa o dono uma vez', async () => {
  const { db, rpcs, pedidos } = bancoFalso({ rpc: (n) => (n === 'helpy_usar_extra' ? { data: true } : {}) });
  const ok = await usarExtra(db as Db, perfil({ plan: 'business', extra_ativo: true, extra_limite: 100 }), 'mensagem');
  assert(ok);
  assertEquals(rpcs[0].nome, 'helpy_usar_extra');
  assertEquals(rpcs[0].args.p_valor, 0.05, 'mensagem extra do Business');
  assertEquals(rpcs[0].args.p_limite, 100);
  assert(pedidos.some((p) => p.tabela === 'alertas' && p.acao === 'insert' && String((p.dados as { chave: string }).chave).startsWith('extra:inicio:')));
});

Deno.test('uso extra: passou do limite, não cobra e avisa que chegou ao limite', async () => {
  const { db, pedidos } = bancoFalso({ rpc: () => ({ data: false }) });
  assertEquals(await usarExtra(db as Db, perfil({ extra_ativo: true, extra_limite: 10 }), 'atendimento'), false);
  assert(pedidos.some((p) => p.tabela === 'alertas' && p.acao === 'insert' && String((p.dados as { chave: string }).chave).startsWith('extra:limite:')));
});

Deno.test('uso extra: erro no banco não cobra', async () => {
  const { db } = bancoFalso({ rpc: () => ({ data: null, error: { message: 'falhou' } }) });
  assertEquals(await usarExtra(db as Db, perfil({ extra_ativo: true, extra_limite: 10 }), 'atendimento'), false);
});

const motivoGravado = (pedidos: Array<{ tabela: string; acao: string; dados?: unknown }>) =>
  pedidos.filter((p) => p.tabela === 'conversations' && p.acao === 'update').map((p) => p.dados as Record<string, unknown>).at(-1);

Deno.test('recado: dentro da cota, a conversa volta para o assistente', async () => {
  const { db, pedidos } = bancoFalso({ rpc: (n) => (n === 'helpy_uso_mes' ? { data: [{ atendimentos: 10, mensagens: 50 }] } : {}) });
  assert(await recadoPodeSeguir(db as Db, 'conv-1', perfil(), PLANS.profissional));
  assertEquals(motivoGravado(pedidos)?.status, undefined);
});

Deno.test('recado: cota acabou mas tem crédito avulso, gasta um crédito', async () => {
  const { db, rpcs } = bancoFalso({
    rpc: (n) => (n === 'helpy_uso_mes' ? { data: [{ atendimentos: 9999, mensagens: 0 }] } : n === 'helpy_gastar_credito' ? { data: true } : {}),
  });
  assert(await recadoPodeSeguir(db as Db, 'conv-1', perfil({ creditos_extra: 3 }), PLANS.profissional));
  assert(rpcs.some((r) => r.nome === 'helpy_gastar_credito'));
});

Deno.test('recado: sem cota, crédito nem uso extra, fica com a equipe com o motivo do recado', async () => {
  const { db, pedidos } = bancoFalso({ rpc: (n) => (n === 'helpy_uso_mes' ? { data: [{ atendimentos: 9999, mensagens: 0 }] } : {}) });
  assertEquals(await recadoPodeSeguir(db as Db, 'conv-1', perfil(), PLANS.profissional), false);
  assertEquals(motivoGravado(pedidos), { status: 'waiting', motivo: MOTIVO_RECADO });
});

Deno.test('recado: teste grátis vencido não volta para a IA', async () => {
  const { db, rpcs } = bancoFalso();
  assertEquals(await recadoPodeSeguir(db as Db, 'conv-1', perfil({ plan: 'trial', trial_ends_at: '2000-01-01T00:00:00Z' }), PLANS.trial), false);
  assertEquals(rpcs.length, 0, 'nem consulta a cota');
});
