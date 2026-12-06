// ============================================================
// Calculadora do atendimento: modelo de IA barato erra conta de cabeça
// (parcelas, totais, descontos, meses até uma data). Aqui a conta é exata.
// Só aritmética: números, + - * / ^, parênteses e porcentagem ("10%").
// ============================================================

/** Avalia uma conta simples sem eval. Lança erro se a expressão não for só aritmética. */
export function calcular(expressao: string): number {
  const s = String(expressao ?? '')
    .replace(/r\$\s*/gi, '')
    .replace(/(\d)\.(?=\d{3}(\D|$))/g, '$1') // 2.900 → 2900 (milhar brasileiro)
    .replace(/(\d),(\d)/g, '$1.$2') // 2,5 → 2.5
    .replace(/[x×]/gi, '*')
    .replace(/÷/g, '/')
    .replace(/\s+/g, '');
  if (!s || s.length > 300 || /[^0-9.+\-*/^()%]/.test(s)) throw new Error('Use só números e + - * / ^ ( ) %.');
  let i = 0;
  const num = (): number => {
    if (s[i] === '(') {
      i++;
      const v = soma();
      if (s[i++] !== ')') throw new Error('parêntese sem fechar');
      return pct(v);
    }
    if (s[i] === '-') { i++; return -num(); }
    if (s[i] === '+') { i++; return num(); }
    const m = /^\d+(\.\d+)?/.exec(s.slice(i));
    if (!m) throw new Error('conta incompleta');
    i += m[0].length;
    return pct(Number(m[0]));
  };
  const pct = (v: number) => (s[i] === '%' ? (i++, v / 100) : v);
  const pot = (): number => {
    const b = num();
    if (s[i] === '^') { i++; return b ** pot(); }
    return b;
  };
  const mult = (): number => {
    let v = pot();
    while (s[i] === '*' || s[i] === '/') {
      const op = s[i++];
      const d = pot();
      if (op === '/' && d === 0) throw new Error('divisão por zero');
      v = op === '*' ? v * d : v / d;
    }
    return v;
  };
  const soma = (): number => {
    let v = mult();
    while (s[i] === '+' || s[i] === '-') {
      const op = s[i++];
      const d = mult();
      v = op === '+' ? v + d : v - d;
    }
    return v;
  };
  const v = soma();
  if (i !== s.length || !Number.isFinite(v)) throw new Error('conta inválida');
  return Math.round(v * 1e6) / 1e6;
}

/** Meses inteiros de hoje (no fuso) até uma data, menos alguns dias (ex.: última parcela 45 dias antes). */
export function mesesAte(hojeIso: string, dataIso: string, diasAntes = 0): number {
  const hoje = new Date(`${hojeIso}T12:00:00Z`);
  const fim = new Date(`${dataIso}T12:00:00Z`);
  if (Number.isNaN(hoje.getTime()) || Number.isNaN(fim.getTime())) throw new Error('data inválida (use AAAA-MM-DD)');
  fim.setUTCDate(fim.getUTCDate() - Math.max(0, Math.round(diasAntes)));
  let meses = (fim.getUTCFullYear() - hoje.getUTCFullYear()) * 12 + (fim.getUTCMonth() - hoje.getUTCMonth());
  if (fim.getUTCDate() < hoje.getUTCDate()) meses--;
  return Math.max(0, meses);
}
