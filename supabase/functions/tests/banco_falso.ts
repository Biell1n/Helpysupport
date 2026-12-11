// Banco falso para testes: imita o jeito de encadear do supabase-js (from().select().eq()...)
// e responde o que cada teste mandar. Guarda tudo o que foi pedido, para o teste conferir.

type Resposta = { data?: unknown; error?: unknown; count?: number | null };
export type Pedido = { tabela: string; acao: string; dados?: unknown; filtros: Array<[string, unknown[]]> };

export function bancoFalso(opcoes: {
  rpc?: (nome: string, args: Record<string, unknown>) => Resposta;
  tabela?: (p: Pedido) => Resposta;
} = {}) {
  const pedidos: Pedido[] = [];
  const rpcs: Array<{ nome: string; args: Record<string, unknown> }> = [];
  const construtor = (tabela: string) => {
    const p: Pedido = { tabela, acao: 'select', filtros: [] };
    const responder = () => {
      pedidos.push(p);
      return Promise.resolve({ data: null, error: null, count: 0, ...(opcoes.tabela?.(p) ?? {}) });
    };
    const alvo: Record<string, unknown> = {};
    const proxy: unknown = new Proxy(alvo, {
      get(_t, nome: string) {
        if (nome === 'then') return (ok: (v: unknown) => unknown, erro?: (e: unknown) => unknown) => responder().then(ok, erro);
        return (...args: unknown[]) => {
          if (['insert', 'update', 'upsert', 'delete'].includes(nome)) {
            p.acao = nome;
            p.dados = args[0];
          } else if (nome !== 'select') p.filtros.push([nome, args]);
          return proxy;
        };
      },
    });
    return proxy;
  };
  const db = {
    from: (t: string) => construtor(t),
    rpc: (nome: string, args: Record<string, unknown>) => {
      rpcs.push({ nome, args });
      return Promise.resolve({ data: null, error: null, ...(opcoes.rpc?.(nome, args) ?? {}) });
    },
  };
  return { db, pedidos, rpcs };
}

/** As funções do servidor criam o cliente do banco ao carregar: precisam destas variáveis (falsas). */
export function ambienteDeTeste() {
  Deno.env.set('SUPABASE_URL', Deno.env.get('SUPABASE_URL') ?? 'http://127.0.0.1:1');
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? 'teste');
  Deno.env.set('ANTHROPIC_API_KEY', Deno.env.get('ANTHROPIC_API_KEY') ?? 'teste');
}
