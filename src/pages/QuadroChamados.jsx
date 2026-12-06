import { useCallback, useEffect, useState } from 'react';
import { Ban, List } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/components/Toasts';
import { numero, quando } from '@/lib/format';
import { canalDe, SeloCanal } from '@/components/IconesCanais';
import { avisarNoCanal } from '@/lib/canais';
import { bloqueioDa, rotuloDoBloqueio } from '@/lib/bloqueio';
import { etapasDasConversas, SeloEtapa } from '@/components/EtapaCompra';
import { Marca } from '@/components/Logo';

const COLUNAS = [
  { id: 'waiting', titulo: 'Na fila', vazio: 'Nenhum chamado esperando.' },
  { id: 'human', titulo: 'Em atendimento', vazio: 'Arraste um chamado para cá para assumir.' },
  { id: 'closed', titulo: 'Encerrados', vazio: 'Os encerrados dos últimos 14 dias aparecem aqui.' },
];

/** Os chamados como quadro: arrastar muda a etapa (assumir, devolver para a fila, encerrar). */
export default function QuadroChamados({ onAbrir, onLista, assistentes, recarregarUso }) {
  const { user, nome } = useAuth();
  const avisar = useToast();
  const [cards, setCards] = useState(null);
  const [etapas, setEtapas] = useState({});
  const [arrastando, setArrastando] = useState(null);
  const [sobre, setSobre] = useState(null);
  const atendente = nome || user?.email?.split('@')[0] || 'Equipe';

  const carregar = useCallback(async () => {
    const quinzena = new Date(Date.now() - 14 * 864e5).toISOString();
    const [{ data: abertos }, { data: fechados }] = await Promise.all([
      supabase.from('conversations').select('*').eq('teste', false).in('status', ['waiting', 'human']).order('escalado_em', { ascending: true }).limit(300),
      supabase.from('conversations').select('*').eq('teste', false).eq('status', 'closed').not('escalado_em', 'is', null)
        .gte('fechado_em', quinzena).order('fechado_em', { ascending: false }).limit(100),
    ]);
    const todos = [...(abertos ?? []), ...(fechados ?? [])];
    setCards(todos);
    setEtapas(await etapasDasConversas(supabase, todos));
  }, []);

  useEffect(() => {
    carregar();
    const t = setInterval(carregar, 15000);
    return () => clearInterval(t);
  }, [carregar]);

  const mover = async (id, para) => {
    const c = cards.find((x) => x.id === id);
    if (!c || c.status === para) return;
    const agora = new Date().toISOString();
    const patch =
      para === 'human'
        ? { status: 'human', assumido_por: user.id, assumido_nome: atendente, assumido_em: c.assumido_em ?? agora, fechado_em: null, encerrado_por: null }
        : para === 'closed'
        ? { status: 'closed', fechado_em: agora, encerrado_por: 'equipe' }
        : { status: 'waiting', assumido_por: null, assumido_nome: null, assumido_em: null, fechado_em: null, encerrado_por: null, escalado_em: c.escalado_em ?? agora };
    setCards((cs) => cs.map((x) => (x.id === id ? { ...x, ...patch } : x))); // já mostra; desfaz se der erro
    let q = supabase.from('conversations').update(patch).eq('id', id);
    // assumir pelo quadro também não passa por cima de quem já assumiu (o card pode estar desatualizado)
    if (para === 'human') q = q.or(`status.neq.human,assumido_por.eq.${user.id}`);
    const { data: mudou, error } = await q.select('id');
    if (error) {
      avisar('Não deu para mover o chamado', { erro: true, texto: error.message });
      carregar();
      return;
    }
    if (!mudou?.length) {
      avisar('Outra pessoa já assumiu este chamado', { erro: true, texto: 'O quadro foi atualizado com quem está atendendo.' });
      carregar();
      return;
    }
    avisarNoCanal(c);
    recarregarUso?.();
  };

  const soltar = (para) => (e) => {
    e.preventDefault();
    const id = e.dataTransfer.getData('text/plain') || arrastando;
    setSobre(null);
    setArrastando(null);
    if (id) mover(id, para);
  };

  return (
    <div className="page quadro-pagina">
      <header className="page-head">
        <div>
          <h1>Atendimentos</h1>
          <p>Arraste os chamados entre as colunas. Clique para abrir a conversa.</p>
        </div>
        <button type="button" className="btn btn-ghost" onClick={onLista}><List size={16} /> Ver em lista</button>
      </header>

      {/* nenhum chamado: um estado só, com o Helpy, em vez de colunas vazias */}
      {cards && cards.length === 0 ? (
        <div className="card vazio-helpy">
          <Marca size={64} />
          <h2>Nenhum chamado por enquanto</h2>
          <p className="faint">Quando o assistente precisar de alguém da equipe, o chamado aparece aqui e no número do menu.</p>
        </div>
      ) : (
      <div className="quadro">
        {COLUNAS.map((col) => {
          // na fila, o urgente vem primeiro (dentro de cada prioridade, o mais antigo antes)
          const lista = (cards ?? []).filter((c) => c.status === col.id)
            .sort((a, b) => (col.id === 'waiting' ? (b.prioridade === 'alta') - (a.prioridade === 'alta') : 0));
          return (
            <section
              key={col.id}
              className="quadro-col"
              data-sobre={sobre === col.id}
              aria-label={col.titulo}
              onDragOver={(e) => {
                e.preventDefault();
                setSobre(col.id);
              }}
              onDragLeave={() => setSobre((s) => (s === col.id ? null : s))}
              onDrop={soltar(col.id)}
            >
              <h2>
                {col.titulo} <span className="mono">{lista.length}</span>
              </h2>
              {cards === null && <div className="skeleton" style={{ height: 90 }} />}
              {cards && !lista.length && <p className="faint" style={{ fontSize: 13 }}>{col.vazio}</p>}
              {lista.map((c) => (
                <article
                  key={c.id}
                  className="quadro-card"
                  draggable
                  data-prioridade={c.prioridade}
                  data-bloqueado={bloqueioDa(c) ? 'sim' : undefined}
                  onDragStart={(e) => {
                    e.dataTransfer.setData('text/plain', c.id);
                    setArrastando(c.id);
                  }}
                  onDragEnd={() => setArrastando(null)}
                  onClick={() => onAbrir(c.id)}
                  onKeyDown={(e) => e.key === 'Enter' && onAbrir(c.id)}
                  tabIndex={0}
                >
                  <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
                    <span className="mono faint" style={{ fontSize: 12 }}>{numero(c.numero)}</span>
                    <span className="row" style={{ gap: 6 }}>
                      {canalDe(c) && <SeloCanal tipo={canalDe(c)} />}
                      {bloqueioDa(c) && <span className="flag flag-bloqueio"><Ban size={11} aria-hidden="true" /> {rotuloDoBloqueio(bloqueioDa(c))}</span>}
                      {c.prioridade === 'alta' && <span className="flag">urgente</span>}
                    </span>
                  </div>
                  <b>{c.titulo || c.motivo || 'Atendimento'}</b>
                  {etapas[c.id] && <span><SeloEtapa etapa={etapas[c.id]} /></span>}
                  <span className="faint" style={{ fontSize: 12.5 }}>
                    {c.lead_nome || c.cliente_email || 'Visitante'}{assistentes[c.assistant_id] ? ` · ${assistentes[c.assistant_id]}` : ''}
                  </span>
                  <span className="faint" style={{ fontSize: 12 }}>
                    {col.id === 'human' && c.assumido_nome ? `${c.assumido_nome} · ` : ''}
                    {quando(c.last_message_at)}
                  </span>
                  {/* teclado e celular: mover sem arrastar */}
                  <select
                    className="quadro-mover"
                    aria-label="Mover para"
                    value={c.status}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => mover(c.id, e.target.value)}
                  >
                    {COLUNAS.map((o) => <option key={o.id} value={o.id}>{o.titulo}</option>)}
                  </select>
                </article>
              ))}
            </section>
          );
        })}
      </div>
      )}
    </div>
  );
}
