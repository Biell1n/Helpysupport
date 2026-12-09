-- Conversa do modo aprendiz que volta para o assistente (a IA passa a responder) deixa de ser
-- "aprendiz" e entra na cota do mês como qualquer atendimento, com as mensagens que já tinha.
-- Antes a marca ficava para sempre e a conversa seguia com a IA fora da cota.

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
  ini := public.helpy_mes(new.created_at)::timestamp at time zone 'America/Sao_Paulo';
  if old.teste is distinct from new.teste and not coalesce(new.aprendiz, false) then
    select count(*) into n from conversation_messages
     where conversation_id = new.id and role = 'user'
       and created_at >= ini
       and created_at < ini + interval '1 month';
    if new.teste then perform helpy_somar_uso(new.owner_id, new.created_at, -1, -n);
    else perform helpy_somar_uso(new.owner_id, new.created_at, 1, n); end if;
  elsif coalesce(old.aprendiz, false) and not coalesce(new.aprendiz, false) and not new.teste then
    select count(*) into n from conversation_messages
     where conversation_id = new.id and role = 'user'
       and created_at >= ini
       and created_at < ini + interval '1 month';
    perform helpy_somar_uso(new.owner_id, new.created_at, 1, n);
  end if;
  return null;
end;
$function$;

drop trigger if exists helpy_contar_conversa on public.conversations;
create trigger helpy_contar_conversa after insert or update of teste, aprendiz on public.conversations
  for each row execute function public.helpy_contar_conversa();
