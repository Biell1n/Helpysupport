import { createClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL;
const anon = import.meta.env.VITE_SUPABASE_ANON_KEY;

export const configurado = Boolean(url && anon);

// Sem as variáveis o app abre uma tela explicando o que falta, em vez de quebrar.
export const supabase = configurado
  ? createClient(url, anon, { auth: { persistSession: true, autoRefreshToken: true } })
  : null;

/**
 * Chama uma edge function e devolve o erro que ela escreveu, não o
 * genérico do cliente ("non-2xx status code").
 */
export async function chamar(funcao, body, { signal } = {}) {
  const { data, error } = await supabase.functions.invoke(funcao, { body, signal });
  if (signal?.aborted) {
    const e = new Error('Cancelado');
    e.cancelado = true;
    throw e;
  }
  if (error) {
    let msg = error.message || 'Falha na conexão';
    try {
      const txt = await error.context?.text?.();
      if (txt) msg = JSON.parse(txt)?.error || txt;
    } catch {
      /* mantém a mensagem genérica */
    }
    // erros de rede chegam em inglês da biblioteca: a pessoa vê em português
    if (/failed to send a request|failed to fetch|networkerror|load failed|non-2xx|relay error/i.test(msg)) {
      msg = error.context?.status >= 500
        ? 'O atendimento não respondeu agora. Tente de novo em instantes.'
        : 'Sem conexão agora. Confira a internet e tente de novo.';
    }
    const e = new Error(msg);
    e.status = error.context?.status;
    throw e;
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

/**
 * Como `chamar`, mas recebe as etapas enquanto a função trabalha ("Vendo os horários…")
 * e devolve a mesma resposta no fim. Erro de rede vem sem `status` (quem chama confere se chegou).
 */
export async function chamarAoVivo(funcao, body, aoEtapa) {
  const semRede = () => new Error('Sem conexão agora. Confira a internet e tente de novo.');
  const { data: { session } = {} } = await supabase.auth.getSession();
  let res;
  try {
    res = await fetch(`${url}/functions/v1/${funcao}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: anon, Authorization: `Bearer ${session?.access_token ?? anon}` },
      body: JSON.stringify({ ...body, ao_vivo: true }),
    });
  } catch {
    throw semRede();
  }
  if (!res.ok || !res.body) {
    let msg = 'O atendimento não respondeu agora. Tente de novo em instantes.';
    try {
      const j = await res.json();
      if (j?.error) msg = j.error;
    } catch {
      /* mantém a mensagem genérica */
    }
    const e = new Error(msg);
    e.status = res.status;
    throw e;
  }
  const leitor = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let fim = null;
  try {
    for (;;) {
      const { done, value } = await leitor.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const linha = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!linha) continue;
        let o;
        try {
          o = JSON.parse(linha);
        } catch {
          continue;
        }
        if (o.etapa) aoEtapa?.(o.etapa);
        if (o.final) fim = o;
      }
    }
  } catch {
    throw semRede();
  }
  if (!fim) throw semRede();
  if (fim.status >= 400 || fim.final?.error) {
    const e = new Error(fim.final?.error || 'O atendimento não respondeu agora. Tente de novo em instantes.');
    e.status = fim.status >= 400 ? fim.status : 500;
    throw e;
  }
  return fim.final;
}
