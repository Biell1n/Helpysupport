import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowUp, CalendarCheck, CalendarClock, CalendarX, CircleCheckBig, LogIn, ReceiptText, UserCheck } from 'lucide-react';
import PeekRating from '@/components/PeekRating';
import Sugestoes from '@/components/Sugestoes';
import { useToast } from '@/components/Toasts';
import BolinhasPensando from '@/components/BolinhasPensando';
import TextoQueChega from '@/components/TextoQueChega';
import TextoFormatado from '@/components/TextoFormatado';
import CarrinhoDoChat from '@/components/CarrinhoDoChat';
import { chamar, chamarAoVivo } from '@/lib/supabase';
import { useAuth } from '@/contexts/AuthContext';
import { resolverDesafio } from '@/lib/prova';
import { Marca } from '@/components/Logo';
import { numero, linkSeguro } from '@/lib/format';

function visitante() {
  try {
    let v = localStorage.getItem('helpy_visitante');
    if (!v) {
      v = crypto.randomUUID?.() ?? `v${Date.now()}${Math.random().toString(36).slice(2)}`;
      localStorage.setItem('helpy_visitante', v);
    }
    return v;
  } catch {
    window.__helpyVisitante ??= `t${Date.now()}${Math.random().toString(36).slice(2)}`;
    return window.__helpyVisitante;
  }
}

const lembrar = (chave, valor) => {
  try {
    if (valor) localStorage.setItem(chave, valor);
    else localStorage.removeItem(chave);
  } catch {
    /* navegador sem armazenamento: a conversa vale só nesta aba */
  }
};

const ler = (chave) => {
  try {
    return localStorage.getItem(chave);
  } catch {
    return null;
  }
};

/**
 * A conversa com o atendente. Usada no link público (/c/:token) e no
 * teste do dono (modoTeste, com o id do assistente).
 */
