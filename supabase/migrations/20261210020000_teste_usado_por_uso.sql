-- O e-mail também fica marcado quando a conta usou a IA como empresa, mesmo que no fim
-- ela tenha virado "cliente" (ex.: entrou e saiu de uma equipe antes de excluir).
create or replace function public.helpy_guardar_teste_usado()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  h text := public.helpy_email_hash(old.email);
begin
  if h is not null and (
    exists (select 1 from public.profiles p where p.id = old.id and coalesce(p.tipo, 'empresa') <> 'cliente')
    or exists (select 1 from public.usage_events u where u.owner_id = old.id)
  ) then
    insert into public.helpy_testes_usados (email_hash) values (h) on conflict do nothing;
  end if;
  return old;
end;
$function$;
revoke execute on function public.helpy_guardar_teste_usado() from public, anon, authenticated;
