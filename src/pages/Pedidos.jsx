import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Copy, MessagesSquare, RefreshCw, ShoppingBag } from 'lucide-react';
import { chamar, supabase } from '@/lib/supabase';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/components/Toasts';
import { Confirmar } from '@/components/Modal';
import Counter from '@/components/Counter';
import { quando } from '@/lib/format';
import { aCada } from '@/lib/aCada';

// dinheiro de pedido sempre com centavos (R$ 35,00), como no recibo do chat
const reais = (n) => n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

const STATUS = {
  anotado: ['Anotado: falta finalizar', 'badge-human'],
  finalizado: ['Finalizado', 'badge-closed'],
  aguardando: ['Aguardando pagamento', 'badge-waiting'],
  pago: ['Pago', 'badge-closed'],
  cancelado: ['Cancelado', 'badge-bot'],
  estornado: ['Devolvido', 'badge-bot'],
};
const FILTROS = [
  { id: 'todos', rotulo: 'Todos' },
  { id: 'anotado', rotulo: 'Anotados' },
  { id: 'finalizado', rotulo: 'Finalizados' },
  { id: 'aguardando', rotulo: 'Aguardando' },
  { id: 'pago', rotulo: 'Pagos' },
  { id: 'cancelado', rotulo: 'Cancelados' },
  { id: 'estornado', rotulo: 'Devolvidos' },
];

