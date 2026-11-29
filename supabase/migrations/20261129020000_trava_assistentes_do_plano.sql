-- Assistentes: vários "publicar" ao mesmo tempo não passam do plano (conta e grava com trava por empresa).
-- Quem já tinha mais (desceu de plano) continua com eles; os de fora do plano ficam pausados no atendimento.
-- Espelha plans.ts (assistentes) — mude os dois juntos.
create or replace function public.helpy_trava_assistentes() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_limite int;
begin
  perform pg_advisory_xact_lock(hashtext('assistentes:' || new.owner_id::text));
  select case coalesce(p.plan, 'trial') when 'interno' then 100 when 'business' then 10 when 'profissional' then 3 else 1 end
    into v_limite from public.profiles p where p.id = new.owner_id;
  if (select count(*) from public.assistants a where a.owner_id = new.owner_id) >= coalesce(v_limite, 1) then
    raise exception 'O seu plano permite % assistente(s). Mude de plano para criar mais.', coalesce(v_limite, 1) using errcode = 'P0001';
  end if;
  return new;
end $$;

create trigger trava_assistentes_do_plano before insert on public.assistants
  for each row execute function public.helpy_trava_assistentes();
