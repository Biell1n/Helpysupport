import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ArrowUp, Check, FileText, Loader2, Lock, Paperclip, RotateCcw, Square, Undo2, X } from 'lucide-react';
import { ANEXO_ACEITA, BuilderProvider, useBuilder } from './BuilderContext';
import Documento, { EscolherModelo } from './Documento';
import { Marca } from '@/components/Logo';
import { Confirmar } from '@/components/Modal';
import { useToast } from '@/components/Toasts';
import BolinhasPensando from '@/components/BolinhasPensando';
import TextoFormatado from '@/components/TextoFormatado';
import { labelOf } from '@/lib/documento';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/contexts/AuthContext';
import { planOf } from '@/lib/plans';

const SUGESTOES = [
  'Tenho uma loja de roupas femininas, vendo pelo Instagram e entrego na cidade.',
  'Sou dentista, quero que ele marque consultas e explique os procedimentos.',
  'Sou professora do 2º ano e quero um monitor que ajude meus alunos na prova de matemática, sem dar as respostas.',
];

const MAX_ANEXOS = 4;

function Conversa() {
  const b = useBuilder();
  const avisar = useToast();
  // quem veio do painel já descreveu o negócio: o texto chega pronto para enviar
  const comeco = useLocation().state?.comeco;
  const [texto, setTexto] = useState(() => String(comeco ?? '').slice(0, 2000));
  const [arquivos, setArquivos] = useState([]);
  const [arrastando, setArrastando] = useState(false);
  const fim = useRef(null);
  const area = useRef(null);
  const seletor = useRef(null);

  const anexar = (lista) => {
    const novos = [...(lista || [])];
    if (!novos.length) return;
    setArquivos((p) => {
      const juntos = [...p, ...novos];
      if (juntos.length > MAX_ANEXOS) avisar(`Até ${MAX_ANEXOS} arquivos por mensagem`, { erro: true });
      return juntos.slice(0, MAX_ANEXOS);
    });
  };

  useEffect(() => {
    const caixa = fim.current?.parentElement;
    if (caixa) caixa.scrollTop = caixa.scrollHeight;
  }, [b.messages, b.sending]);

  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [texto]);

  const enviar = (t = texto) => {
    if ((!t.trim() && !arquivos.length) || b.sending) return;
    b.sendMessage(t, arquivos);
    setTexto('');
    setArquivos([]);
  };

  // assistente novo vindo do painel: a descrição já é a primeira mensagem, vai sozinha.
  // (no "Ensinar" a frase chega pela metade, então espera a pessoa completar)
  const { id } = useParams();
  const navegar = useNavigate();
  const enviouComeco = useRef(false);
  useEffect(() => {
    if (!comeco || id || enviouComeco.current) return;
    enviouComeco.current = true;
    enviar(String(comeco).slice(0, 2000));
    // tira o texto do histórico para não reenviar ao recarregar a página
    navegar('.', { replace: true, state: null });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const semCota = b.plano && b.plano.builderRestantes <= 0;
  // a última mensagem de conversa (avisos não contam): voltar até ela não muda nada
  const ultimaConversa = b.messages.reduce((u, m, i) => (m.role === 'user' || m.role === 'assistant' ? i : u), -1);
  const [voltarAte, setVoltarAte] = useState(null);
  const confirmarVoltar = async () => {
    const m = voltarAte;
    setVoltarAte(null);
    try {
      await b.desfazerAte(m.id);
    } catch (e) {
      avisar('Não deu para voltar', { erro: true, texto: e.message });
    }
  };

  return (
    <div
      className="chat"
      data-arrastando={arrastando || undefined}
      onDragOver={(e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
        setArrastando(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setArrastando(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setArrastando(false);
        anexar(e.dataTransfer.files);
      }}
    >
      <div className="chat-scroll" aria-live="polite">
        {b.messages.length === 0 && (
          <div className="stack" style={{ marginTop: 'auto' }}>
            <div className="msg msg-bot">
              <span className="msg-who">Helpy</span>
              <div className="msg-body">
                Oi! Eu monto o assistente do seu negócio com você. Me conta: o que a sua empresa faz e para quem? Pode escrever do seu jeito, colar sua tabela de preços ou mandar um arquivo (PDF, planilha, foto) no clipe aqui embaixo.
              </div>
            </div>
            <div className="stack stack-sm">
              {SUGESTOES.map((s) => (
                <button key={s} type="button" className="btn btn-ghost btn-sm" style={{ height: 'auto', padding: '8px 12px', whiteSpace: 'normal', textAlign: 'left', justifyContent: 'flex-start' }} onClick={() => {
                  // o exemplo vai para a caixa, para a pessoa trocar pelo negócio dela antes de mandar
                  setTexto(s);
                  area.current?.focus();
                }}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {b.messages.map((m, i) =>
          m.role === 'aviso' ? (
            // o que o desfazer mudou, para saber onde a montagem está
            <div key={i} className="msg-aviso" data-saindo={m.saindo || undefined}>
              <Undo2 aria-hidden="true" />
              <span>{m.content}</span>
            </div>
          ) : (
            <div key={i} className={`msg ${m.role === 'user' ? 'msg-user' : m.role === 'system' ? 'msg-system' : 'msg-bot'}`} data-saindo={m.saindo || undefined}>
              {m.role === 'assistant' && <span className="msg-who">Helpy</span>}
              {m.anexos?.length > 0 && (
                <div className="msg-anexos">
                  {m.anexos.map((n) => (
                    <span key={n}><FileText aria-hidden="true" /> {n}</span>
                  ))}
                </div>
              )}
              <div className="msg-body">{m.role === 'assistant' ? <TextoFormatado texto={m.content} /> : m.content}</div>
              {/* atalho: voltar a montagem para logo depois desta resposta */}
              {m.role === 'assistant' && m.id && m.marco !== undefined && i < ultimaConversa && !b.sending && (
                <button type="button" className="msg-voltar" onClick={() => setVoltarAte(m)}>
                  <Undo2 aria-hidden="true" /> Desfazer até aqui
                </button>
              )}
            </div>
          ),
        )}
        {b.sending && (
          <div className="msg msg-bot">
            <span className="msg-who">Helpy</span>
            <div className="msg-body pensando"><BolinhasPensando /></div>
          </div>
        )}
        <div ref={fim} />
      </div>
      <div className="composer">
        {arquivos.length > 0 && (
          <div className="composer-anexos">
            {arquivos.map((a, i) => (
              <span key={`${a.name}-${i}`}>
                <FileText aria-hidden="true" /> {a.name}
                <button type="button" aria-label={`Tirar ${a.name}`} onClick={() => setArquivos((p) => p.filter((_, j) => j !== i))}>
                  <X size={13} />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="composer-row" data-pensando={b.sending || undefined}>
          <button
            type="button"
            className="btn btn-quiet btn-icon"
            onClick={() => seletor.current?.click()}
            disabled={b.sending || semCota}
            aria-label="Anexar arquivo"
            title="Anexar PDF, planilha, imagem ou texto"
          >
            <Paperclip />
          </button>
          <input
            ref={seletor}
            type="file"
            hidden
            multiple
            accept={ANEXO_ACEITA}
            onChange={(e) => {
              anexar(e.target.files);
              e.target.value = '';
            }}
          />
          <textarea
            ref={area}
            rows={1}
            value={texto}
            placeholder={semCota ? 'Mensagens de montagem do mês esgotadas' : 'Conte sobre o seu negócio…'}
            disabled={b.sending || semCota}
            aria-label="Mensagem para o Helpy"
            onChange={(e) => setTexto(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                enviar();
              }
            }}
          />
          {b.sending ? (
            // parar: a resposta é descartada e o que você escreveu volta para a caixa
            <button type="button" className="btn btn-primary btn-icon" onClick={() => setTexto(b.cancelar())} aria-label="Parar resposta" title="Parar resposta">
              <Square size={14} fill="currentColor" />
            </button>
          ) : (
            <button type="button" className="btn btn-primary btn-icon" disabled={(!texto.trim() && !arquivos.length) || semCota} onClick={() => enviar()} aria-label="Enviar">
              <ArrowUp />
            </button>
          )}
        </div>
        <div className="composer-note">
          <span>Enter envia · Shift+Enter quebra linha · arraste arquivos aqui ·</span>
          {b.plano && <span className="num">{b.plano.builderRestantes} mensagens de montagem restantes no mês</span>}
        </div>
      </div>
      <Confirmar
        aberto={!!voltarAte}
        titulo="Desfazer até esta resposta?"
        texto="As mensagens que vieram depois somem e o documento volta a ficar como estava logo depois desta resposta. Tabelas criadas nesse trecho saem de Dados."
        acao="Desfazer até aqui"
        onConfirmar={confirmarVoltar}
        onFechar={() => setVoltarAte(null)}
      />
    </div>
  );
}

function ModoFormulario() {
  const b = useBuilder();
  return (
    <div className="stack" style={{ padding: 22, overflowY: 'auto' }}>
      <div className="alert">
        <Lock />
        <span>
          {b.plano?.expirado
            ? 'Seu teste grátis terminou. Escolha um plano para voltar a montar com a IA.'
            : `Montar conversando com a IA faz parte do plano Profissional. No ${b.plano?.nome}, você preenche a ficha campo por campo e publica do mesmo jeito.`}{' '}
          <Link to="/painel/plano">Ver planos</Link>
        </span>
      </div>
      <p className="muted" style={{ fontSize: 14 }}>
        Comece pelo tipo de negócio, na ficha. Os campos com <span className="req">*</span> são o mínimo para publicar; o resto deixa o assistente mais esperto.
        Ler arquivos (PDF, planilha, foto da tabela de preços) também é do criador com IA: aqui, digite os itens na ficha ou importe a tabela em Dados.
      </p>
      {b.modelo && <EscolherModelo compacto />}
    </div>
  );
}

function Tela() {
  const b = useBuilder();
  const navigate = useNavigate();
  const avisar = useToast();
  const [publicando, setPublicando] = useState(false);
  const [pendencias, setPendencias] = useState(null);
  const [recomecar, setRecomecar] = useState(false);
  const [desfazendo, setDesfazendo] = useState(false);
  // celular: uma coisa por vez, a conversa ou a ficha
  const [aba, setAba] = useState('conversa');
  // sem o criador com IA (Essencial ou teste encerrado) tudo acontece na ficha: no celular, abre direto nela
  const semCriador = b.plano && !b.plano.builderIA;
  useEffect(() => {
    if (semCriador) setAba('ficha');
  }, [semCriador]);

  const desfazer = async () => {
    if (desfazendo) return;
    setDesfazendo(true);
    try {
      await b.desfazer();
      avisar('Voltou para a versão anterior');
    } catch (e) {
      avisar('Nada para desfazer', { erro: true, texto: e.message });
    } finally {
      setDesfazendo(false);
    }
  };

  // Ctrl+Z (ou ⌘Z) fora de um campo de texto volta o documento
  const desfazerRef = useRef(desfazer);
  desfazerRef.current = desfazer;
  useEffect(() => {
    const tecla = (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.key.toLowerCase() !== 'z') return;
      const alvo = e.target;
      if (alvo?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      e.preventDefault();
      desfazerRef.current();
    };
    window.addEventListener('keydown', tecla);
    return () => window.removeEventListener('keydown', tecla);
  }, []);

  if (b.loading) {
    return (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center' }}>
        <div className="stack" style={{ alignItems: 'center' }}>
          <Marca size={44} />
          <p className="faint">Abrindo o documento…</p>
        </div>
      </div>
    );
  }

  if (b.loadError) {
    return (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 16 }}>
        <div className="card stack" style={{ maxWidth: 460 }}>
          <h1 style={{ fontSize: 24 }}>Não deu para abrir o builder</h1>
          <p className="muted">{b.loadError}</p>
          <Link to="/painel/assistentes" className="btn btn-ghost">Voltar</Link>
        </div>
      </div>
    );
  }

  const faltando = b.missing.critical.map((k) => labelOf(b.schema, k));

  // primeiro confere se algo que o dono disse ficou de fora da ficha; ele decide se completa ou publica assim
  const publicar = async (mesmoAssim = false) => {
    setPublicando(true);
    try {
      if (!mesmoAssim && !semCriador) {
        const faltas = await b.conferir();
        if (faltas.length) {
          setPendencias(faltas);
          return;
        }
      }
      setPendencias(null);
      const a = await b.publicar();
      avisar(b.editando ? 'Alterações publicadas' : 'Assistente publicado', { texto: a.aviso || 'Teste como um cliente veria.', ...(a.aviso ? { acao: { rotulo: 'Entendi', onClick: () => {} } } : {}) });
      navigate(`/painel/assistentes/${a.id}/testar`, { state: { sugerirVenda: a.sugerirVenda } });
    } catch (e) {
      avisar('Ainda não dá para publicar', { erro: true, texto: e.message });
    } finally {
      setPublicando(false);
    }
  };

  const salvo = { saving: 'Salvando…', saved: 'Salvo', error: 'Não salvou — confira a conexão', idle: '' }[b.saveState];

  return (
    <div className="builder" data-aba={aba}>
      <div className="builder-abas" role="tablist" aria-label="Montador">
        <button type="button" role="tab" aria-selected={aba === 'conversa'} onClick={() => setAba('conversa')}>{semCriador ? 'Dicas' : 'Conversa'}</button>
        <button type="button" role="tab" aria-selected={aba === 'ficha'} onClick={() => setAba('ficha')}>
          Ficha <span className="builder-abas-pct">{b.progress}%</span>
          {aba !== 'ficha' && b.fresh.length > 0 && <i className="builder-abas-novo" aria-label="mudou" />}
        </button>
      </div>
      <aside className="builder-chat">
        <div className="builder-chat-head">
          <Link to="/painel/assistentes" className="btn btn-quiet btn-icon" aria-label="Voltar aos assistentes">
            <ArrowLeft />
          </Link>
          <Marca size={26} />
          <div style={{ minWidth: 0 }}>
            <b style={{ display: 'block' }}>{b.editando ? 'Editar assistente' : 'Novo assistente'}</b>
            <span className="faint" style={{ fontSize: 12.5 }}>{b.ramo || 'Conte sobre o negócio'}</span>
          </div>
          {/* no celular a ficha (com o Publicar) fica em outra aba: quando está pronto, o botão aparece aqui também */}
          {b.ready && (
            <button type="button" className="btn btn-senha btn-sm builder-chat-publicar" disabled={publicando} onClick={() => publicar()}>
              {publicando ? <Loader2 className="spin" /> : <Check />} Publicar
            </button>
          )}
        </div>
        {b.plano?.builderIA ? <Conversa /> : <ModoFormulario />}
      </aside>

      <section className="builder-doc" aria-label="Documento do assistente">
        <div className="builder-top">
          <div className="progress-ring" title={faltando.length ? `Falta: ${faltando.join(', ')}` : 'Tudo o que é obrigatório está preenchido'}>
            <div className="meter" style={{ width: 120 }}>
              <span style={{ width: `${b.progress}%` }} />
            </div>
            <span className="num"><b>{b.progress}%</b> completo</span>
          </div>
          <span className="faint" style={{ fontSize: 12.5 }}>{salvo}</span>
          <span className="spacer" />
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            onClick={desfazer}
            disabled={desfazendo || !b.podeDesfazer}
            title="Desfazer a última mudança (Ctrl+Z)"
          >
            {desfazendo ? <Loader2 className="spin" /> : <Undo2 />} Desfazer
          </button>
          {!b.editando && (
            <button type="button" className="btn btn-quiet btn-sm" onClick={() => setRecomecar(true)}>
              <RotateCcw /> Recomeçar
            </button>
          )}
          <button type="button" className={`btn ${b.ready ? 'btn-senha' : 'btn-ghost'}`} disabled={publicando || !b.modelo} onClick={() => publicar()}>
            {publicando ? <Loader2 className="spin" /> : <Check />}
            {b.editando ? 'Publicar alterações' : 'Publicar'}
          </button>
        </div>
        {faltando.length > 0 && b.modelo && (
          <p className="faint doc-falta">
            Para publicar falta: {faltando.join(', ')}.
          </p>
        )}
        <Documento />
      </section>

      <Confirmar
        aberto={!!pendencias}
        titulo="Faltou gravar isto na ficha"
        texto={
          <>
            Você falou na conversa, mas ainda não está na ficha (o assistente não vai saber):
            {(pendencias ?? []).map((p, i) => (
              <span key={i} style={{ display: 'block', marginTop: 6 }}>• {p.disse}{p.onde ? <span className="faint"> — em {p.onde}</span> : null}</span>
            ))}
          </>
        }
        voltar="Fechar"
        secundaria={{
          rotulo: 'Pedir ao criador para gravar',
          onClick: () => {
            const lista = pendencias ?? [];
            setPendencias(null);
            // volta para a conversa com o pedido pronto: o criador grava o que faltou
            if (lista.length) b.sendMessage(`Antes de publicar, grave na ficha o que eu disse e ficou de fora: ${lista.map((p) => p.disse).join('; ')}.`);
          },
        }}
        acao="Publicar mesmo assim"
        onConfirmar={() => publicar(true)}
        onFechar={() => setPendencias(null)}
      />

      <Confirmar
        aberto={recomecar}
        titulo="Recomeçar do zero?"
        texto={semCriador ? "O que foi preenchido neste rascunho será descartado." : "A conversa e o que foi preenchido neste rascunho serão descartados."}
        acao="Recomeçar"
        perigo
        onConfirmar={async () => {
          setRecomecar(false);
          await b.recomecar();
        }}
        onFechar={() => setRecomecar(false)}
      />
    </div>
  );
}

export default function Builder() {
  const { id } = useParams();
  const { profile } = useAuth();
  const plano = planOf(profile);
  // assistente novo: confere o limite do plano antes de abrir o criador (e não só na hora de publicar)
  const [cheio, setCheio] = useState(id ? false : null);
  useEffect(() => {
    if (id) return;
    supabase.from('assistants').select('id', { count: 'exact', head: true }).then(({ count }) => setCheio((count ?? 0) >= plano.assistentes));
  }, [id, plano.assistentes]);

  if (cheio === null) return null;
  if (cheio) {
    return (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 16 }}>
        <div className="card stack" style={{ maxWidth: 460 }}>
          <Lock size={22} />
          <h1 style={{ fontSize: 24 }}>Seu plano já está com todos os assistentes</h1>
          <p className="muted">
            O plano {plano.nome} permite {plano.assistentes} assistente{plano.assistentes > 1 ? 's' : ''}. Para criar outro, mude de plano ou
            edite um que você já tem.
          </p>
          <div className="row row-wrap">
            <Link to="/painel/plano" className="btn btn-primary">Ver planos</Link>
            <Link to="/painel/assistentes" className="btn btn-ghost">Meus assistentes</Link>
          </div>
        </div>
      </div>
    );
  }
  return (
    <BuilderProvider key={id ?? 'novo'} assistantId={id ?? null}>
      <Tela />
    </BuilderProvider>
  );
}
