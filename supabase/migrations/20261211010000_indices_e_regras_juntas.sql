-- 1) Índice nas 21 chaves estrangeiras que não tinham (apagar ou atualizar a linha "pai" não varre a tabela inteira).
create index if not exists agenda_config_registro_tabela on public.agenda_config (registro_tabela_id);
create index if not exists agendamentos_assistente on public.agendamentos (assistant_id);
create index if not exists agendamentos_pedido on public.agendamentos (pedido_id);
create index if not exists alertas_assistente on public.alertas (assistant_id);
create index if not exists assistant_gaps_dono on public.assistant_gaps (owner_id);
create index if not exists assistente_tabelas_tabela on public.assistente_tabelas (tabela_id);
create index if not exists builder_sessions_assistente on public.builder_sessions (assistant_id);
create index if not exists canais_assistente on public.canais (assistant_id);
create index if not exists canal_convites_assistente on public.canal_convites (assistant_id);
create index if not exists canal_convites_dono on public.canal_convites (owner_id);
create index if not exists conversa_eventos_dono on public.conversa_eventos (owner_id);
create index if not exists conversations_assumido_por on public.conversations (assumido_por);
create index if not exists convites_dono on public.convites (owner_id);
create index if not exists convites_usado_por on public.convites (usado_por);
create index if not exists pedidos_assistente on public.pedidos (assistant_id);
create index if not exists profiles_empresa on public.profiles (empresa_id);
create index if not exists saques_pedido_por on public.saques (pedido_por);
create index if not exists suporte_chamados_assistente on public.suporte_chamados (assistant_id);
create index if not exists suporte_chamados_autor on public.suporte_chamados (autor_id);
create index if not exists suporte_mensagens_autor on public.suporte_mensagens (autor_id);
create index if not exists tabela_colunas_ref_tabela on public.tabela_colunas (ref_tabela_id);

-- 2) usage_events_owner era igual a usage_events_dono_mes (owner_id, created_at): fica um só.
drop index if exists public.usage_events_owner;

-- 3) Regras repetidas: em assistants e agenda_config, ler tinha duas regras valendo juntas ("próprios" e
--    "equipe vê"). Viram uma regra de leitura e uma por ação de escrita. Quem vê e quem grava não muda:
--    ler = dono (auth.uid) ou equipe da conta (helpy_conta); gravar = só o dono. O papel anon não tem
--    permissão nessas tabelas, então trocar "public" por "authenticated" não muda nada. "duas etapas" fica.
drop policy if exists "assistentes próprios" on public.assistants;
drop policy if exists "equipe vê os assistentes" on public.assistants;
create policy "assistentes: ler" on public.assistants for select to authenticated
  using (owner_id = (select auth.uid()) or owner_id = (select public.helpy_conta()));
create policy "assistentes: criar" on public.assistants for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy "assistentes: mudar" on public.assistants for update to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy "assistentes: apagar" on public.assistants for delete to authenticated
  using (owner_id = (select auth.uid()));

drop policy if exists "agenda própria" on public.agenda_config;
drop policy if exists "equipe vê a agenda" on public.agenda_config;
create policy "agenda: ler" on public.agenda_config for select to authenticated
  using (owner_id = (select auth.uid()) or owner_id = (select public.helpy_conta()));
create policy "agenda: criar" on public.agenda_config for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy "agenda: mudar" on public.agenda_config for update to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy "agenda: apagar" on public.agenda_config for delete to authenticated
  using (owner_id = (select auth.uid()));
