-- Vagas da equipe: a conta e a gravação acontecem juntas, com trava por empresa.
-- Antes, vários convites (ou aceites) disparados ao mesmo tempo passavam todos da checagem.
-- Espelha plans.ts (funcionarios) — mude os dois juntos.
create or replace function public.helpy_limite_equipe(p_owner uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select (case coalesce(p.plan, 'trial')
            when 'interno' then 100 when 'business' then 20 when 'profissional' then 5
            when 'essencial' then 1 else 2 end)
         + case when coalesce(p.plan, 'trial') = 'trial' then 0 else greatest(coalesce(p.funcionarios_extra, 0), 0) end
    from public.profiles p where p.id = p_owner;
$$;
revoke all on function public.helpy_limite_equipe(uuid) from public, anon, authenticated;

create or replace function public.helpy_trava_convite() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_limite int; v_usadas int;
begin
  perform pg_advisory_xact_lock(hashtext('equipe:' || new.owner_id::text));
  v_limite := coalesce(public.helpy_limite_equipe(new.owner_id), 2);
  select (select count(*) from public.equipe e where e.owner_id = new.owner_id)
       + (select count(*) from public.convites c where c.owner_id = new.owner_id and c.usado_em is null and c.expira_em > now())
    into v_usadas;
  if v_usadas >= v_limite then
    raise exception 'equipe_cheia' using errcode = 'P0001';
  end if;
  return new;
end $$;

create or replace function public.helpy_trava_equipe() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_limite int;
begin
  perform pg_advisory_xact_lock(hashtext('equipe:' || new.owner_id::text));
  v_limite := coalesce(public.helpy_limite_equipe(new.owner_id), 2);
  if (select count(*) from public.equipe e where e.owner_id = new.owner_id) >= v_limite then
    raise exception 'equipe_cheia' using errcode = 'P0001';
  end if;
  return new;
end $$;

create trigger trava_vagas_convite before insert on public.convites
  for each row execute function public.helpy_trava_convite();
create trigger trava_vagas_equipe before insert on public.equipe
  for each row execute function public.helpy_trava_equipe();