export function Conversa({ token, assistantId, modoTeste = false, cabecalho = true }) {
  const visitorId = useRef(modoTeste ? `teste-${assistantId}` : visitante()).current;
  const chaveConversa = modoTeste ? `helpy_teste_${assistantId}` : `helpy_conv_${token}`;
  const base = modoTeste ? { teste: true, assistant_id: assistantId } : { token };

  const [info, setInfo] = useState(null);
  const [fatal, setFatal] = useState(null);
  const [conversa, setConversa] = useState(() => ler(chaveConversa));
  // abrindo uma conversa que já existe: não mostra saudação e sugestões de conversa nova enquanto o histórico chega
  const [abrindo, setAbrindo] = useState(() => !!(new URLSearchParams(window.location.search).get('conversa') || ler(chaveConversa)));
  // a página recarregou com a última mensagem da pessoa ainda sem resposta: a resposta chega sozinha
  const [esperando, setEsperando] = useState(false);
  // a conversa do link é de uma conta: sem entrar, não dá para abrir
  const [precisaEntrar, setPrecisaEntrar] = useState(false);
  const [estado, setEstado] = useState({ status: 'bot' });
  const [mensagens, setMensagens] = useState([]);
  // o que o assistente está fazendo agora (vem ao vivo do servidor)
  const [etapa, setEtapa] = useState(null);
  // quantas mensagens da pessoa a tela já mostra (para saber, depois de uma queda de internet, se a nova chegou)
  const minhasNaTela = useRef(0);
  minhasNaTela.current = mensagens.filter((m) => m.role === 'user').length;
  const [texto, setTexto] = useState('');
  const [pensando, setPensando] = useState(false);
  const [nota, setNota] = useState(0);
  const [comentario, setComentario] = useState('');
  const [avaliou, setAvaliou] = useState(false);
  const [pedeLogin, setPedeLogin] = useState(false);
  const notificar = useToast();
  const statusAntes = useRef(null);
  const { user } = useAuth() ?? {};
  const prova = useRef(null);
  const ultimoAgente = useRef(null);
  const nomeAntes = useRef(null);
  const fim = useRef(null);
  const area = useRef(null);

  const [carrinho, setCarrinho] = useState([]);
  const [mexendoCarrinho, setMexendoCarrinho] = useState(false);
  const absorver = (d) => {
    if (!d) return;
    // alguém da equipe acabou de assumir: aviso na conversa e notificação
    // (ou outra pessoa assumiu no lugar de quem estava: o cliente vê quem responde agora)
    const trocouDePessoa = d.status === 'human' && statusAntes.current === 'human' && d.assumido_nome && nomeAntes.current && d.assumido_nome !== nomeAntes.current;
    if (d.status === 'human' && ((statusAntes.current && statusAntes.current !== 'human') || trocouDePessoa)) {
      const aviso = { role: 'system', author_name: 'evento:assumido', content: `${d.assumido_nome || 'Uma pessoa da equipe'} vai continuar o atendimento com você.` };
      setMensagens((p) => [...p, aviso]);
    }
    if (d.status) statusAntes.current = d.status;
    if (d.assumido_nome !== undefined) nomeAntes.current = d.assumido_nome;
    setEstado((p) => ({ ...p, ...Object.fromEntries(Object.entries({ status: d.status, numero: d.numero, assumido: d.assumido, assumido_nome: d.assumido_nome }).filter(([, v]) => v !== undefined)) }));
    if (d.ja_avaliou) setAvaliou(true);
    if (Array.isArray(d.carrinho)) setCarrinho(d.carrinho);
  };

  // ---- abertura ----
  useEffect(() => {
    let vivo = true;
    (async () => {
      try {
        const i = await chamar('public-chat', { ...base, action: 'info' });
        if (!vivo) return;
        setInfo(i);
        if (!modoTeste) document.title = [i.name, i.negocio].filter(Boolean).join(' · ') || document.title;
        // a barreira contra robôs roda enquanto a pessoa lê e digita
        if (!modoTeste && i.desafio) {
          prova.current = resolverDesafio({ token, visitante: visitorId, agora: i.desafio.agora, bits: i.desafio.bits });
        }
        // "Minhas conversas" abre a conversa certa em qualquer aparelho (?conversa=…, só para a conta dona dela)
        const doLink = modoTeste ? null : new URLSearchParams(window.location.search).get('conversa');
        const salva = doLink || ler(chaveConversa);
        if (doLink) {
          lembrar(chaveConversa, doLink);
          setConversa(doLink);
        }
        if (salva) {
          const h = await chamar('public-chat', { ...base, action: 'history', conversation_id: salva, visitor_id: visitorId, abrir: !!doLink });
          if (!vivo) return;
          if (h.messages?.length) {
            setMensagens(h.messages);
            absorver(h);
            ultimoAgente.current = [...h.messages].reverse().find((m) => m.role === 'agent' || m.role === 'system')?.created_at ?? null;
            if (h.messages.at(-1)?.role === 'user' && (h.status ?? 'bot') === 'bot') setEsperando(true);
          } else if (doLink && !user) {
            // conversa de uma conta, aberta sem entrar (sessão vencida, outro navegador): pede para entrar
            setPrecisaEntrar(true);
          } else {
            lembrar(chaveConversa, null);
            setConversa(null);
          }
        }
        setAbrindo(false);
      } catch (e) {
        if (vivo) setFatal(e.message);
      } finally {
        if (vivo) setAbrindo(false);
      }
    })();
    return () => {
      vivo = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, assistantId]);

  // ---- resposta que estava sendo escrita quando a página recarregou ----
  useEffect(() => {
    if (!esperando || !conversa) return undefined;
    let vezes = 0;
    const t = setInterval(async () => {
      vezes++;
      try {
        const h = await chamar('public-chat', { ...base, action: 'history', conversation_id: conversa, visitor_id: visitorId });
        if (h.messages?.length && h.messages.at(-1).role !== 'user') {
          setMensagens(h.messages);
          absorver(h);
          setEsperando(false);
        }
      } catch {
        /* tenta de novo na próxima volta */
      }
      if (vezes >= 20) setEsperando(false);
    }, 3000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [esperando, conversa]);

  // ---- respostas da equipe chegam por consulta periódica ----
  // O ritmo acompanha a situação: rápido com a equipe na conversa ou logo depois de uma mensagem;
  // espaçado com a aba escondida ou a conversa parada (uma aba esquecida aberta consultava a cada
  // 8 segundos o dia inteiro, e cada consulta é paga). Ao voltar para a aba, consulta na hora.
  const statusAgora = useRef(estado.status);
  statusAgora.current = estado.status;
  const mexeuEm = useRef(Date.now());
  useEffect(() => {
    mexeuEm.current = Date.now();
  }, [mensagens.length]);
  useEffect(() => {
    if (!conversa) return undefined;
    let vivo = true;
    let t;
    const ritmo = () => {
      const parada = Date.now() - mexeuEm.current;
      const comEquipe = statusAgora.current === 'waiting' || statusAgora.current === 'human';
      if (statusAgora.current === 'closed') return 60000;
      if (document.hidden) return comEquipe ? 20000 : 45000;
      if (parada > 2 * 3600e3) return 60000;
      if (comEquipe || parada < 5 * 60e3) return 8000;
      return 20000;
    };
    const consultar = async () => {
      clearTimeout(t);
      try {
        const d = await chamar('public-chat', { ...base, action: 'poll', conversation_id: conversa, visitor_id: visitorId, desde: ultimoAgente.current });
        absorver(d);
        if (d.messages?.length) {
          ultimoAgente.current = d.messages.at(-1).created_at;
          setMensagens((p) => juntar(p, d.messages));
          // a equipe respondeu com a aba em segundo plano: o título da aba avisa
          if (document.hidden && d.messages.some((m) => m.role === 'agent')) avisarNaAba();
        }
      } catch {
        /* consulta de fundo: silenciosa */
      }
      if (vivo) t = setTimeout(consultar, ritmo());
    };
    const aoVoltar = () => {
      if (!document.hidden) consultar();
    };
    t = setTimeout(consultar, ritmo());
    document.addEventListener('visibilitychange', aoVoltar);
    return () => {
      vivo = false;
      clearTimeout(t);
      document.removeEventListener('visibilitychange', aoVoltar);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversa]);

  useEffect(() => {
    fim.current?.scrollIntoView({ block: 'end' });
  }, [mensagens, pensando, estado.status]);

  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [texto]);

  // forcado: o texto de uma sugestão tocada (senão, o que está na caixa)
  const enviar = useCallback(async (forcado) => {
    const content = (typeof forcado === 'string' ? forcado : texto).trim();
    if (!content || pensando) return;
    if (typeof forcado !== 'string') setTexto('');
    setMensagens((p) => [...p, { role: 'user', content }]);
    setPensando(true);
    try {
      const pedido = { ...base, action: 'message', content, conversation_id: conversa, visitor_id: visitorId };
      if (!conversa && prova.current) pedido.prova = await prova.current;
      let d;
      try {
        // ao vivo: enquanto ele trabalha, a tela mostra a etapa ("Vendo os horários…")
        d = modoTeste ? await chamar('public-chat', pedido) : await chamarAoVivo('public-chat', pedido, setEtapa);
      } catch (e) {
        // prova velha (página aberta há horas): pega uma hora nova e refaz uma vez
        if (conversa || modoTeste || !/navegador/i.test(e.message)) throw e;
        const i = await chamar('public-chat', { ...base, action: 'info' });
        prova.current = resolverDesafio({ token, visitante: visitorId, agora: i.desafio.agora, bits: i.desafio.bits });
        d = await chamar('public-chat', { ...pedido, prova: await prova.current });
      }
      if (d.precisa_login) {
        setPedeLogin(d.motivo_login || true);
        // pediu login: ao voltar, a conversa segue sozinha de onde parou
        try {
          sessionStorage.setItem(`helpy_quer_equipe_${token}`, '1');
        } catch {
          /* sem armazenamento: a pessoa pede de novo */
        }
      }
      if (d.conversation_id && d.conversation_id !== conversa) {
        setConversa(d.conversation_id);
        lembrar(chaveConversa, d.conversation_id);
      }
      absorver(d);
      if (d.eventos?.length) {
        setMensagens((p) => juntar(p, d.eventos));
        ultimoAgente.current = d.eventos.at(-1).created_at;
      }
      if (d.message) setMensagens((p) => [...p, { role: d.modo === 'recado' || d.modo === 'login' ? 'system' : 'assistant', content: d.message, novo: true }]);
    } catch (e) {
      // a conexão caiu (celular trocou de rede, app em segundo plano), mas o servidor pode ter
      // recebido e até respondido: confere a conversa antes de devolver a mensagem para a caixa
      if (conversa && (!e.status || e.status >= 500)) {
        try {
          const h = await chamar('public-chat', { ...base, action: 'history', conversation_id: conversa, visitor_id: visitorId });
          const doServidor = (h.messages ?? []).filter((m) => m.role === 'user');
          // chegou: a última dela no servidor é esta, e o servidor já tem tantas quanto a tela (um "sim" repetido não engana)
          if (doServidor.at(-1)?.content === content && doServidor.length >= minhasNaTela.current) {
            setMensagens(h.messages);
            absorver(h);
            // ainda sem resposta: fica esperando por ela (a resposta chega sozinha)
            if (h.messages.at(-1)?.role === 'user') setEsperando(true);
            return;
          }
        } catch {
          /* sem conexão de novo: devolve para a caixa */
        }
      }
      // não perde o que a pessoa escreveu: a mensagem volta para a caixa para tentar de novo
      setMensagens((p) => {
        const i = p.findLastIndex((m) => m.role === 'user' && m.content === content);
        const sem = i >= 0 ? [...p.slice(0, i), ...p.slice(i + 1)] : p;
        return [...sem, { role: 'system', erro: true, content: `${e.message}${typeof forcado !== 'string' ? ' Sua mensagem voltou para a caixa.' : ''}` }];
      });
      if (typeof forcado !== 'string') setTexto(content);
    } finally {
      setPensando(false);
      setEtapa(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [texto, pensando, conversa]);

  // voltou do login: avisa a conversa uma vez, sem a pessoa precisar repetir o que queria
  useEffect(() => {
    if (!user || !conversa || !info || pensando || modoTeste) return;
    let quer = false;
    try {
      quer = sessionStorage.getItem(`helpy_quer_equipe_${token}`) === '1';
      if (quer) sessionStorage.removeItem(`helpy_quer_equipe_${token}`);
    } catch {
      /* sem armazenamento */
    }
    // neutro: o assistente lembra por que pediu o login (marcar horário, falar com a equipe...) e segue dali
    if (quer) enviar('Pronto, entrei na minha conta.');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, conversa, info]);

  const acao = async (action, extra = {}) => {
    try {
      const d = await chamar('public-chat', { ...base, action, conversation_id: conversa, visitor_id: visitorId, ...extra });
      return d;
    } catch {
      return null;
    }
  };

  const avaliar = async () => {
    if (!nota) return;
    await acao('feedback', { nota, texto: comentario });
    setAvaliou(true);
  };

  const reabrir = async () => {
    const d = await acao('reabrir');
    if (d) {
      setEstado((p) => ({ ...p, status: d.status }));
      setAvaliou(false);
      setNota(0);
    }
  };

  const [confirmandoFim, setConfirmandoFim] = useState(false);
  const encerrar = async () => {
    setConfirmandoFim(false);
    const d = await acao('encerrar');
    if (d) setEstado((p) => ({ ...p, status: 'closed' }));
  };

  const novaConversa = () => {
    lembrar(chaveConversa, null);
    // tira o ?conversa do endereço: senão, ao recarregar, a conversa antiga voltaria
    const url = new URL(window.location.href);
    if (url.searchParams.has('conversa')) {
      url.searchParams.delete('conversa');
      window.history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
    setPrecisaEntrar(false);
    setEsperando(false);
    setConversa(null);
    setMensagens([]);
    setEstado({ status: 'bot' });
    setAvaliou(false);
    setNota(0);
  };

  if (fatal) {
    return (
      <div className="publico" style={{ placeItems: 'center', display: 'grid', padding: 16 }}>
        <div className="stack" style={{ alignItems: 'center', textAlign: 'center', maxWidth: 380 }}>
          <Marca size={48} />
          <h1 style={{ fontSize: 24 }}>Atendimento indisponível</h1>
          <p className="muted">{fatal}</p>
          <button type="button" className="btn btn-ghost" onClick={() => window.location.reload()}>Tentar de novo</button>
        </div>
      </div>
    );
  }

  const nome = info?.name || 'Atendimento';
  const fechado = estado.status === 'closed';
  const humano = estado.status === 'waiting' || estado.status === 'human';

  return (
    <div className="publico" data-site={EM_SITE || undefined} style={modoTeste ? { minHeight: 0, height: '100%' } : undefined}>
      {cabecalho && (
        <header className="publico-top">
          <div className="publico-top-in">
            {!info ? (
              // enquanto carrega, não mostra um nome genérico que depois troca
              <span className="publico-avatar skeleton" aria-hidden="true" />
            ) : info.foto ? (
              <img className="publico-avatar publico-avatar-foto" src={info.foto} alt="" />
            ) : (
              <span className="publico-avatar" aria-hidden="true">{nome[0]?.toUpperCase()}</span>
            )}
            <div style={{ flex: 1, minWidth: 0 }} aria-busy={!info || undefined}>
              {info ? (
                <>
                  <b style={{ display: 'block' }}>{nome}</b>
                  <span className="faint" style={{ fontSize: 13 }}>{info.negocio || 'Atendimento online'}</span>
                </>
              ) : (
                <>
                  <span className="skeleton" style={{ display: 'block', width: 120, height: 14, minHeight: 0, borderRadius: 6 }} />
                  <span className="skeleton" style={{ display: 'block', width: 160, height: 11, minHeight: 0, borderRadius: 6, marginTop: 7 }} />
                </>
              )}
            </div>
            {estado.numero && (
              <span className="badge badge-plain mono" title="Número do seu atendimento">{numero(estado.numero)}</span>
            )}
          </div>
        </header>
      )}

      <CarrinhoDoChat
        itens={fechado ? [] : carrinho}
        ocupado={mexendoCarrinho || pensando}
        onMudar={async (produto, quantidade) => {
          setMexendoCarrinho(true);
          try {
            absorver(await chamar('public-chat', { ...base, action: 'carrinho', conversation_id: conversa, visitor_id: visitorId, itens: [{ produto, quantidade }] }));
          } catch (e) {
            notificar('Não deu para mudar o carrinho', { erro: true, texto: e.message });
          } finally {
            setMexendoCarrinho(false);
          }
        }}
        onFechar={() => enviar('Pode fechar o pedido com o que está no carrinho.')}
      />

      <div className="chat-scroll publico-in" aria-live="polite">
        {/* a saudação fica no topo da conversa (o assistente não se reapresenta) */}
        {abrindo && <div className="skeleton" style={{ height: 64, borderRadius: 14 }} aria-label="Abrindo a conversa" />}
        {precisaEntrar && (
          <div className="msg msg-system">
            <div className="msg-body">
              Esta conversa está guardada na sua conta.{' '}
              <Link className="link-btn" to={`/entrar?de=${encodeURIComponent(`/c/${token}${window.location.search}`)}`} {...NOVA_ABA}>Entre</Link> para continuar de onde parou.
            </div>
          </div>
        )}
        {info && !abrindo && (info.so_equipe ? (
          // o dono desligou o assistente no site: desde o começo fica claro quem atende
          <div className="msg msg-system">
            <div className="msg-body">
              Agora quem te atende é a equipe{info.negocio ? ` de ${info.negocio}` : ''}.{' '}
              {user || modoTeste ? 'Escreva sua mensagem que alguém responde por aqui.' : 'Para falar com ela, entre com sua conta (leva poucos segundos) e escreva sua mensagem.'}
            </div>
          </div>
        ) : (
          <div className="msg msg-bot">
            <span className="msg-who">{nome}</span>
            <div className="msg-body">{info.saudacao || `Oi! Sou ${nome}${info.negocio ? `, do atendimento de ${info.negocio}` : ''}. Como posso ajudar?`}</div>
          </div>
        ))}
        {mensagens.length === 0 && !pensando && !abrindo && !precisaEntrar && !info?.so_equipe && info?.sugestoes?.length > 0 && (
          <Sugestoes
            rotulo="Toque para perguntar"
            sugestoes={info.sugestoes.map((r, i) => ({ id: `${i}-${r}`, rotulo: r }))}
            onEscolher={(x) => enviar(x.rotulo)}
          />
        )}

        {mensagens.map((m, i) => (
          tipoDoEvento(m) === 'pedido' ? <Pedido key={i} m={m} pago={pedidoPago(mensagens, m)} cancelado={pedidoCancelado(mensagens, m)} /> :
          tipoDoEvento(m) === 'pago' && temRecibo(mensagens, m) ? <MarcoPago key={i} m={m} /> :
          tipoDoEvento(m) ? <Evento key={i} m={m} /> :
          <div key={i} data-erro={m.erro || undefined} data-passou={(m.role === 'assistant' && tipoDoEvento(mensagens[i - 1] ?? {}) === 'pedido' && pedidoPago(mensagens, mensagens[i - 1])) || undefined} className={`msg ${m.role === 'user' ? 'msg-user' : m.role === 'agent' ? 'msg-agent' : m.role === 'system' ? 'msg-system' : 'msg-bot'}`}>
            {m.role === 'assistant' && <span className="msg-who">{nome}</span>}
            {m.role === 'agent' && <span className="msg-who">{m.author_name || estado.assumido_nome || 'Equipe'} · equipe</span>}
            <div className="msg-body">
              {m.novo && m.role === 'assistant' ? <TextoQueChega texto={m.content} /> : m.role === 'assistant' ? <TextoFormatado texto={m.content} /> : m.content}
              {m.erro && i === mensagens.length - 1 && texto.trim() && (
                <button type="button" className="link-btn" style={{ marginLeft: 6 }} disabled={pensando} onClick={() => enviar()}>Tentar de novo</button>
              )}
            </div>
          </div>
        ))}

        {/* na fila o assistente ainda responde: as bolinhas aparecem; com alguém da equipe, não */}
        {(pensando || esperando) && estado.status !== 'human' && (
          <div className="msg msg-bot">
            <span className="msg-who">{nome}</span>
            <div className="msg-body pensando">
              <BolinhasPensando />
              {etapa && etapa !== 'Pensando…' && <span className="pensando-etapa">{etapa}</span>}
            </div>
          </div>
        )}

        {estado.status === 'waiting' && (
          <div className="stub stub-senha ticket-aviso">
            <div className="stub-num"><small>{estado.numero ? 'Sua senha' : 'Teste'}</small><b>{estado.numero ? numero(estado.numero) : '✓'}</b></div>
            <div className="stub-body">
              <b>Chamado aberto para a equipe</b>
              <p style={{ fontSize: 13 }}>Alguém vai responder por aqui. Pode deixar a página aberta ou voltar por este mesmo link.</p>
            </div>
          </div>
        )}
        {estado.status === 'human' && (
          <div className="chat-presenca" role="status">
            <i aria-hidden="true" /> <b>{estado.assumido_nome || 'Alguém da equipe'}</b> está atendendo você
          </div>
        )}

        {fechado && !avaliou && (
          <div className="card stack ticket-aviso">
            <b>Atendimento encerrado. Como foi?</b>
            <PeekRating
              className="avaliacao-estrelas"
              value={nota}
              onChange={setNota}
              size={30}
              ariaLabel="Nota de 1 a 5"
              labels={['Ruim', 'Fraco', 'Ok', 'Bom', 'Ótimo']}
            />
            <textarea className="textarea" aria-label="Comentário sobre o atendimento (opcional)" rows={2} placeholder="Quer contar algo? (opcional)" value={comentario} onChange={(e) => setComentario(e.target.value)} />
            <div className="row row-wrap">
              <button type="button" className="btn btn-primary" disabled={!nota} onClick={avaliar}>Enviar avaliação</button>
              <button type="button" className="btn btn-ghost" onClick={reabrir}>Ainda preciso de ajuda</button>
            </div>
          </div>
        )}
        {fechado && avaliou && (
          <div className="msg msg-system">
            <div className="msg-body">
              Obrigado! Atendimento encerrado. <button type="button" className="link-btn" onClick={reabrir}>Ainda preciso de ajuda</button> · <button type="button" className="link-btn" onClick={novaConversa}>Começar outra conversa</button>
            </div>
          </div>
        )}
        {pedeLogin && !user && !modoTeste && (
          <div className="card stack ticket-aviso">
            <b>{typeof pedeLogin === 'string' ? `Entre com sua conta ${pedeLogin}` : 'Para falar com a equipe, entre com sua conta'}</b>
            <p className="muted" style={{ fontSize: 13 }}>
              Assim a equipe sabe quem é você e a conversa fica guardada em Minhas conversas. Depois de entrar, você volta para esta conversa.
            </p>
            <div className="row row-wrap">
              <Link className="btn btn-primary" to={`/entrar?de=${encodeURIComponent(`/c/${token}`)}`} {...NOVA_ABA}>
                <LogIn size={16} /> Entrar
              </Link>
              <Link className="btn btn-ghost" to={`/criar-conta?de=${encodeURIComponent(`/c/${token}`)}`} {...NOVA_ABA}>Criar conta</Link>
            </div>
          </div>
        )}
        <div ref={fim} />
      </div>

      <div className="composer">
        <div className="publico-in">
          {!fechado && (
          <div className="composer-row" data-pensando={pensando || undefined}>
            <textarea
              ref={area}
              rows={1}
              value={texto}
              disabled={fechado || !info}
              placeholder={fechado ? 'Atendimento encerrado' : humano ? 'Escreva para a equipe…' : 'Escreva sua mensagem…'}
              aria-label="Mensagem"
              onChange={(e) => setTexto(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  enviar();
                }
              }}
            />
            <button type="button" className="btn btn-primary btn-icon" disabled={!texto.trim() || pensando || fechado} onClick={enviar} aria-label="Enviar">
              <ArrowUp />
            </button>
          </div>
          )}
          <div className="composer-note">
            {modoTeste ? (
              <span>Modo teste: não conta na cota nem aparece nos atendimentos. <button type="button" className="link-btn" onClick={novaConversa}>Recomeçar</button></span>
            ) : fechado ? null : mensagens.length > 1 ? (
              confirmandoFim ? (
                <span>Encerrar este atendimento? <button type="button" className="link-btn" onClick={encerrar}>Sim, encerrar</button> · <button type="button" className="link-btn" onClick={() => setConfirmandoFim(false)}>Não</button></span>
              ) : (
                <span>Resolvido? <button type="button" className="link-btn" onClick={() => setConfirmandoFim(true)}>Encerrar atendimento</button></span>
              )
            ) : user ? (
              <span>Conectado como {user.email}. A equipe pode responder por aqui.</span>
            ) : (
              <span>
                Atendimento automático.{' '}
                {/* falar com a equipe não exige conta (nome e telefone bastam); entrar só guarda o histórico */}
                <Link className="link-btn" to={`/entrar?de=${encodeURIComponent(`/c/${token}${window.location.search}`)}`} {...NOVA_ABA}>Entrar</Link> para guardar suas conversas.
              </span>
            )}
          </div>
          {!modoTeste && (
            <p className="feito-com">
              feito com <a href="/" target="_blank" rel="noreferrer">helpy</a>
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

// avisos de ação concluída: aparecem destacados na conversa e como notificação
const EVENTOS = {
  agendado: { titulo: 'Horário confirmado', tom: 'ok', Icone: CalendarCheck },
  pendente: { titulo: 'Aguardando confirmação', tom: 'espera', Icone: CalendarClock },
  remarcado: { titulo: 'Horário remarcado', tom: 'info', Icone: CalendarCheck },
  cancelado: { titulo: 'Horário cancelado', tom: 'perigo', Icone: CalendarX },
  assumido: { titulo: 'Atendimento assumido', tom: 'info', Icone: UserCheck },
  pago: { titulo: 'Pagamento confirmado', tom: 'ok', Icone: CircleCheckBig },
  pedido_cancelado: { titulo: 'Pedido cancelado', tom: 'perigo', Icone: ReceiptText },
  pedido_reaberto: { titulo: 'Pedido reaberto', tom: 'info', Icone: ReceiptText },
};
// dentro do botão de chat no site de alguém (iframe): entrar e criar conta abrem numa aba própria,
// e não espremidos no quadro pequeno
const EM_SITE = (() => {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
})();
const NOVA_ABA = EM_SITE ? { target: '_blank', rel: 'noreferrer' } : {};

// resposta da equipe com a aba escondida: "(1) Nova resposta" no título até a pessoa voltar
let tituloOriginal = null;
function avisarNaAba() {
  if (tituloOriginal === null) {
    tituloOriginal = document.title;
    const voltar = () => {
      if (document.hidden) return;
      document.title = tituloOriginal;
      tituloOriginal = null;
      document.removeEventListener('visibilitychange', voltar);
    };
    document.addEventListener('visibilitychange', voltar);
  }
  document.title = `(1) Nova resposta · ${tituloOriginal}`;
}

// a mesma mensagem pode chegar pela consulta periódica e pela resposta do envio: entra uma vez só
const chaveDa = (m) => `${m.role}|${m.author_name ?? ''}|${m.created_at ?? ''}|${m.content}`;
const juntar = (atuais, novas) => {
  const vistas = new Set(atuais.map(chaveDa));
  return [...atuais, ...novas.filter((m) => !vistas.has(chaveDa(m)))];
};
const tipoDoEvento = (m) => (m.role === 'system' && String(m.author_name ?? '').startsWith('evento:') ? m.author_name.slice(7) : null);
// "sábado, 10/10, 10:00 · Corte" (como a agenda escreve o horário)
const DATA = /([a-zà-ú-]+),\s*(\d{2}\/\d{2}),?\s*(?:às\s*)?(\d{1,2}:\d{2})(?:\s*·\s*([^·.]+))?/i;
const VALOR = /R\$\s?[\d.]+,\d{2}/;

// "Pedido nº 7 · R$ 67,70" / itens / "Pagar: https://…" (como fechar_pedido escreve)
const lerPedido = (texto) => {
  const linhas = String(texto ?? '').split('\n');
  const [, numero, total] = linhas[0].match(/nº\s*(\d+)\s*·\s*(R\$\s?[\d.,]+)/) ?? [];
  const link = linhas.find((l) => l.startsWith('Pagar: '))?.slice(7).trim();
  const itens = linhas.slice(1).filter((l) => !l.startsWith('Pagar: ') && !l.startsWith('Anotado:')).map((l) => {
    const [nome, valor] = l.split(' — ');
    return { nome, valor };
  });
  return { numero, total, link: /^https:\/\//.test(link ?? '') ? link : null, itens };
};
// o pagamento desse pedido já chegou (aviso "pedido nº X confirmado" mais adiante na conversa)
const pedidoPago = (lista, m) => {
  const { numero } = lerPedido(m.content);
  const depois = lista.slice(lista.indexOf(m) + 1);
  return !!numero && depois.some((x) => tipoDoEvento(x) === 'pago' && new RegExp(`nº\\s*${numero}\\b`).test(x.content));
};

// a loja cancelou esse pedido depois (e não reabriu): o recibo mostra que foi cancelado
const pedidoCancelado = (lista, m) => {
  const { numero } = lerPedido(m.content);
  if (!numero) return false;
  const ultimo = lista.slice(lista.indexOf(m) + 1)
    .filter((x) => ['pedido_cancelado', 'pedido_reaberto'].includes(tipoDoEvento(x)) && new RegExp(`nº\\s*${numero}\\b`).test(x.content))
    .at(-1);
  return tipoDoEvento(ultimo ?? {}) === 'pedido_cancelado';
};

// o aviso de pago é de um pedido que tem recibo na conversa: o recibo é que muda, o aviso vira só uma linha
const temRecibo = (lista, m) => {
  const n = String(m.content ?? '').match(/nº\s*(\d+)/)?.[1];
  return !!n && lista.slice(0, lista.indexOf(m)).some((x) => tipoDoEvento(x) === 'pedido' && lerPedido(x.content).numero === n);
};
const horaDe = (iso) => (iso ? new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : null);

function MarcoPago({ m }) {
  const hora = horaDe(m.created_at);
  return (
    <div className="chat-marco" role="status">
      <CircleCheckBig size={14} aria-hidden="true" className="chat-marco-ok" />
      <span><b>Pagamento confirmado</b>{hora ? ` · ${hora}` : ''}</span>
    </div>
  );
}

/** Pedido fechado pelo assistente: recibo com os itens, o total e o botão de pagar. */
function Pedido({ m, pago, cancelado }) {
  const { numero: n, total, link, itens } = lerPedido(m.content);
  // pedido anotado: a equipe combina o pagamento (não há link)
  const anotado = /\nAnotado:/.test(String(m.content ?? ''));
  return (
    <div className="chat-recibo-sombra" role="status">
      <div className="chat-recibo" data-tom={pago ? undefined : cancelado ? 'perigo' : 'info'} data-tipo="pedido" data-pago={pago || undefined}>
        <div className="chat-recibo-lado">
          <small>Pedido</small>
          <b>{n ? numero(n) : <ReceiptText size={22} />}</b>
        </div>
        {pago && <span className="chat-recibo-carimbo" aria-hidden="true">Pago</span>}
        <div className="chat-recibo-corpo">
          <span className="chat-recibo-status">
            <ReceiptText size={14} aria-hidden="true" /> {pago ? 'Seu pedido' : cancelado ? 'Pedido cancelado' : anotado ? 'Pedido anotado' : 'Pedido fechado'}
          </span>
          <ul className="chat-recibo-itens">
            {itens.map((it, i) => (
              <li key={i}><span>{it.nome}</span>{it.valor && <span>{it.valor}</span>}</li>
            ))}
          </ul>
          <div className="chat-recibo-total"><span>Total</span><b>{total}</b></div>
          {link && !pago && !cancelado && (
            <a className="btn btn-primary btn-sm chat-recibo-pagar" href={linkSeguro(link)} target="_blank" rel="noreferrer">Pagar agora</a>
          )}
          {!pago && !cancelado && <p>{anotado ? 'A equipe vai falar com você para combinar o pagamento.' : 'Pix, cartão ou boleto. A confirmação aparece aqui.'}</p>}
        </div>
      </div>
    </div>
  );
}

/** Avisos na conversa: alguém da equipe entrou vira uma linha discreta; horário e pagamento viram um comprovante. */
function Evento({ m }) {
  const tipo = tipoDoEvento(m);
  const texto = String(m.content ?? '');
  if (tipo === 'assumido') {
    const nome = texto.split(' vai continuar')[0].trim() || 'Uma pessoa da equipe';
    return (
      <div className="chat-marco" role="status">
        <span className="chat-marco-avatar" aria-hidden="true">{nome[0].toUpperCase()}</span>
        <span><b>{nome}</b> entrou na conversa</span>
      </div>
    );
  }
  if (tipo === 'devolvido') {
    return (
      <div className="chat-marco" role="status">
        <span>{texto}</span>
      </div>
    );
  }
  const { titulo, tom, Icone } = EVENTOS[tipo] ?? { titulo: 'Aviso', tom: 'info', Icone: CalendarCheck };
  const data = texto.match(DATA);
  const valor = texto.match(VALOR)?.[0];
  const detalhe = !data
    ? (valor && texto.replace(/^[^.]*R\$[^.]*\.\s*/, '')) || texto
    : tipo === 'pendente'
      ? 'O negócio ainda vai confirmar. O aviso chega aqui.'
      : valor
        ? `Pagamento de ${valor} recebido.`
        : tipo === 'cancelado'
          ? 'Este horário foi liberado.'
          : 'Está na agenda. Até lá!';
  return (
    <div className="chat-recibo-sombra" role="status">
      <div className="chat-recibo" data-tom={tom} data-tipo={tipo}>
        <div className="chat-recibo-lado">
          {data ? (
            <>
              <small>{data[1].slice(0, 3)}</small>
              <b>{data[2]}</b>
              <span>{data[3]}</span>
            </>
          ) : (
            <>
              <small>{tipo === 'pago' ? 'Pago' : 'Aviso'}</small>
              <b className="chat-recibo-valor">{valor ?? <Icone size={22} />}</b>
            </>
          )}
        </div>
        <div className="chat-recibo-corpo">
          <span className="chat-recibo-status"><Icone size={14} aria-hidden="true" /> {titulo}</span>
          {data && <b>{data[4]?.trim() || 'Horário marcado'}</b>}
          <p>{detalhe}</p>
        </div>
      </div>
    </div>
  );
}

export default function ChatPublico() {
  const { token } = useParams();
  // dentro do botão de chat de um site: Esc fecha o quadro (quem fecha é o site, então avisa por mensagem)
  useEffect(() => {
    if (!EM_SITE) return undefined;
    const tecla = (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented) window.parent.postMessage('helpy:fechar', '*');
    };
    window.addEventListener('keydown', tecla);
    return () => window.removeEventListener('keydown', tecla);
  }, []);
  return <Conversa token={token} />;
}
