// ============================================================
// Vigia de erros das funções do servidor.
//
// Resposta 500 (ou erro que escapou) vira aviso no sino de quem administra o Helpy
// (contas no plano interno), no máximo um por função por hora. Assim um problema não
// fica escondido nos registros. Opcional: com SENTRY_DSN nas variáveis das funções,
// o erro também vai para o Sentry; sem ela, nada é enviado para fora.
// ============================================================

import { corsHeaders } from './cors.ts';

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

const UMA_HORA = 60 * 60_000;
const ultimoAviso = new Map<string, number>();

/** Hora cheia em UTC, para a chave do aviso ("2026-12-11T14"). */
export const horaDoAviso = (agora = new Date()) => agora.toISOString().slice(0, 13);

/** Detalhe do erro sem dados do cliente: só o tipo e o começo da mensagem. */
export function resumoDoErro(e: unknown): string {
  if (e instanceof Error) return `${e.name}: ${e.message}`.replace(/\s+/g, ' ').slice(0, 300);
  return String(e ?? 'erro desconhecido').replace(/\s+/g, ' ').slice(0, 300);
}

/** Decide se esta instância já avisou desta função na última hora (e marca o aviso). */
export function deveAvisar(funcao: string, agora = Date.now(), mapa = ultimoAviso): boolean {
  const antes = mapa.get(funcao) ?? 0;
  if (agora - antes < UMA_HORA) return false;
  mapa.set(funcao, agora);
  return true;
}

/** Endereço e chave do Sentry a partir do DSN (https://chave@host/projeto); null se não houver. */
export function lerDsn(dsn: string | undefined | null): { url: string; chave: string } | null {
  if (!dsn) return null;
  try {
    const u = new URL(dsn);
    const projeto = u.pathname.replace(/^\/+|\/+$/g, '');
    if (!u.username || !projeto) return null;
    return { url: `${u.protocol}//${u.host}/api/${projeto}/store/`, chave: u.username };
  } catch {
    return null;
  }
}

async function mandarAoSentry(funcao: string, caminho: string, detalhe: string) {
  const alvo = lerDsn(Deno.env.get('SENTRY_DSN'));
  if (!alvo) return;
  await fetch(alvo.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Sentry-Auth': `Sentry sentry_version=7, sentry_key=${alvo.chave}, sentry_client=helpy-vigia/1.0`,
    },
    body: JSON.stringify({
      level: 'error', platform: 'javascript', logger: 'helpy-vigia',
      message: `${funcao}: ${detalhe}`, tags: { funcao, caminho },
    }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

async function avisarNoSino(funcao: string, caminho: string, detalhe: string) {
  const { admin } = await import('./db.ts');
  const chave = `servico:erro:${funcao}:${horaDoAviso()}`;
  const { data: donos } = await admin.from('profiles').select('id').eq('plan', 'interno');
  for (const d of donos ?? []) {
    const { count } = await admin.from('alertas').select('id', { count: 'exact', head: true }).eq('owner_id', d.id).eq('chave', chave);
    if (count) continue;
    await admin.from('alertas').insert({
      owner_id: d.id, origem: 'sistema', chave,
      assunto: `Erro no servidor: ${funcao}`,
      detalhe: `A função "${funcao}" falhou (${caminho}). ${detalhe} Veja os registros em Supabase → Edge Functions → ${funcao} → Logs. Avisos desta função ficam pausados por uma hora.`,
    });
  }
}

/** Registra o erro (sino e, se configurado, Sentry) sem atrasar a resposta. */
export function avisarErro(funcao: string, req: Request, e: unknown) {
  if (!deveAvisar(funcao)) return;
  const caminho = (() => {
    try {
      return new URL(req.url).pathname;
    } catch {
      return funcao;
    }
  })();
  const detalhe = resumoDoErro(e);
  const tudo = Promise.allSettled([avisarNoSino(funcao, caminho, detalhe), mandarAoSentry(funcao, caminho, detalhe)])
    .then((r) => r.forEach((x) => x.status === 'rejected' && console.error('[vigia]', (x.reason as Error)?.message)));
  if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(tudo);
}

/** Embrulha o atendimento de uma função: 500 ou erro que escapou viram aviso. */
export function vigiar(funcao: string, tratar: (req: Request) => Response | Promise<Response>) {
  return async (req: Request): Promise<Response> => {
    try {
      const res = await tratar(req);
      if (res.status >= 500) avisarErro(funcao, req, `respondeu ${res.status}.`);
      return res;
    } catch (e) {
      console.error(`[${funcao}]`, e);
      avisarErro(funcao, req, e);
      return new Response(JSON.stringify({ error: 'Algo deu errado do nosso lado. Tente de novo em instantes.' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
  };
}
