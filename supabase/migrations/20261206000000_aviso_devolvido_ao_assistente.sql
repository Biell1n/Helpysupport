-- Quando a equipe devolve a conversa ao assistente, o cliente vê na conversa
-- (e o assistente fica sabendo, porque o aviso entra no histórico dele):
-- sem isso ele seguia dizendo que "a equipe vai responder por aqui".
create or replace function public.helpy_conversa_evento()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  logado text;
  tipo text;
  quem text;
  detalhe text;
begin
  if new.status is not distinct from old.status
     and not (new.status = 'human' and new.assumido_nome is distinct from old.assumido_nome) then
    return new;
  end if;

  if auth.uid() is not null then
    select coalesce(nullif(trim(full_name), ''), 'Alguém da equipe') into logado from public.profiles where id = auth.uid();
  end if;

  if old.status = 'closed' and new.status <> 'closed' then
    tipo := 'reaberto';
    quem := coalesce(logado, 'Cliente (voltou a escrever)');
  elsif new.status = 'waiting' and old.status = 'bot' then
    tipo := 'aberto';
    quem := coalesce(logado, 'Assistente');
    detalhe := nullif(coalesce(new.motivo, new.titulo), '');
  elsif new.status = 'human' then
    tipo := 'assumido';
    quem := coalesce(new.assumido_nome, logado);
  elsif new.status = 'bot' then
    tipo := 'devolvido';
    quem := coalesce(logado, old.assumido_nome);
  elsif new.status = 'closed' then
    tipo := 'encerrado';
    quem := case
      when new.encerrado_por = 'cliente' then 'Cliente'
      when new.encerrado_por = 'assistente' then 'Assistente'
      else coalesce(logado, old.assumido_nome, 'Equipe')
    end;
  else
    return new;
  end if;

  insert into public.conversa_eventos (conversation_id, owner_id, tipo, quem, detalhe)
  values (new.id, new.owner_id, tipo, left(quem, 120), left(detalhe, 300));

  if tipo = 'devolvido' and old.status in ('human', 'waiting') then
    insert into public.conversation_messages (conversation_id, role, author_name, content)
    values (new.id, 'system', 'evento:devolvido',
      coalesce(nullif(trim(old.assumido_nome), ''), 'A equipe') || ' saiu da conversa. O assistente volta a responder por aqui; se precisar de alguém da equipe de novo, é só pedir.');
  end if;
  return new;
end $function$;
