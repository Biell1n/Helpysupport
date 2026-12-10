-- 1) Teste grátis: o e-mail fica marcado quando a conta era empresa ou usou a IA como empresa.
--    Funcionário que nunca teve empresa não perde o teste dele.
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
    exists (select 1 from public.profiles p where p.id = old.id and coalesce(p.tipo, 'empresa') = 'empresa')
    or exists (select 1 from public.usage_events u where u.owner_id = old.id)
  ) then
    insert into public.helpy_testes_usados (email_hash) values (h) on conflict do nothing;
  end if;
  return old;
end;
$function$;
revoke execute on function public.helpy_guardar_teste_usado() from public, anon, authenticated;

-- 2) Conversa do aprendiz devolvida ao assistente: o atendimento entra na cota do mês em que a IA
--    passa a responder (o de agora), com as mensagens do cliente deste mês.
create or replace function public.helpy_contar_conversa()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  n integer;
  ini timestamptz;
begin
  if tg_op = 'INSERT' then
    if not new.teste and not coalesce(new.aprendiz, false) then perform helpy_somar_uso(new.owner_id, new.created_at, 1, 0); end if;
    return null;
  end if;
  if old.teste is distinct from new.teste and not coalesce(new.aprendiz, false) then
    ini := public.helpy_mes(new.created_at)::timestamp at time zone 'America/Sao_Paulo';
    select count(*) into n from conversation_messages
     where conversation_id = new.id and role = 'user'
       and created_at >= ini
       and created_at < ini + interval '1 month';
    if new.teste then perform helpy_somar_uso(new.owner_id, new.created_at, -1, -n);
    else perform helpy_somar_uso(new.owner_id, new.created_at, 1, n); end if;
  elsif coalesce(old.aprendiz, false) and not coalesce(new.aprendiz, false) and not new.teste then
    ini := public.helpy_mes(now())::timestamp at time zone 'America/Sao_Paulo';
    select count(*) into n from conversation_messages
     where conversation_id = new.id and role = 'user'
       and created_at >= ini;
    perform helpy_somar_uso(new.owner_id, now(), 1, n);
  end if;
  return null;
end;
$function$;