/** O que o assistente vendeu no chat: itens, total e se o cliente já pagou. */
export default function Pedidos() {
  const { tipo } = useAuth();
  const avisar = useToast();
  const [pedidos, setPedidos] = useState(null);
  const [filtro, setFiltro] = useState('todos');
  const [cancelando, setCancelando] = useState(null);
  const [devolvendo, setDevolvendo] = useState(null);
  const [cancelandoAnotado, setCancelandoAnotado] = useState(null);
  const [nomes, setNomes] = useState({});

  const carregar = useCallback(async () => {
    const { data, error } = await supabase
      .from('pedidos')
      .select('id, numero, tipo, itens, total, status, cliente_nome, cliente_contato, link_url, forma, pago_em, criado_em, conversation_id, entrega, endereco, frete, observacao, assistant_id')
      .order('criado_em', { ascending: false })
      .limit(200);
    // erro não vira "nenhum pedido ainda": mostra o aviso e deixa tentar de novo
    if (error) return setPedidos('erro');
    setPedidos(data ?? []);
  }, [avisar]);

  // o nome do assistente aparece no pedido quando a conta tem mais de um
  useEffect(() => {
    supabase.from('assistants').select('id, name').then(({ data }) => {
      if ((data ?? []).length > 1) setNomes(Object.fromEntries(data.map((a) => [a.id, a.name])));
    });
  }, []);

  useEffect(() => {
    carregar();
    return aCada(carregar, 20000);
  }, [carregar]);

  // 'erro' quando a consulta falhou: as contas e a lista trabalham com lista vazia
  const todos = Array.isArray(pedidos) ? pedidos : [];
  const resumo = useMemo(() => {
    const todos = Array.isArray(pedidos) ? pedidos : [];
    // vendido = pago pelo link ou finalizado pela equipe; em aberto = esperando pagamento ou anotado
    const pagos = todos.filter((p) => p.status === 'pago' || p.status === 'finalizado');
    const aguardando = todos.filter((p) => p.status === 'aguardando' || p.status === 'anotado');
    return {
      vendido: pagos.reduce((s, p) => s + Number(p.total), 0),
      pagos: pagos.length,
      aguardando: aguardando.length,
      emAberto: aguardando.reduce((s, p) => s + Number(p.total), 0),
    };
  }, [pedidos]);

  const lista = todos.filter((p) => filtro === 'todos' || p.status === filtro);

  const copiar = async (url) => {
    try {
      await navigator.clipboard.writeText(url);
      avisar('Link copiado');
    } catch {
      avisar('Não deu para copiar', { erro: true });
    }
  };

  const cancelar = async () => {
    const p = cancelando;
    setCancelando(null);
    try {
      await chamar('pagamentos', { action: 'pedido_cancelar', id: p.id });
      avisar(`Pedido #${p.numero} cancelado`);
      carregar();
    } catch (e) {
      avisar('Não deu para cancelar', { erro: true, texto: e.message });
    }
  };

  // pedido anotado (sem pagamento no chat): quem atende finaliza, cancela ou reabre
  const mudarStatus = async (p, status) => {
    try {
      await chamar('pagamentos', { action: 'pedido_status', id: p.id, status });
      avisar({ finalizado: `Pedido #${p.numero} finalizado`, cancelado: `Pedido #${p.numero} cancelado`, anotado: `Pedido #${p.numero} reaberto` }[status]);
      carregar();
    } catch (e) {
      avisar('Não deu para mudar o pedido', { erro: true, texto: e.message });
    }
  };

  const devolver = async () => {
    const p = devolvendo;
    setDevolvendo(null);
    try {
      await chamar('pagamentos', { action: 'estornar', id: p.id });
      avisar(`Pedido #${p.numero} devolvido`, { texto: 'O valor volta para o cliente pela mesma forma de pagamento.' });
      carregar();
    } catch (e) {
      avisar('Não deu para estornar', { erro: true, texto: e.message });
    }
  };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Pedidos</h1>
          <p>O que o assistente vendeu no chat. Pedido com link muda sozinho para pago quando o pagamento cai; pedido anotado espera a equipe finalizar.</p>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={carregar}><RefreshCw size={15} /> Atualizar</button>
      </header>

      {pedidos === null && <div className="skeleton" style={{ height: 200 }} />}
      {pedidos === 'erro' && (
        <div className="alert alert-erro">
          <span>Não conseguimos carregar os pedidos agora. Confira a internet.</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={carregar}>Tentar de novo</button>
        </div>
      )}

      {pedidos?.length === 0 && (
        <div className="empty">
          <ShoppingBag size={32} />
          <h3>Nenhum pedido ainda</h3>
          <p>{tipo === 'empresa'
            ? 'Ligue a venda no assistente (em "Fechar a venda no chat?"): só anotando o pedido para a equipe finalizar, ou com link de pagamento, que precisa da sua conta Asaas ligada em Carteira.'
            : 'Quando o assistente fechar uma venda no chat, o pedido aparece aqui com os itens e se o cliente já pagou.'}</p>
          {tipo === 'empresa' && <Link to="/painel/carteira" className="btn btn-senha">Ver a Carteira</Link>}
        </div>
      )}

      {pedidos?.length > 0 && (
        <>
          <section className="card kpi-faixa kpi-faixa-2">
            <div className="kpi">
              <span className="eyebrow">Vendido</span>
              <span className="kpi-valor"><Counter value={resumo.vendido} format={{ style: 'currency', currency: 'BRL' }} /></span>
              <span className="faint">{resumo.pagos} pedido{resumo.pagos === 1 ? '' : 's'} concluído{resumo.pagos === 1 ? '' : 's'}</span>
            </div>
            <div className="kpi">
              <span className="eyebrow">Em aberto</span>
              <span className="kpi-valor"><Counter value={resumo.emAberto} format={{ style: 'currency', currency: 'BRL' }} /></span>
              <span className="faint">{resumo.aguardando} pedido{resumo.aguardando === 1 ? '' : 's'} para concluir</span>
            </div>
          </section>

          <div className="filtro-etapas" style={{ margin: '20px 0 12px' }} role="group" aria-label="Filtrar pedidos">
            {FILTROS.filter((f) => f.id === 'todos' || f.id === filtro || (pedidos ?? []).some((p) => p.status === f.id)).map((f) => (
              <button key={f.id} type="button" aria-pressed={filtro === f.id} className="chip" onClick={() => setFiltro(f.id)}>
                {f.rotulo}
              </button>
            ))}
          </div>

          {lista.length === 0 && <p className="muted">Nada aqui.</p>}

          <ul className="pedidos">
            {lista.map((p) => {
              const [rotulo, classe] = STATUS[p.status] ?? [p.status, ''];
              return (
                <li key={p.id} className="card pedido">
                  <div className="pedido-topo">
                    <b>#{p.numero}</b>
                    <span>{p.cliente_nome || 'Cliente'}{p.cliente_contato ? <span className="faint"> · {p.cliente_contato}</span> : null}</span>
                    {p.tipo === 'agendamento' && <span className="badge badge-plain">Horário</span>}
                    {nomes[p.assistant_id] && <span className="faint">por {nomes[p.assistant_id]}</span>}
                    <span className="faint">{quando(p.criado_em)}</span>
                    <span className={`badge ${classe}`} style={{ marginLeft: 'auto' }}>{rotulo}</span>
                  </div>
                  <ul className="pedido-itens">
                    {(p.itens ?? []).map((i, n) => (
                      <li key={n}>
                        <span>{i.quantidade}x {i.produto}</span>
                        <span className="faint">{reais(Number(i.subtotal ?? i.preco * i.quantidade))}</span>
                      </li>
                    ))}
                  </ul>
                  {p.observacao && <p className="faint pedido-entrega">Obs.: {p.observacao}</p>}
                  {(p.entrega || p.frete != null) && (
                    <p className="faint pedido-entrega">
                      {p.entrega === 'retirada' ? 'Retirada no local' : `Entrega${p.endereco ? `: ${p.endereco}` : ''}`}
                      {p.frete != null && ` · frete ${Number(p.frete) ? reais(Number(p.frete)) : 'grátis'}`}
                      {p.entrega === 'entrega' && p.frete == null && ' · frete a combinar'}
                    </p>
                  )}
                  <div className="pedido-pe">
                    <b>Total {reais(Number(p.total))}</b>
                    {p.status === 'pago' && <span className="faint">pago {quando(p.pago_em)}{p.forma ? ` · ${p.forma}` : ''}</span>}
                    <div className="row" style={{ gap: 6, marginLeft: 'auto', flexWrap: 'wrap' }}>
                      {p.conversation_id && (
                        <Link to={`/painel/atendimentos?id=${p.conversation_id}`} className="btn btn-quiet btn-sm"><MessagesSquare size={14} /> Conversa</Link>
                      )}
                      {p.status === 'aguardando' && p.link_url && (
                        <button type="button" className="btn btn-quiet btn-sm" onClick={() => copiar(p.link_url)}><Copy size={14} /> Copiar link de pagamento</button>
                      )}
                      {p.status === 'aguardando' && tipo === 'empresa' && (
                        <button type="button" className="btn btn-quiet btn-sm" onClick={() => setCancelando(p)}>Cancelar</button>
                      )}
                      {p.status === 'anotado' && (
                        <>
                          <button type="button" className="btn btn-primary btn-sm" onClick={() => mudarStatus(p, 'finalizado')}>Finalizar</button>
                          <button type="button" className="btn btn-quiet btn-sm" onClick={() => setCancelandoAnotado(p)}>Cancelar</button>
                        </>
                      )}
                      {p.status === 'cancelado' && !p.link_url && p.tipo !== 'agendamento' && (
                        <button type="button" className="btn btn-quiet btn-sm" onClick={() => mudarStatus(p, 'anotado')}>Reabrir</button>
                      )}
                      {p.status === 'finalizado' && (
                        <button type="button" className="btn btn-quiet btn-sm" onClick={() => mudarStatus(p, 'anotado')}>Reabrir</button>
                      )}
                      {p.status === 'pago' && tipo === 'empresa' && (
                        <button type="button" className="btn btn-quiet btn-sm" onClick={() => setDevolvendo(p)}>Estornar</button>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}

      <Confirmar
        aberto={!!cancelando}
        titulo={`Cancelar o pedido #${cancelando?.numero ?? ''}?`}
        texto="O link de pagamento para de funcionar (e o horário guardado, se for um, é liberado). O cliente não é avisado automaticamente."
        acao="Cancelar pedido"
        voltar="Voltar"
        perigo
        onFechar={() => setCancelando(null)}
        onConfirmar={cancelar}
      />
      <Confirmar
        aberto={!!cancelandoAnotado}
        titulo={`Cancelar o pedido #${cancelandoAnotado?.numero ?? ''}?`}
        texto={`O cliente vê na conversa que o pedido foi cancelado${cancelandoAnotado?.status === 'finalizado' ? ' e as peças voltam para o estoque' : ''}. Dá para reabrir depois, se ainda houver estoque.`}
        acao="Cancelar pedido"
        voltar="Voltar"
        perigo
        onFechar={() => setCancelandoAnotado(null)}
        onConfirmar={() => {
          const p = cancelandoAnotado;
          setCancelandoAnotado(null);
          mudarStatus(p, 'cancelado');
        }}
      />
      <Confirmar
        aberto={!!devolvendo}
        titulo={`Estornar o pedido #${devolvendo?.numero ?? ''}?`}
        texto={devolvendo ? `${Number(devolvendo.total).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })} voltam para o cliente pelo Asaas, na mesma forma de pagamento. O valor sai do seu saldo no Asaas, e a taxa dele nesse pagamento não volta. A taxa do Helpy dessa venda não é cobrada.${devolvendo.tipo === 'agendamento' ? ' O horário é cancelado.' : ' O estoque não volta sozinho: ajuste em Dados se precisar.'}` : ''}
        acao="Estornar"
        voltar="Voltar"
        segurar
        perigo
        onFechar={() => setDevolvendo(null)}
        onConfirmar={devolver}
      />
    </div>
  );
}
