-- Combinado do pedido inteiro (dia ou horário de entrega, troco, ponto de referência): antes ia parar no nome do item
alter table public.pedidos add column if not exists observacao text check (char_length(observacao) <= 300);
