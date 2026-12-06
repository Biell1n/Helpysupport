-- Token do Instagram vence em 60 dias: uma vez por dia o Helpy renova os que passaram de 20 dias
select cron.unschedule(jobid) from cron.job where jobname = 'helpy-instagram-tokens';

select cron.schedule('helpy-instagram-tokens', '41 5 * * *', $$
  select public.helpy_chamar_rodada('renovar=instagram')
   where exists (select 1 from public.canais c where c.tipo = 'instagram')
$$);
