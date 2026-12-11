-- SEM USO: tentativa de publicar as funções lendo o código do banco. O deploy do Supabase só importa
-- de domínios da lista padrão do Deno (deno.land, jsr.io, esm.sh, jsdelivr, raw/gist do GitHub), então
-- não funciona. Ficou só para o histórico das migrações bater com o banco; o caminho para repositório
-- privado é a Action "Publicar funções" (.github/workflows/publicar-funcoes.yml).
-- Código-fonte das funções do servidor guardado no próprio banco, para publicar sem depender
-- de o repositório no GitHub ser público.
--  - codigo_arquivos: cada arquivo pelo sha-256 do conteúdo (arquivo igual entre versões não repete)
--  - codigo_versoes: para cada commit do main, o caminho de cada arquivo → hash
--  - codigo_entregas: bilhete de 10 minutos que libera a leitura de uma versão durante um deploy
-- Quem grava é a GitHub Action do repositório (identificada pelo token OIDC do GitHub) e quem lê é
-- o deploy (com um bilhete). Ninguém do navegador acessa.
create table if not exists public.codigo_arquivos (
  hash text primary key check (hash ~ '^[0-9a-f]{64}$'),
  conteudo text not null,
  criado_em timestamptz not null default now()
);
create table if not exists public.codigo_versoes (
  sha text primary key check (sha ~ '^[0-9a-f]{40}$'),
  arquivos jsonb not null,
  funcoes text[] not null default '{}',
  criado_em timestamptz not null default now()
);
create table if not exists public.codigo_entregas (
  id uuid primary key default gen_random_uuid(),
  sha text not null references public.codigo_versoes(sha) on delete cascade,
  expira_em timestamptz not null default now() + interval '10 minutes',
  criado_em timestamptz not null default now()
);
create index if not exists codigo_entregas_sha on public.codigo_entregas (sha);
alter table public.codigo_arquivos enable row level security;
alter table public.codigo_versoes enable row level security;
alter table public.codigo_entregas enable row level security;
revoke all on public.codigo_arquivos, public.codigo_versoes, public.codigo_entregas from anon, authenticated;
