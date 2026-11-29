-- o site só lê estas tabelas; quem grava é o servidor
revoke insert, update, delete on public.relatorio_assuntos from authenticated, anon;
revoke insert, update, delete on public.usage_events from authenticated, anon;
