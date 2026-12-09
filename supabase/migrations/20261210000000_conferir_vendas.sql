-- Vendas pelo chat conferidas no Asaas de cada loja a cada 2 horas: o pedido pago vira pago
-- (com a taxa do Helpy) mesmo quando o aviso do Asaas não chega ou foi desligado pela loja.
select cron.schedule(
  'helpy-vendas-conferir',
  '23 */2 * * *',
  $$
  select public.helpy_chamar_rodada('vendas=1')
   where exists (
     select 1 from public.pedidos p
      where p.status = 'aguardando' and p.link_id is not null
        and p.criado_em > now() - interval '5 days'
        and p.criado_em < now() - interval '20 minutes'
   );
  $$
);
