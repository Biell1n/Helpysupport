// Vigia de erros: no máximo um aviso por função por hora, DSN do Sentry opcional e resposta segura.
import { assert, assertEquals } from 'jsr:@std/assert@1';
import { deveAvisar, horaDoAviso, lerDsn, resumoDoErro, vigiar } from '../_shared/vigia.ts';

Deno.test('vigia: um aviso por função por hora', () => {
  const mapa = new Map<string, number>();
  const t0 = Date.UTC(2026, 11, 11, 14, 0);
  assert(deveAvisar('pagamentos', t0, mapa));
  assert(!deveAvisar('pagamentos', t0 + 30 * 60_000, mapa));
  assert(deveAvisar('public-chat', t0 + 30 * 60_000, mapa), 'outra função avisa');
  assert(deveAvisar('pagamentos', t0 + 61 * 60_000, mapa));
});

Deno.test('vigia: chave do aviso pela hora cheia', () => {
  assertEquals(horaDoAviso(new Date('2026-12-11T14:59:59Z')), '2026-12-11T14');
});

Deno.test('vigia: Sentry só com DSN válido', () => {
  assertEquals(lerDsn(''), null);
  assertEquals(lerDsn(undefined), null);
  assertEquals(lerDsn('não é url'), null);
  assertEquals(lerDsn('https://abc123@o1.ingest.sentry.io/456'), { url: 'https://o1.ingest.sentry.io/api/456/store/', chave: 'abc123' });
});

Deno.test('vigia: resumo do erro curto e numa linha', () => {
  assertEquals(resumoDoErro(new TypeError('falhou\n  em x')), 'TypeError: falhou em x');
  assert(resumoDoErro('a'.repeat(1000)).length <= 300);
});

Deno.test('vigia: erro que escapa vira 500 com mensagem genérica (sem detalhe interno)', async () => {
  const funcao = vigiar(`teste-${crypto.randomUUID()}`, () => {
    throw new Error('segredo interno');
  });
  const res = await funcao(new Request('http://x/funcao'));
  assertEquals(res.status, 500);
  const corpo = await res.json();
  assert(!JSON.stringify(corpo).includes('segredo'));
});

Deno.test('vigia: resposta normal passa sem mexer', async () => {
  const funcao = vigiar('teste-ok', () => new Response('oi', { status: 201 }));
  const res = await funcao(new Request('http://x/'));
  assertEquals(res.status, 201);
  assertEquals(await res.text(), 'oi');
});
