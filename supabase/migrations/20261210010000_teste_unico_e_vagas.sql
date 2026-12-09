-- 1) Vagas extras no mensal: guarda quando a conta aumentou as vagas (para só deixar diminuir
--    depois que a mensalidade com elas for paga).
alter table public.assinaturas add column if not exists vagas_subiram_em timestamptz;

-- 2) Teste grátis uma vez por e-mail: quem exclui a conta e cria de novo com o mesmo e-mail
--    (ou com um apelido dele: nome+algo@, pontos no Gmail) volta sem teste grátis.
create table if not exists public.helpy_testes_usados (
  email_hash text primary key,
  em timestamptz not null default now()
);
alter table public.helpy_testes_usados enable row level security;
revoke all on public.helpy_testes_usados from public, anon, authenticated;

create or replace function public.helpy_email_hash(p_email text)
 returns text
 language plpgsql
 immutable
 set search_path to ''
as $function$
declare
  e text := lower(trim(coalesce(p_email, '')));
  usuario text := split_part(e, '@', 1);
  dominio text := split_part(e, '@', 2);
begin
  if e = '' or dominio = '' then return null; end if;
  usuario := split_part(usuario, '+', 1);
  if dominio in ('gmail.com', 'googlemail.com') then
    usuario := replace(usuario, '.', '');
    dominio := 'gmail.com';
  end if;
  return encode(sha256(convert_to(usuario || '@' || dominio, 'UTF8')), 'hex');
end;
$function$;
revoke execute on function public.helpy_email_hash(text) from public, anon, authenticated;

-- ao excluir: guarda que este e-mail já teve conta de empresa
create or replace function public.helpy_guardar_teste_usado()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  h text := public.helpy_email_hash(old.email);
begin
  if h is not null and exists (select 1 from public.profiles p where p.id = old.id and coalesce(p.tipo, 'empresa') <> 'cliente') then
    insert into public.helpy_testes_usados (email_hash) values (h) on conflict do nothing;
  end if;
  return old;
end;
$function$;
revoke execute on function public.helpy_guardar_teste_usado() from public, anon, authenticated;

create or replace trigger helpy_guardar_teste_usado before delete on auth.users
  for each row execute function public.helpy_guardar_teste_usado();

-- ao criar: e-mail que já teve conta de empresa começa com o teste encerrado
create or replace function public.handle_new_user()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  tipo text := case when new.raw_user_meta_data->>'tipo' = 'cliente' then 'cliente' else 'empresa' end;
begin
  insert into public.profiles (id, full_name, company_name, termos_versao, termos_aceitos_em, tipo)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name'),
    case when tipo = 'empresa' then new.raw_user_meta_data->>'company_name' end,
    new.raw_user_meta_data->>'termos_versao',
    case when new.raw_user_meta_data ? 'termos_versao' then now() end,
    tipo
  )
  on conflict (id) do nothing;
  if exists (select 1 from public.helpy_testes_usados t where t.email_hash = public.helpy_email_hash(new.email)) then
    update public.profiles set trial_ends_at = now() where id = new.id;
  end if;
  return new;
end $function$;

-- o servidor confere antes de dar teste a quem vira empresa depois
create or replace function public.helpy_teste_ja_usado(p_email text)
 returns boolean
 language sql
 stable
 security definer
 set search_path to 'public'
as $function$
  select exists (select 1 from public.helpy_testes_usados t where t.email_hash = public.helpy_email_hash(p_email));
$function$;
revoke execute on function public.helpy_teste_ja_usado(text) from public, anon, authenticated;
grant execute on function public.helpy_teste_ja_usado(text) to service_role;
grant execute on function public.helpy_email_hash(text) to service_role;
