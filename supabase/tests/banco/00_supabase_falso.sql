-- O mínimo do Supabase para as migrações subirem num Postgres comum (testes no GitHub Actions).
-- Só imita o que as migrações usam: papéis, auth.uid(), storage, cron, net e vault. Nada disto vai para produção.
do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;
do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;
do $$ begin create role service_role nologin bypassrls; exception when duplicate_object then null; end $$;
do $$ begin create role supabase_admin nologin; exception when duplicate_object then null; end $$;
do $$ begin create role authenticator nologin; exception when duplicate_object then null; end $$;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
-- como no Supabase: as extensões ficam no esquema "extensions", que está no caminho de busca
do $$ begin execute format('alter database %I set search_path = "$user", public, extensions', current_database()); end $$;

create schema if not exists auth;
create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(), email text, encrypted_password text, phone text,
  raw_user_meta_data jsonb default '{}'::jsonb, raw_app_meta_data jsonb default '{}'::jsonb,
  invited_at timestamptz, email_confirmed_at timestamptz, created_at timestamptz default now(), updated_at timestamptz default now()
);
create table if not exists auth.mfa_factors (id uuid primary key default gen_random_uuid(), user_id uuid, status text, created_at timestamptz default now(), updated_at timestamptz default now());
create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create or replace function auth.role() returns text language sql stable as $$ select nullif(current_setting('request.jwt.claim.role', true), '') $$;
create or replace function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create or replace function auth.email() returns text language sql stable as $$ select auth.jwt() ->> 'email' $$;

create schema if not exists storage;
create table if not exists storage.buckets (id text primary key, name text, public boolean default false, file_size_limit bigint, allowed_mime_types text[], owner uuid, created_at timestamptz default now(), updated_at timestamptz default now());
create table if not exists storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid, metadata jsonb, created_at timestamptz default now(), updated_at timestamptz default now());
alter table storage.objects enable row level security;
create or replace function storage.foldername(name text) returns text[] language sql immutable as $$ select string_to_array(name, '/') $$;

create schema if not exists cron;
create table if not exists cron.job (jobid bigserial primary key, jobname text, schedule text, command text, active boolean default true);
create table if not exists cron.job_run_details (runid bigserial primary key, end_time timestamptz);
create or replace function cron.schedule(nome text, quando text, comando text) returns bigint language sql as $$
  insert into cron.job (jobname, schedule, command) values (nome, quando, comando) returning jobid $$;
create or replace function cron.unschedule(id bigint) returns boolean language sql as $$ delete from cron.job where jobid = id returning true $$;
create or replace function cron.unschedule(nome text) returns boolean language sql as $$ delete from cron.job where jobname = nome returning true $$;

create schema if not exists net;
create or replace function net.http_post(url text, body jsonb default '{}'::jsonb, params jsonb default '{}'::jsonb, headers jsonb default '{}'::jsonb, timeout_milliseconds int default 5000)
  returns bigint language sql as $$ select 1::bigint $$;
create table if not exists net._http_response (id bigint, status_code int, content text);

create schema if not exists vault;
create table if not exists vault.secrets (id uuid primary key default gen_random_uuid(), name text unique, secret text, description text);
create or replace view vault.decrypted_secrets as select id, name, secret as decrypted_secret, description from vault.secrets;
create or replace function vault.create_secret(segredo text, nome text default null, descricao text default null) returns uuid language sql as $$
  insert into vault.secrets (name, secret, description) values (nome, segredo, descricao) returning id $$;
create or replace function vault.update_secret(id uuid, segredo text default null, nome text default null, descricao text default null) returns void language sql as $$
  update vault.secrets set secret = coalesce(segredo, secret), name = coalesce(nome, name) where vault.secrets.id = update_secret.id $$;

-- tabelas do esquema antigo (Horizons) que as migrações citam
create schema if not exists legado;
create table if not exists legado.helpy_teste_fk (id uuid primary key default gen_random_uuid());
create table if not exists legado.helpy_teste_sem_fk (id uuid primary key default gen_random_uuid());

-- regras de arquivo antigas (Horizons) que a migração de segurança fecha
create policy "Public 1uja572_0" on storage.objects for select using (true);
create policy "Public Access Profile Photos" on storage.objects for select using (true);
create policy "Public Access Assistant Photos" on storage.objects for select using (true);
create policy "Public read access for knowledge documents" on storage.objects for select using (true);
create policy "Users can upload profile photos" on storage.objects for insert with check (true);
create policy "Users can upload assistant photos" on storage.objects for insert with check (true);
create policy "Authenticated users can upload knowledge documents" on storage.objects for insert with check (true);
create policy "Users can update profile photos" on storage.objects for update using (true);
create policy "Users can update their own knowledge documents" on storage.objects for update using (true);
create policy "Users can delete profile photos" on storage.objects for delete using (true);
create policy "Users can delete their own knowledge documents" on storage.objects for delete using (true);
