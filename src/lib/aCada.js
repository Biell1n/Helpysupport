/**
 * Repete `fn` a cada `ms` só enquanto a aba está à vista. Com a aba escondida não consulta o
 * servidor (ninguém está olhando: era consulta paga à toa o dia inteiro); ao voltar, atualiza
 * na hora. Devolve a função que desliga (para o retorno do useEffect).
 */
export function aCada(fn, ms) {
  const t = setInterval(() => {
    if (!document.hidden) fn();
  }, ms);
  const aoVoltar = () => {
    if (!document.hidden) fn();
  };
  document.addEventListener('visibilitychange', aoVoltar);
  return () => {
    clearInterval(t);
    document.removeEventListener('visibilitychange', aoVoltar);
  };
}
