import { useCallback, useEffect, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { aCada } from '@/lib/aCada';

/** Uso do mês: atendimentos, chamados abertos, assistentes, tabelas, custo. */
export function useUso() {
  const [uso, setUso] = useState(null);

  const carregar = useCallback(async () => {
    const { data } = await supabase.rpc('helpy_uso');
    if (data) setUso(data);
  }, []);

  useEffect(() => {
    carregar();
    return aCada(carregar, 30000);
  }, [carregar]);

  return [uso, carregar];
}
