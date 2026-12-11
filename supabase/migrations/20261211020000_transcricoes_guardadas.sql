-- Transcrição de PDF/imagem do criador guardada pelo hash do arquivo, por conta: o mesmo arquivo
-- mandado de novo reaproveita o texto (mesma qualidade) em vez de pagar a leitura outra vez.
-- Só o servidor lê e grava (sem acesso pelo navegador).
create table if not exists public.transcricoes (
  owner_id uuid not null references auth.users(id) on delete cascade,
  hash text not null check (char_length(hash) = 64),
  tipo text not null,
  texto text not null,
  criado_em timestamptz not null default now(),
  usado_em timestamptz not null default now(),
  primary key (owner_id, hash)
);
alter table public.transcricoes enable row level security;
revoke all on public.transcricoes from anon, authenticated;
