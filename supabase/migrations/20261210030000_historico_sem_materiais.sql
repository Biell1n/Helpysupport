-- As versões do documento (para desfazer) não guardam mais o texto dos materiais de apoio:
-- com documentos grandes, 30 cópias deixavam a sessão do criador pesada. Desfazer mantém os materiais atuais.
create or replace function public.helpy_builder_historico()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  ultima timestamptz;
begin
  if new.historico is distinct from old.historico then
    return new;
  end if;
  if new.config is not distinct from old.config and (new.meta - 'materiais') is not distinct from (old.meta - 'materiais') then
    return new;
  end if;
  ultima := nullif(old.historico -> 0 ->> 'em', '')::timestamptz;
  if ultima is not null and now() - ultima < interval '5 seconds' then
    return new;
  end if;
  new.historico := (
    select coalesce(jsonb_agg(v order by i), '[]'::jsonb)
      from jsonb_array_elements(
             jsonb_build_array(jsonb_build_object('em', now(), 'config', old.config, 'meta', coalesce(old.meta, '{}'::jsonb) - 'materiais'))
             || coalesce(old.historico, '[]'::jsonb)
           ) with ordinality as e(v, i)
     where i <= 30
  );
  return new;
end $function$;
