// ============================================================
// Regras da cobrança do Helpy que não dependem de banco nem do Asaas:
// conferência do aviso, datas de vencimento e comparação do token.
// Ficam aqui (e não em pagamentos/index.ts) para terem testes automáticos.
// ============================================================

import { pago } from './asaas.ts';

/** Eventos do Asaas de dinheiro que voltou ao pagador (estorno ou contestação no cartão). */
export const DEVOLVIDO = ['PAYMENT_REFUNDED', 'PAYMENT_PARTIALLY_REFUNDED', 'PAYMENT_CHARGEBACK_REQUESTED'];

/** Compara o token do aviso sem vazar, pelo tempo, quantas letras acertou. */
export function iguais(a: string, b: string) {
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Um mês depois; dia que não existe no mês seguinte vira o último dia dele (31/01 → 28/02). */
export function maisUmMes(data: string) {
  const d = new Date(`${data}T12:00:00Z`);
  const dia = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + 1);
  const ultimo = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(dia, ultimo));
  return d.toISOString().slice(0, 10);
}

/** Próximo vencimento: um ciclo (mês ou ano) depois do que acabou de ser pago. */
export function proximoVencimento(data: string, ciclo: string) {
  if (ciclo !== 'anual') return maisUmMes(data);
  const d = new Date(`${data}T12:00:00Z`);
  const dia = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  const ultimo = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(dia, ultimo));
  return d.toISOString().slice(0, 10);
}

/** Pagamento de uma cobrança antiga (aviso atrasado) não puxa o vencimento para trás. */
export function maisTarde(guardado: string | null | undefined, novo: string | null): string | null {
  if (!novo) return guardado ?? null;
  return guardado && guardado > novo ? guardado : novo;
}

type Evento = { event?: string; payment?: Record<string, unknown> };

/** O id da cobrança no aviso tem formato válido? */
export const idDoAviso = (evento: Evento) => {
  const id = String(evento.payment?.id ?? '');
  return /^[\w-]{3,64}$/.test(id) ? id : null;
};

/**
 * O aviso só diz "algo aconteceu com a cobrança X": vale o que o próprio Asaas diz dela (`real`).
 * Devolve o aviso com os dados verdadeiros, ou null quando não confere (outra cobrança,
 * "pago" que no Asaas não está pago, "apagada" que não foi apagada).
 */
export function avisoConfere(evento: Evento, real: Record<string, unknown> | null | undefined): Evento | null {
  const id = idDoAviso(evento);
  if (!id || !real || String(real.id ?? '') !== id) return null;
  if (evento.event === 'PAYMENT_DELETED' && !real.deleted) return null;
  // "pago" no aviso precisa estar pago no Asaas também (o pago() aceita pelo nome do evento)
  if (['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'].includes(String(evento.event)) && !pago(String(real.status), undefined)) return null;
  return { event: evento.event, payment: real };
}

/** Estorno inteiro ou contestação no cartão: o plano pago deixa de valer. Devolução parcial não. */
export const estornoTotal = (evento: string | undefined) => DEVOLVIDO.includes(String(evento)) && evento !== 'PAYMENT_PARTIALLY_REFUNDED';
