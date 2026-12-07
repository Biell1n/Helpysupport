-- Regras de acesso: "(select auth.uid())" é calculado uma vez por consulta, e não a cada linha.
-- Mesmo resultado de antes (quem vê o quê não muda), mais rápido em tabelas grandes (linhas de produtos, uso).
alter policy "perfil próprio" on public.profiles using (id = (select auth.uid())) with check (id = (select auth.uid()));
alter policy "assistentes próprios" on public.assistants using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
alter policy "sessões próprias" on public.builder_sessions using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
alter policy "tabelas próprias" on public.tabelas using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
alter policy "colunas das tabelas próprias" on public.tabela_colunas
  using (exists (select 1 from public.tabelas t where t.id = tabela_colunas.tabela_id and t.owner_id = (select auth.uid())))
  with check (exists (select 1 from public.tabelas t where t.id = tabela_colunas.tabela_id and t.owner_id = (select auth.uid())));
alter policy "linhas das tabelas próprias" on public.tabela_linhas
  using (exists (select 1 from public.tabelas t where t.id = tabela_linhas.tabela_id and t.owner_id = (select auth.uid())))
  with check (exists (select 1 from public.tabelas t where t.id = tabela_linhas.tabela_id and t.owner_id = (select auth.uid())));
alter policy "vínculos próprios" on public.assistente_tabelas
  using (exists (select 1 from public.assistants a where a.id = assistente_tabelas.assistant_id and a.owner_id = (select auth.uid())))
  with check (
    exists (select 1 from public.assistants a where a.id = assistente_tabelas.assistant_id and a.owner_id = (select auth.uid()))
    and exists (select 1 from public.tabelas t where t.id = assistente_tabelas.tabela_id and t.owner_id = (select auth.uid()))
  );
alter policy "agenda própria" on public.agenda_config using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
alter policy "uso próprio" on public.usage_events using (owner_id = (select auth.uid()));
alter policy "relatório próprio" on public.relatorio_assuntos using (owner_id = (select auth.uid()));
alter policy "equipe da empresa" on public.equipe using (owner_id = (select auth.uid()) or user_id = (select auth.uid()));
alter policy "convites da empresa" on public.convites using (owner_id = (select auth.uid()));
alter policy "lacunas próprias" on public.assistant_gaps
  using (owner_id = (select auth.uid()))
  with check (
    owner_id = (select auth.uid())
    and exists (select 1 from public.assistants a where a.id = assistant_gaps.assistant_id and a.owner_id = (select auth.uid()))
  );

-- apagar um assistente ou uma conversa não precisa varrer estas tabelas inteiras
create index if not exists usage_events_assistente on public.usage_events (assistant_id) where assistant_id is not null;
create index if not exists assistant_gaps_conversa on public.assistant_gaps (conversa_id) where conversa_id is not null;
create index if not exists aprendizados_conversa on public.aprendizados (conversation_id) where conversation_id is not null;
