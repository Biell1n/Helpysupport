-- Modo aprendiz: a equipe atende e o assistente só observa. Essas conversas não usam a IA,
-- então não podem gastar a cota de atendimentos do plano (as mensagens já não contavam).
-- Sem isso, quem treinava o assistente por uns dias esgotava a cota antes de ele começar a atender.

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
  elsif old.teste is distinct from new.teste and not coalesce(new.aprendiz, false) then
    ini := public.helpy_mes(new.created_at)::timestamp at time zone 'America/Sao_Paulo';
    select count(*) into n from conversation_messages
     where conversation_id = new.id and role = 'user'
       and created_at >= ini
       and created_at < ini + interval '1 month';
    if new.teste then perform helpy_somar_uso(new.owner_id, new.created_at, -1, -n);
    else perform helpy_somar_uso(new.owner_id, new.created_at, 1, n); end if;
  end if;
  return null;
end;
$function$;

create or replace function public.helpy_uso_mes(p_owner uuid)
 returns table(atendimentos bigint, mensagens bigint)
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select
    greatest(
      coalesce((select u.atendimentos from uso_mensal u where u.owner_id = p_owner and u.mes = public.helpy_mes(now())), 0),
      (select count(*) from conversations where owner_id = p_owner and not teste and not coalesce(aprendiz, false) and created_at >= public.helpy_inicio_mes())
    ),
    greatest(
      coalesce((select u.mensagens from uso_mensal u where u.owner_id = p_owner and u.mes = public.helpy_mes(now())), 0),
      (select count(*) from conversation_messages m join conversations c on c.id = m.conversation_id
        where c.owner_id = p_owner and not c.teste and not c.aprendiz and m.role = 'user' and m.created_at >= public.helpy_inicio_mes()),
      (select ceil(coalesce(sum(cost_usd), 0) / 0.0015)::bigint from usage_events
        where owner_id = p_owner and kind = 'atendimento' and created_at >= public.helpy_inicio_mes())
    );
$function$;

create or replace function public.helpy_uso()
 returns jsonb
 language sql
 stable
 set search_path to 'public'
as $function$
  select jsonb_build_object(
    'atendimentos', greatest(
      coalesce((select u.atendimentos from uso_mensal u where u.owner_id = auth.uid() and u.mes = public.helpy_mes(now())), 0),
      (select count(*) from conversations where owner_id = auth.uid() and not teste and not coalesce(aprendiz, false) and created_at >= public.helpy_inicio_mes())),
    'mensagens', greatest(
      coalesce((select u.mensagens from uso_mensal u where u.owner_id = auth.uid() and u.mes = public.helpy_mes(now())), 0),
      (select count(*) from conversation_messages m join conversations c on c.id = m.conversation_id
        where c.owner_id = auth.uid() and not c.teste and not c.aprendiz and m.role = 'user' and m.created_at >= public.helpy_inicio_mes()),
      (select ceil(coalesce(sum(cost_usd), 0) / 0.0015)::bigint from usage_events
        where owner_id = auth.uid() and kind = 'atendimento' and created_at >= public.helpy_inicio_mes())),
    'tickets_abertos', (select count(*) from conversations
                         where owner_id = (select public.helpy_conta()) and not teste and status in ('waiting', 'human')),
    'assistentes', (select count(*) from assistants where owner_id = auth.uid()),
    'tabelas', (select count(*) from tabelas where owner_id = auth.uid()),
    'builder_msgs', (select greatest(count(*), ceil(coalesce(sum(cost_usd), 0) / 0.03)::bigint) from usage_events
                      where owner_id = auth.uid() and kind = 'builder'
                        and created_at >= public.helpy_inicio_mes()),
    'custo_usd', (select coalesce(sum(cost_usd), 0) from usage_events
                   where owner_id = auth.uid() and created_at >= public.helpy_inicio_mes())
  );
$function$;

-- conversas do modo aprendiz deste mês que já tinham entrado na conta: saem dela
update public.uso_mensal u
   set atendimentos = greatest(u.atendimentos - x.n, 0)
  from (select owner_id, count(*) n from public.conversations
         where aprendiz and not teste and created_at >= public.helpy_inicio_mes() group by owner_id) x
 where u.owner_id = x.owner_id and u.mes = public.helpy_mes(now());
