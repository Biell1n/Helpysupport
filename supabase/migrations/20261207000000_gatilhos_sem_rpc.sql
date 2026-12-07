-- Funções de gatilho não são para chamar pela API (o banco já recusa); tira o acesso para o aviso de segurança sumir
revoke execute on function public.helpy_trava_assistentes() from public, anon, authenticated;
revoke execute on function public.helpy_trava_convite() from public, anon, authenticated;
revoke execute on function public.helpy_trava_equipe() from public, anon, authenticated;
