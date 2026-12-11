-- Contas de QA (testes de ponta a ponta) ficam marcadas: relatórios e números internos do
-- Helpy podem deixá-las de fora. Só o servidor marca (o painel não tem permissão nesta coluna).
alter table public.profiles add column if not exists conta_teste boolean not null default false;
