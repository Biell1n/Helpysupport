// Aviso do Asaas (webhook): token, pagamento confirmado, estorno, aviso repetido e datas de vencimento.
import { assert, assertEquals } from 'jsr:@std/assert@1';
import { avisoConfere, estornoTotal, idDoAviso, iguais, maisTarde, maisUmMes, proximoVencimento } from '../_shared/cobranca-regras.ts';
import { pago, tokenAceito } from '../_shared/asaas.ts';

Deno.test('token do aviso: só o token exato passa', () => {
  const certo = 'a'.repeat(10) + 'Xy9#k2LmQ81zT4vB7nR0wE5u';
  assert(iguais(certo, certo));
  assert(!iguais(certo.slice(0, -1) + 'Z', certo));
  assert(!iguais('', certo));
  assert(!iguais(certo, ''), 'token vazio no servidor nunca aceita');
  assert(!iguais(certo + 'a', certo));
});

Deno.test('token do aviso: token fraco não é aceito para a loja', () => {
  assert(!tokenAceito('curto'));
  assert(!tokenAceito('a'.repeat(40)), 'repetido demais');
  assert(tokenAceito('Xy9k2LmQ81zT4vB7nR0wE5uPq3sD6fG8hJ1'));
});

Deno.test('pagamento confirmado: vale pelo evento ou pela situação', () => {
  assert(pago(undefined, 'PAYMENT_CONFIRMED'));
  assert(pago(undefined, 'PAYMENT_RECEIVED'));
  assert(pago('RECEIVED_IN_CASH'));
  assert(!pago('PENDING', 'PAYMENT_CREATED'));
  assert(!pago('OVERDUE', 'PAYMENT_OVERDUE'));
});

Deno.test('aviso: cobrança inventada ou trocada não confere', () => {
  const evento = { event: 'PAYMENT_RECEIVED', payment: { id: 'pay_123', status: 'RECEIVED', value: 1 } };
  assertEquals(avisoConfere(evento, null), null, 'cobrança que não existe no Asaas');
  assertEquals(avisoConfere(evento, { id: 'pay_999', status: 'RECEIVED' }), null, 'outra cobrança');
  assertEquals(avisoConfere({ event: 'PAYMENT_RECEIVED', payment: { id: '../x' } }, { id: '../x' }), null, 'id inválido');
});

Deno.test('aviso: "pago" que no Asaas não está pago é recusado', () => {
  const evento = { event: 'PAYMENT_CONFIRMED', payment: { id: 'pay_123', status: 'CONFIRMED' } };
  assertEquals(avisoConfere(evento, { id: 'pay_123', status: 'PENDING' }), null);
});

Deno.test('aviso: vale o que o Asaas diz, não o que veio no aviso', () => {
  const evento = { event: 'PAYMENT_RECEIVED', payment: { id: 'pay_123', status: 'RECEIVED', value: 99999, subscription: 'sub_falsa' } };
  const real = { id: 'pay_123', status: 'RECEIVED', value: 247, subscription: 'sub_ok' };
  assertEquals(avisoConfere(evento, real), { event: 'PAYMENT_RECEIVED', payment: real });
});

Deno.test('aviso: "apagada" só vale se o Asaas disser que foi apagada', () => {
  assertEquals(avisoConfere({ event: 'PAYMENT_DELETED', payment: { id: 'pay_1' } }, { id: 'pay_1', deleted: false }), null);
  assert(avisoConfere({ event: 'PAYMENT_DELETED', payment: { id: 'pay_1' } }, { id: 'pay_1', deleted: true }));
});

Deno.test('aviso: id da cobrança com formato estranho é ignorado', () => {
  assertEquals(idDoAviso({ payment: { id: 'pay_abc-123' } }), 'pay_abc-123');
  assertEquals(idDoAviso({ payment: { id: 'a/b' } }), null);
  assertEquals(idDoAviso({}), null);
});

Deno.test('estorno: inteiro e contestação derrubam o plano; parcial não', () => {
  assert(estornoTotal('PAYMENT_REFUNDED'));
  assert(estornoTotal('PAYMENT_CHARGEBACK_REQUESTED'));
  assert(!estornoTotal('PAYMENT_PARTIALLY_REFUNDED'));
  assert(!estornoTotal('PAYMENT_RECEIVED'));
});

Deno.test('vencimento: um mês e um ano depois', () => {
  assertEquals(proximoVencimento('2026-12-11', 'mensal'), '2027-01-11');
  assertEquals(proximoVencimento('2026-12-11', 'anual'), '2027-12-11');
});

Deno.test('vencimento: fim de mês não pula o mês seguinte', () => {
  assertEquals(maisUmMes('2027-01-31'), '2027-02-28');
  assertEquals(maisUmMes('2028-01-31'), '2028-02-29');
  assertEquals(maisUmMes('2026-03-31'), '2026-04-30');
  assertEquals(proximoVencimento('2028-02-29', 'anual'), '2029-02-28');
});

Deno.test('aviso repetido ou atrasado: o vencimento nunca volta para trás', () => {
  const guardado = '2027-02-11';
  // o mesmo pagamento avisado de novo dá o mesmo vencimento
  assertEquals(maisTarde(guardado, proximoVencimento('2027-01-11', 'mensal')), guardado);
  // aviso de uma cobrança antiga (paga atrasada) não encurta o plano...
  assertEquals(maisTarde(guardado, proximoVencimento('2026-12-11', 'mensal')), guardado);
  // ...e uma nova empurra para frente
  assertEquals(maisTarde(guardado, proximoVencimento('2027-02-11', 'mensal')), '2027-03-11');
  assertEquals(maisTarde(null, '2027-03-11'), '2027-03-11');
  assertEquals(maisTarde(guardado, null), guardado);
});
