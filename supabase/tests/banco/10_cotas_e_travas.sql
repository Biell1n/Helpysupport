-- Regras de cota e travas do plano que moram no banco. Cada bloco falha (ASSERT) se a regra quebrar.
-- Roda num banco novo, depois de 00_supabase_falso.sql e de todas as migrações.
\set ON_ERROR_STOP on
set client_min_messages = notice;

-- contas de teste (pelo Google: o guardião do cadastro só confere cadastro por e-mail)
insert into auth.users (id, email, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000a1', 'trial@teste.local', '{"provider":"google"}'),
  ('00000000-0000-0000-0000-0000000000b1', 'pro@teste.local', '{"provider":"google"}'),
  ('00000000-0000-0000-0000-0000000000c1', 'essencial@teste.local', '{"provider":"google"}'),
  ('00000000-0000-0000-0000-0000000000e1', 'func1@teste.local', '{"provider":"google"}'),
  ('00000000-0000-0000-0000-0000000000e2', 'func2@teste.local', '{"provider":"google"}'),
  ('00000000-0000-0000-0000-0000000000e3', 'func3@teste.local', '{"provider":"google"}');
update public.profiles set plan = 'profissional', trial_ends_at = null where id = '00000000-0000-0000-0000-0000000000b1';
update public.profiles set plan = 'essencial', trial_ends_at = null where id = '00000000-0000-0000-0000-0000000000c1';

-- ---------------------------------------------------------------
-- Uso extra (helpy_usar_extra): soma até o limite do mês e para
-- ---------------------------------------------------------------
do $$
declare dono uuid := '00000000-0000-0000-0000-0000000000b1';
begin
  assert public.helpy_usar_extra(dono, 'atendimento', 0.15, 0.40), 'cabe no limite';
  assert public.helpy_usar_extra(dono, 'mensagem', 0.07, 0.40), 'cabe no limite (mensagem)';
  assert (select valor from public.uso_extra where owner_id = dono) = 0.22, 'soma o valor';
  assert (select atendimentos from public.uso_extra where owner_id = dono) = 1 and (select mensagens from public.uso_extra where owner_id = dono) = 1, 'conta um de cada';
  assert public.helpy_usar_extra(dono, 'atendimento', 0.15, 0.40), 'ainda cabe (0,37)';
  assert not public.helpy_usar_extra(dono, 'atendimento', 0.15, 0.40), 'passaria do limite: recusa';
  assert (select valor from public.uso_extra where owner_id = dono) = 0.37, 'o recusado não soma';
  assert not public.helpy_usar_extra(dono, 'outra coisa', 0.15, 10), 'tipo inválido';
  assert not public.helpy_usar_extra(dono, 'mensagem', 0, 10), 'valor zero';
  assert not public.helpy_usar_extra(dono, 'mensagem', -1, 10), 'valor negativo';
  raise notice 'ok: uso extra soma até o limite e para';
end $$;

do $$
declare dono uuid := '00000000-0000-0000-0000-0000000000c1';
begin
  insert into public.uso_extra (owner_id, mes, status) values (dono, date '2020-01-01', 'atrasado');
  assert not public.helpy_usar_extra(dono, 'atendimento', 0.15, 100), 'fatura de uso extra atrasada: não libera mais';
  delete from public.uso_extra where owner_id = dono;
  insert into public.assinaturas (owner_id, plano, status, valor) values (dono, 'essencial', 'cancelada', 97);
  assert not public.helpy_usar_extra(dono, 'atendimento', 0.15, 100), 'assinatura cancelada: não libera';
  delete from public.assinaturas where owner_id = dono;
  assert public.helpy_usar_extra(dono, 'atendimento', 0.15, 100), 'sem pendência: libera';
  raise notice 'ok: uso extra travado com fatura atrasada ou assinatura cancelada';
end $$;

-- ---------------------------------------------------------------
-- Contagem do mês (uso_mensal): conversas e mensagens do cliente
-- ---------------------------------------------------------------
do $$
declare
  dono uuid := '00000000-0000-0000-0000-0000000000b1';
  a uuid;
  c uuid;
  t uuid;
  ap uuid;
  uso record;
begin
  insert into public.assistants (owner_id, name) values (dono, 'Teste cotas') returning id into a;
  select atendimentos, mensagens into uso from public.helpy_uso_mes(dono);
  assert uso.atendimentos = 0 and uso.mensagens = 0, 'começa zerado';

  insert into public.conversations (owner_id, assistant_id, visitor_id) values (dono, a, 'v1') returning id into c;
  insert into public.conversation_messages (conversation_id, role, content) values (c, 'user', 'oi'), (c, 'assistant', 'olá'), (c, 'user', 'preço?');
  select atendimentos, mensagens into uso from public.helpy_uso_mes(dono);
  assert uso.atendimentos = 1, 'conversa nova conta um atendimento';
  assert uso.mensagens = 2, 'só a mensagem do cliente conta';

  -- teste do painel não conta; virar teste depois desconta
  insert into public.conversations (owner_id, assistant_id, visitor_id, teste) values (dono, a, 'v2', true) returning id into t;
  insert into public.conversation_messages (conversation_id, role, content) values (t, 'user', 'teste');
  select atendimentos, mensagens into uso from public.helpy_uso_mes(dono);
  assert uso.atendimentos = 1 and uso.mensagens = 2, 'teste do painel não conta';
  update public.conversations set teste = true where id = c;
  assert (select atendimentos from public.uso_mensal where owner_id = dono) = 0, 'virou teste: desconta o atendimento';
  assert (select mensagens from public.uso_mensal where owner_id = dono) = 0, 'virou teste: desconta as mensagens';
  update public.conversations set teste = false where id = c;
  assert (select atendimentos from public.uso_mensal where owner_id = dono) = 1 and (select mensagens from public.uso_mensal where owner_id = dono) = 2, 'voltou: conta de novo';

  -- modo aprendiz não conta; devolvido ao assistente passa a contar (com as mensagens que já tinha)
  insert into public.conversations (owner_id, assistant_id, visitor_id, aprendiz) values (dono, a, 'v3', true) returning id into ap;
  insert into public.conversation_messages (conversation_id, role, content) values (ap, 'user', 'a'), (ap, 'user', 'b');
  assert (select atendimentos from public.uso_mensal where owner_id = dono) = 1 and (select mensagens from public.uso_mensal where owner_id = dono) = 2, 'aprendiz não conta';
  update public.conversations set aprendiz = false where id = ap;
  assert (select atendimentos from public.uso_mensal where owner_id = dono) = 2, 'aprendiz devolvido conta o atendimento';
  assert (select mensagens from public.uso_mensal where owner_id = dono) = 4, 'e as mensagens que já tinha';

  -- o contador nunca fica negativo
  perform public.helpy_somar_uso(dono, now(), -50, -50);
  assert (select atendimentos from public.uso_mensal where owner_id = dono) = 0 and (select mensagens from public.uso_mensal where owner_id = dono) = 0, 'nunca negativo';
  raise notice 'ok: contagem do mês (conversas, mensagens, teste, aprendiz)';
end $$;

-- ---------------------------------------------------------------
-- Travas do plano: assistentes e vagas da equipe
-- ---------------------------------------------------------------
do $$
declare trial uuid := '00000000-0000-0000-0000-0000000000a1'; pro uuid := '00000000-0000-0000-0000-0000000000b1'; barrou boolean;
begin
  insert into public.assistants (owner_id, name) values (trial, 'Único');
  barrou := false;
  begin
    insert into public.assistants (owner_id, name) values (trial, 'Segundo');
  exception when sqlstate 'P0001' then barrou := true;
  end;
  assert barrou, 'teste grátis: só 1 assistente';
  -- profissional: 3 (já tem 1 do teste de cotas)
  insert into public.assistants (owner_id, name) values (pro, 'Dois'), (pro, 'Três');
  barrou := false;
  begin
    insert into public.assistants (owner_id, name) values (pro, 'Quatro');
  exception when sqlstate 'P0001' then barrou := true;
  end;
  assert barrou, 'profissional: até 3 assistentes';
  raise notice 'ok: assistentes por plano';
end $$;

do $$
declare
  ess uuid := '00000000-0000-0000-0000-0000000000c1';
  trial uuid := '00000000-0000-0000-0000-0000000000a1';
  barrou boolean;
begin
  assert public.helpy_limite_equipe(trial) = 2 and public.helpy_limite_equipe(ess) = 1
     and public.helpy_limite_equipe('00000000-0000-0000-0000-0000000000b1') = 5, 'vagas iguais aos planos (teste 2, essencial 1, profissional 5)';
  -- essencial: 1 vaga; um convite pendente já ocupa
  insert into public.convites (token, owner_id) values ('convite-1', ess);
  barrou := false;
  begin
    insert into public.convites (token, owner_id) values ('convite-2', ess);
  exception when sqlstate 'P0001' then barrou := true;
  end;
  assert barrou, 'essencial: o segundo convite não cabe';
  barrou := false;
  begin
    insert into public.equipe (owner_id, user_id) values (ess, '00000000-0000-0000-0000-0000000000e1');
    insert into public.equipe (owner_id, user_id) values (ess, '00000000-0000-0000-0000-0000000000e2');
  exception when sqlstate 'P0001' then barrou := true;
  end;
  assert barrou, 'essencial: a segunda pessoa não entra';
  -- vaga extra comprada: abre mais uma (no teste grátis não vale)
  update public.profiles set funcionarios_extra = 1 where id = ess;
  assert public.helpy_limite_equipe(ess) = 2, 'vaga extra soma no plano pago';
  update public.profiles set funcionarios_extra = 3 where id = trial;
  assert public.helpy_limite_equipe(trial) = 2, 'vaga extra não vale no teste grátis';
  raise notice 'ok: vagas da equipe por plano';
end $$;

-- ---------------------------------------------------------------
-- O navegador não muda o próprio plano nem a contagem
-- ---------------------------------------------------------------
do $$
declare dono uuid := '00000000-0000-0000-0000-0000000000a1';
begin
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', dono::text, true);
  update public.profiles set plan = 'business', trial_ends_at = now() + interval '10 years', creditos_extra = 999 where id = dono;
  perform set_config('request.jwt.claim.role', '', true);
  assert (select plan from public.profiles where id = dono) = 'trial', 'plano não muda pelo navegador';
  assert coalesce((select creditos_extra from public.profiles where id = dono), 0) = 0, 'créditos não mudam pelo navegador';
  raise notice 'ok: plano e créditos protegidos';
end $$;
