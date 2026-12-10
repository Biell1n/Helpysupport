import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertCircle, Check, CheckCircle2, ChevronDown, CircleDashed, Clock, Copy, ExternalLink, Image as ImageIcon, KeyRound, Link2, Pause, Play, RefreshCw, Settings2, Trash2 } from 'lucide-react';
import { chamar, supabase } from '@/lib/supabase';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/components/Toasts';
import { Confirmar, Modal } from '@/components/Modal';
import { planOf } from '@/lib/plans';
import { quando } from '@/lib/format';
import { IconeDoCanal as Icone } from '@/components/IconesCanais';
import TutorialCanal, { VideoTutorial } from '@/components/TutorialCanal';
import { origemDoSite } from '@/lib/site';

// os avisos da Meta e do Discord chegam pelo mesmo endereço do chat público
const VENDAS = import.meta.env.VITE_CONTATO_VENDAS;
const BASE = `${import.meta.env.VITE_SUPABASE_URL ?? ''}/functions/v1/public-chat`;
// no site oficial o endereço do webhook é o nosso domínio (o servidor repassa para a função);
// em prévias e no ambiente local, o endereço direto
const WEBHOOK = typeof window !== 'undefined' && window.location.hostname === 'helpysupport.com'
  ? 'https://helpysupport.com/webhook/meta'
  : `${BASE}?canal=meta`;
const COLUNAS = 'id, assistant_id, tipo, status, nome, externo_id, config, verificar_token, ultimo_evento_em, erro, criado_em';

const SERVICOS = [
  {
    tipo: 'whatsapp',
    nome: 'WhatsApp',
    frase: 'Responde no número da empresa, pelo caminho oficial da Meta: sem celular ligado e sem risco de bloqueio. Use um número só para o atendimento.',
    meta: true,
  },
  {
    tipo: 'instagram',
    nome: 'Instagram',
    frase: 'Responde as mensagens do Direct da conta profissional.',
    meta: true,
  },
  {
    tipo: 'discord',
    nome: 'Discord',
    frase: 'O bot do Helpy entra no seu servidor com o nome do assistente: o cliente abre uma conversa privada e fala com ele ali.',
    meta: false,
  },
];

const ROTULO_STATUS = { ativo: 'Respondendo', pausado: 'Pausado', erro: 'Precisa de atenção', pendente: 'Aguardando a Meta' };
const CLASSE_STATUS = { ativo: 'badge-closed', pausado: 'badge-bot', erro: 'badge-waiting', pendente: 'badge-human' };

function Copiavel({ rotulo, valor, dica }) {
  const avisar = useToast();
  const [copiado, setCopiado] = useState(false);
  const copiar = async () => {
    try {
      await navigator.clipboard.writeText(valor);
      setCopiado(true);
      setTimeout(() => setCopiado(false), 1600);
    } catch {
      avisar('Copie manualmente', { texto: valor });
    }
  };
  return (
    <div className="copiavel">
      <span className="label">{rotulo}</span>
      <div className="copiavel-linha">
        <code className="mono">{valor}</code>
        <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={copiar} aria-label={`Copiar ${rotulo}`}>
          {copiado ? <Check size={15} /> : <Copy size={15} />}
        </button>
      </div>
      {dica && <span className="hint">{dica}</span>}
    </div>
  );
}

/** Discord: a empresa só escolhe o assistente e adiciona o bot do Helpy ao servidor dela. */
function ConectarDiscord({ assistentes, onFechar }) {
  const [assistente, setAssistente] = useState(assistentes[0]?.id ?? '');
  const [indo, setIndo] = useState(false);
  const [erro, setErro] = useState('');
  const I = Icone.discord;

  const ir = async () => {
    setIndo(true);
    setErro('');
    try {
      const { url } = await chamar('canais', { action: 'discord_iniciar', assistant_id: assistente, volta: `${origemDoSite()}/painel/canais/discord` });
      window.location.href = url;
    } catch (e) {
      setErro(e.message);
      setIndo(false);
    }
  };

  return (
    <Modal aberto onFechar={onFechar} largura={560}>
      <div className="row" style={{ gap: 12, marginBottom: 16 }}>
        <span className="canal-icone canal-discord"><I width={22} height={22} /></span>
        <div>
          <h2 style={{ margin: 0 }}>Conectar Discord</h2>
          <p className="faint" style={{ margin: '2px 0 0', fontSize: 14 }}>O bot do Helpy entra no seu servidor e atende com o nome do assistente.</p>
        </div>
      </div>
      <div style={{ marginBottom: 14 }}><VideoTutorial tipo="discord" /></div>
      <ol className="passos">
        <li>Escolha o assistente que vai atender no servidor.</li>
        <li>Clique em <b>Adicionar ao meu servidor</b>: o Discord abre, você escolhe o servidor e autoriza (precisa ser administrador dele).</li>
        <li>No servidor, digite <b>/helpy-config</b>: escolha o canal do atendimento e o cargo da equipe e publique o botão <b>Abrir atendimento</b>.</li>
      </ol>
      <label className="field">
        <span className="label">Assistente que vai atender</span>
        <select id="discord-assistente" className="select" value={assistente} onChange={(e) => setAssistente(e.target.value)}>
          {assistentes.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      </label>
      {erro && <div className="alert alert-erro" style={{ marginTop: 12 }}><span>{erro}</span></div>}
      <div className="modal-foot">
        <button type="button" className="btn btn-ghost" onClick={onFechar}>Cancelar</button>
        <button type="button" className="btn btn-primary" disabled={!assistente || indo} onClick={ir}>
          {indo ? 'Abrindo o Discord…' : 'Adicionar ao meu servidor'}
        </button>
      </div>
    </Modal>
  );
}


/** A foto do assistente em JPEG quadrado (a Meta só aceita JPEG ou PNG no perfil do WhatsApp). */
async function fotoEmJpeg(url) {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise((ok, falhou) => {
    img.onload = ok;
    img.onerror = falhou;
    img.src = url;
  });
  const L = 640;
  const tela = document.createElement('canvas');
  tela.width = L;
  tela.height = L;
  const g = tela.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, L, L);
  const lado = Math.min(img.naturalWidth, img.naturalHeight);
  g.drawImage(img, (img.naturalWidth - lado) / 2, (img.naturalHeight - lado) / 2, lado, lado, 0, 0, L, L);
  return tela.toDataURL('image/jpeg', 0.9);
}

/** Põe a foto do assistente no perfil do número. Sem foto ou se a Meta recusar, devolve o motivo. */
async function porFotoNoWhatsApp(canal, assistente) {
  if (!canal || canal.tipo !== 'whatsapp') return null;
  if (!assistente?.foto_url) return { ok: false, erro: 'O assistente ainda não tem foto. Ponha uma em Assistentes.' };
  try {
    return await chamar('canais', { action: 'foto_whatsapp', canal_id: canal.id, imagem: await fotoEmJpeg(assistente.foto_url) });
  } catch (e) {
    return { ok: false, erro: e.message };
  }
}
function Conectar({ servico, assistentes, onFechar, onPronto }) {
  const avisar = useToast();
  const [f, setF] = useState({ assistant_id: assistentes[0]?.id ?? '', token: '', phone_number_id: '', waba_id: '', app_secret: '' });
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState('');
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));

  const enviar = async (e) => {
    e.preventDefault();
    setEnviando(true);
    setErro('');
    try {
      const { canal, discord } = await chamar('canais', { action: 'conectar', tipo: servico.tipo, ...f });
      if (discord) {
        const partes = [discord.nome && 'o bot já tem o nome do assistente', discord.foto && 'a foto', discord.endereco && 'o endereço foi cadastrado no Discord'].filter(Boolean);
        avisar('Discord conectado', {
          texto: `${partes.length ? `Pronto: ${partes.join(', ')}. ` : ''}Agora é só convidar o bot para o servidor.`,
        });
      } else {
        const foto = servico.tipo === 'whatsapp' ? await porFotoNoWhatsApp(canal, assistentes.find((a) => a.id === f.assistant_id)) : null;
        avisar(`${servico.nome} conectado`, {
          texto: `${foto?.ok ? 'A foto do assistente já está no perfil do número. ' : ''}Falta só um passo: colar o endereço no painel do serviço.`,
        });
      }
      onPronto(canal);
    } catch (err) {
      setErro(err.message);
    } finally {
      setEnviando(false);
    }
  };

  const I = Icone[servico.tipo];
  return (
    <Modal aberto onFechar={onFechar} largura={1000}>
      <div className="row" style={{ gap: 12, marginBottom: 16 }}>
        <span className={`canal-icone canal-${servico.tipo}`}><I width={22} height={22} /></span>
        <div>
          <h2 style={{ margin: 0 }}>Conectar {servico.nome}</h2>
          <p className="faint" style={{ margin: '2px 0 0', fontSize: 14 }}>Siga os passos e cole aqui o que for pedido. Você pode deixar esta janela aberta enquanto faz.</p>
        </div>
      </div>
      {VENDAS && (
        <div className="alert" style={{ marginBottom: 16 }}>
          <span>
            <b>Prefere que a gente conecte com você?</b> Leva uns 15 minutos numa chamada, sem precisar entender de Meta.{' '}
            <a href={`${VENDAS}${VENDAS.includes('wa.me') ? `?text=${encodeURIComponent(`Quero ajuda para conectar o ${servico.nome} no Helpy`)}` : ''}`} target="_blank" rel="noreferrer">
              Falar com o suporte
            </a>
          </span>
        </div>
      )}
      <div className="conectar-grade">
      <TutorialCanal tipo={servico.tipo} />
      <form className="stack conectar-form" onSubmit={enviar}>
        <label className="field">
          <span className="label">Assistente que vai responder</span>
          <select className="select" value={f.assistant_id} onChange={set('assistant_id')} required>
            {assistentes.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
        {servico.tipo === 'whatsapp' && (
          <div className="grid-2">
            <label className="field">
              <span className="label">Identificação do número</span>
              <input className="input mono" inputMode="numeric" autoComplete="off" name="meta-numero-id" data-1p-ignore data-lpignore="true" value={f.phone_number_id} onChange={set('phone_number_id')} placeholder="1234567890…" required />
            </label>
            <label className="field">
              <span className="label">Identificação da conta</span>
              <input className="input mono" inputMode="numeric" autoComplete="off" name="meta-conta-id" data-1p-ignore data-lpignore="true" value={f.waba_id} onChange={set('waba_id')} placeholder="opcional" />
            </label>
          </div>
        )}
        <label className="field">
          <span className="label">{servico.tipo === 'discord' ? 'Token do bot' : 'Token de acesso'}</span>
          <input className="input mono" type="password" autoComplete="new-password" data-1p-ignore data-lpignore="true" value={f.token} onChange={set('token')} required />
          <span className="hint">Fica guardado criptografado no cofre do servidor. Ninguém da equipe consegue ver depois.</span>
        </label>
        {servico.meta && (
          <label className="field">
            <span className="label">{servico.tipo === 'instagram' ? 'Chave secreta do app do Instagram' : 'Chave secreta do app'}</span>
            <input className="input mono" type="password" autoComplete="new-password" data-1p-ignore data-lpignore="true" value={f.app_secret} onChange={set('app_secret')} required />
            <span className="hint">Serve para o Helpy confirmar que cada mensagem veio mesmo da Meta. Também fica no cofre.</span>
          </label>
        )}
        {erro && <div className="alert alert-erro"><span>{erro}</span></div>}
        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={onFechar}>Cancelar</button>
          <button type="submit" className="btn btn-primary" disabled={enviando || !f.assistant_id}>
            {enviando ? 'Conferindo…' : 'Conectar'}
          </button>
        </div>
      </form>
      </div>
    </Modal>
  );
}

/** O que colar no painel do serviço depois de conectar. */
function Enderecos({ canal, assistente }) {
  if (canal.tipo === 'discord') {
    const convite = `https://discord.com/oauth2/authorize?client_id=${canal.externo_id}&scope=bot+applications.commands&permissions=2048`;
    const automatico = canal.config?.endereco_automatico === 'sim';
    return (
      <div className="stack-sm">
        {automatico && <p className="faint" style={{ margin: 0, fontSize: 13 }}>O Helpy já cadastrou este endereço no Discord. Só precisa colar se tiver apagado de lá.</p>}
        <Copiavel rotulo="Interactions Endpoint URL" valor={`${BASE}?discord=${canal.id}`} dica={automatico ? undefined : 'Cole em General Information no Developer Portal e salve.'} />
        <a className="btn btn-ghost btn-sm" href={convite} target="_blank" rel="noreferrer" style={{ alignSelf: 'flex-start' }}>
          <ExternalLink size={15} /> Convidar o bot para um servidor
        </a>
      </div>
    );
  }
  return (
    <div className="stack-sm">
      <div className="grid-2">
        <Copiavel rotulo="URL de callback" valor={WEBHOOK} />
        <Copiavel rotulo="Verificar token" valor={canal.verificar_token} dica='Depois de salvar, assine o campo "messages".' />
      </div>
      {assistente?.public_token && (
        <Copiavel
          rotulo="Política de privacidade da sua empresa"
          valor={`${window.location.origin}/c/${assistente.public_token}/privacidade`}
          dica="Gerada pelo Helpy com os dados do assistente. No app da Meta, use nos campos Política de Privacidade e Exclusão de dados."
        />
      )}
    </div>
  );
}

/** Bot do Helpy no Discord: como estão as conversas privadas neste servidor. */
function TicketsDiscord({ canal }) {
  const [livre, setLivre] = useState(null);
  useEffect(() => {
    let vivo = true;
    chamar('canais', { action: 'discord_status' }).then((r) => vivo && setLivre(!!r?.gateway)).catch(() => vivo && setLivre(false));
    return () => { vivo = false; };
  }, []);
  const publicado = !!canal.config?.painel_msg;
  const itens = [
    [publicado, publicado
      ? <>Botão <b>Abrir atendimento</b> publicado. Cada cliente ganha uma conversa privada.</>
      : <>Falta configurar: no servidor, digite <b>/helpy-config</b>, escolha o canal e o cargo da equipe e publique o botão.</>],
    [!!canal.config?.cargo_equipe, canal.config?.cargo_equipe
      ? 'Cargo da equipe escolhido: ele é chamado quando o cliente pede uma pessoa.'
      : 'Sem cargo da equipe: escolha no /helpy-config para a equipe ser chamada.'],
    [livre, livre === null ? 'Conferindo a conversa livre…' : livre
      ? 'Conversa livre ligada: o cliente e a equipe escrevem direto na conversa privada.'
      : 'Conversa livre desligada: na conversa privada, o cliente fala com /helpy.'],
  ];
  return (
    <div className="discord-tickets">
      <ul>
        {itens.map(([ok, texto], i) => (
          <li key={i} data-ok={ok ? '' : undefined}>
            {ok ? <CheckCircle2 size={15} /> : <CircleDashed size={15} />}
            <span>{texto}</span>
          </li>
        ))}
      </ul>
      <p className="faint">Essas conversas aparecem em Atendimentos. O que você responde por lá chega no Discord com o seu nome, e quem responde pelo Discord aparece aqui.</p>
    </div>
  );
}

/** O endereço que a empresa manda para os clientes: abre a conversa direto no app. */
function linkParaClientes(canal) {
  if (canal.tipo === 'whatsapp') {
    const numero = String(canal.nome ?? '').split('·').pop().replace(/\D/g, '');
    return numero.length >= 10 ? `https://wa.me/${numero}` : null;
  }
  if (canal.tipo === 'instagram' && /^@/.test(canal.nome ?? '')) return `https://ig.me/m/${canal.nome.slice(1)}`;
  return null;
}

function LinkDoCliente({ canal }) {
  const link = linkParaClientes(canal);
  if (!link) return null;
  return (
    <div className="stack-sm" style={{ marginTop: 12 }}>
      <Copiavel rotulo="Link para os clientes" valor={link} />
      <span className="hint">Ponha na bio, no site ou no cartão: abre a conversa direto {canal.tipo === 'whatsapp' ? 'no WhatsApp' : 'no Direct'}.</span>
    </div>
  );
}

/** Token novo (e chave secreta, se mudou) para o mesmo canal: quando o token venceu ou foi trocado. */
function TrocarToken({ canal, onPronto }) {
  const avisar = useToast();
  const [f, setF] = useState({ token: '', app_secret: '' });
  const [enviando, setEnviando] = useState(false);
  const enviar = async (e) => {
    e.preventDefault();
    setEnviando(true);
    try {
      const r = await chamar('canais', { action: 'trocar_token', canal_id: canal.id, ...f });
      avisar('Token atualizado', r?.aviso ? { texto: r.aviso } : { texto: 'O canal voltou a responder.' });
      onPronto();
    } catch (err) {
      avisar('Não deu para trocar', { erro: true, texto: err.message });
    } finally {
      setEnviando(false);
    }
  };
  return (
    <form className="stack-sm" style={{ marginTop: 12 }} onSubmit={enviar}>
      <label className="field">
        <span className="label">Token de acesso novo</span>
        <input className="input mono" type="password" autoComplete="new-password" data-1p-ignore data-lpignore="true" required value={f.token} onChange={(e) => setF((x) => ({ ...x, token: e.target.value }))} />
        {canal.tipo === 'whatsapp' && <span className="hint">Use o do usuário do sistema, com validade "Nunca" (passo 3 do tutorial).</span>}
        {canal.tipo === 'instagram' && <span className="hint">No app da Meta, em Gerar tokens de acesso, clique em Gerar token ao lado da conta. Depois o Helpy renova sozinho.</span>}
      </label>
      {canal.tipo !== 'discord' && (
        <label className="field">
          <span className="label">Chave secreta do app <span className="faint">(só se mudou ou se o canal pedir)</span></span>
          <input className="input mono" type="password" autoComplete="new-password" data-1p-ignore data-lpignore="true" value={f.app_secret} onChange={(e) => setF((x) => ({ ...x, app_secret: e.target.value }))} />
        </label>
      )}
      <div><button className="btn btn-primary btn-sm" disabled={enviando || !f.token.trim()}>{enviando ? 'Conferindo…' : 'Salvar token'}</button></div>
    </form>
  );
}

const AVISO_PADRAO = 'Agora quem te atende é a nossa equipe. Já já alguém responde por aqui.';

/**
 * Quem responde neste canal: o assistente, ou só a equipe (o dono quer atender por lá agora).
 * Com só a equipe, as conversas novas vão direto para Atendimentos, sem a IA, e o cliente lê um aviso.
 * Religando, as conversas que esperavam a equipe (e ninguém assumiu) voltam para o assistente.
 */
function QuemResponde({ semAssistente, aviso, ocupado, ondeFica, semAvisoPermitido = true, onMudar }) {
  const [texto, setTexto] = useState(aviso ?? AVISO_PADRAO);
  useEffect(() => setTexto(aviso ?? AVISO_PADRAO), [aviso]);
  const mudou = texto.trim() !== (aviso ?? AVISO_PADRAO).trim();
  return (
    <div className="stack-sm" style={{ marginTop: 14 }}>
      <span className="label">Quem responde {ondeFica}</span>
      <div className="tipo-conta" role="radiogroup" aria-label={`Quem responde ${ondeFica}`}>
        <button type="button" role="radio" aria-checked={!semAssistente} disabled={ocupado} onClick={() => semAssistente && onMudar(false)}>
          <b>Assistente</b>
          <span>Ele responde e chama a equipe quando precisa.</span>
        </button>
        <button type="button" role="radio" aria-checked={!!semAssistente} disabled={ocupado} onClick={() => !semAssistente && onMudar(true)}>
          <b>Só a equipe</b>
          <span>Para quando você quer atender por aqui. Tudo cai em Atendimentos e o assistente não fala.</span>
        </button>
      </div>
      {semAssistente && (
        <label className="field">
          <span className="label">Aviso para o cliente {semAvisoPermitido && <span className="faint">(apague para não mandar aviso)</span>}</span>
          <textarea className="input" rows={2} maxLength={300} value={texto} onChange={(e) => setTexto(e.target.value)} />
          <span className="hint">Ele chega uma vez, quando a conversa começa. Religando o assistente, as conversas que ninguém assumiu voltam para ele.</span>
          {mudou && (
            <div><button type="button" className="btn btn-primary btn-sm" disabled={ocupado} onClick={() => onMudar(true, texto)}>Salvar aviso</button></div>
          )}
        </label>
      )}
    </div>
  );
}

function CanalConectado({ canal, assistentes, ocupado, onAcao, atividade }) {
  const [config, setConfig] = useState(false);
  const [trocando, setTrocando] = useState(false);
  const helpy = canal.config?.modo === 'helpy';
  const conversas = (atividade ?? []).reduce((a, b) => a + b, 0);
  const resumo = [
    canal.ultimo_evento_em ? `Última mensagem ${quando(canal.ultimo_evento_em)}` : 'Nenhuma mensagem ainda',
    conversas ? `${conversas} ${conversas === 1 ? 'conversa' : 'conversas'} em 30 dias` : null,
  ].filter(Boolean).join(' · ');
  const esperando = canal.status === 'pendente';
  return (
    <div className={`canal-conta canal-${canal.tipo}`}>
      <div className="canal-conta-topo">
        <div style={{ minWidth: 0 }}>
          <b className="canal-conta-nome">{canal.nome || canal.externo_id}</b>
          <div className="faint canal-conta-resumo">{resumo}</div>
        </div>
        <span className={`badge ${CLASSE_STATUS[canal.status] ?? ''}`}>{ROTULO_STATUS[canal.status] ?? canal.status}</span>
      </div>

      {canal.erro && (
        <div className={`alert ${esperando ? 'alert-aviso' : 'alert-erro'} canal-conta-alerta`}>
          {esperando ? <Clock size={16} /> : <AlertCircle size={16} />}
          <span>{canal.erro}</span>
        </div>
      )}
      {helpy && !canal.config?.painel_msg && (
        <div className="alert alert-aviso canal-conta-alerta">
          <AlertCircle size={16} />
          <span>Falta um passo: no servidor, digite <b>/helpy-config</b>, escolha o canal e o cargo da equipe e publique o botão.</span>
        </div>
      )}

      <label className="field" style={{ marginTop: 14 }}>
        <span className="label">Assistente que responde</span>
        <select className="select" value={canal.assistant_id} disabled={ocupado} onChange={(e) => onAcao('trocar_assistente', { assistant_id: e.target.value })}>
          {assistentes.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      </label>
      <LinkDoCliente canal={canal} />
      <QuemResponde
        ondeFica={`no ${canal.tipo === 'whatsapp' ? 'WhatsApp' : canal.tipo === 'instagram' ? 'Instagram' : 'Discord'}`}
        semAssistente={!!canal.config?.sem_assistente}
        aviso={canal.config?.aviso_sem_assistente}
        ocupado={ocupado}
        onMudar={(equipe, aviso) => onAcao('quem_responde', { equipe, ...(aviso !== undefined ? { aviso } : {}) })}
      />

      <div className="canal-conta-acoes">
        <button type="button" className="btn btn-ghost btn-sm" disabled={ocupado} onClick={() => onAcao('testar')}><RefreshCw size={15} /> Testar conexão</button>
        {canal.status === 'pausado' ? (
          <button type="button" className="btn btn-ghost btn-sm" disabled={ocupado} onClick={() => onAcao('pausar', { ativo: true })}><Play size={15} /> Retomar</button>
        ) : (
          <button type="button" className="btn btn-ghost btn-sm" disabled={ocupado} onClick={() => onAcao('pausar', { ativo: false })}><Pause size={15} /> Pausar</button>
        )}
        <button type="button" className="btn btn-quiet btn-sm canal-conta-mais" aria-expanded={config} onClick={() => setConfig((v) => !v)}>
          <Settings2 size={15} /> Configurar <ChevronDown size={14} className="canal-conta-seta" />
        </button>
      </div>

      {config && (
        <div className="canal-conta-config">
          {helpy ? (
            <TicketsDiscord canal={canal} />
          ) : (
            <>
              <Enderecos canal={canal} assistente={assistentes.find((a) => a.id === canal.assistant_id)} />
              <TutorialCanal tipo={canal.tipo} soDepois />
            </>
          )}
          <div className="row row-wrap" style={{ gap: 8 }}>
            {canal.tipo === 'whatsapp' && (
              <button type="button" className="btn btn-ghost btn-sm" disabled={ocupado} onClick={() => onAcao('foto')}><ImageIcon size={15} /> Usar a foto do assistente</button>
            )}
            {!helpy && (
              <button type="button" className="btn btn-ghost btn-sm" disabled={ocupado} onClick={() => setTrocando((v) => !v)}><KeyRound size={15} /> Trocar token</button>
            )}
            <button type="button" className="btn btn-quiet btn-sm" disabled={ocupado} onClick={() => onAcao('desconectar')}><Trash2 size={15} /> Desconectar</button>
          </div>
          {trocando && <TrocarToken canal={canal} onPronto={() => { setTrocando(false); onAcao('recarregar'); }} />}
        </div>
      )}
    </div>
  );
}

/** Canais: o mesmo assistente respondendo no link, no WhatsApp, no Instagram e no Discord. */
export default function Canais() {
  const { profile } = useAuth();
  const avisar = useToast();
  const plano = planOf(profile);
  const [canais, setCanais] = useState(null);
  const [assistentes, setAssistentes] = useState([]);
  const [conectando, setConectando] = useState(null);
  const [ocupado, setOcupado] = useState(false);
  const [apagar, setApagar] = useState(null);
  const [atividade, setAtividade] = useState({});

  const carregar = useCallback(async () => {
    const [c, a] = await Promise.all([
      supabase.from('canais').select(COLUNAS).order('criado_em'),
      supabase.from('assistants').select('id, name, foto_url, public_token, meta').order('created_at'),
    ]);
    if (c.error) avisar('Não deu para carregar os canais', { erro: true, texto: c.error.message });
    setCanais(c.data ?? []);
    setAssistentes(a.data ?? []);
    // conversas por canal nos últimos 30 dias, para as barrinhas de atividade
    if (c.data?.length) {
      const hoje = new Date();
      hoje.setHours(0, 0, 0, 0);
      const desde = new Date(hoje.getTime() - 29 * 864e5);
      const { data: conv } = await supabase.from('conversations').select('canal_id, created_at')
        .not('canal_id', 'is', null).gte('created_at', desde.toISOString()).limit(10000);
      const mapa = {};
      for (const k of c.data) mapa[k.id] = Array(30).fill(0);
      for (const x of conv ?? []) {
        const i = Math.floor((new Date(x.created_at).getTime() - desde.getTime()) / 864e5);
        if (mapa[x.canal_id] && i >= 0 && i < 30) mapa[x.canal_id][i]++;
      }
      setAtividade(mapa);
    }
  }, [avisar]);

  useEffect(() => {
    carregar();
  }, [carregar]);

  const acao = async (canal, action, extra = {}) => {
    if (action === 'desconectar') return setApagar(canal);
    setOcupado(true);
    try {
      if (action === 'recarregar') return await carregar();
      if (action === 'foto') {
        const r = await porFotoNoWhatsApp(canal, assistentes.find((a) => a.id === canal.assistant_id));
        avisar(r?.ok ? 'Foto atualizada no WhatsApp' : 'A foto não foi', r?.ok ? { texto: 'Pode levar alguns minutos para aparecer para os clientes.' } : { erro: true, texto: r?.erro });
        return;
      }
      const r = await chamar('canais', { action, canal_id: canal.id, ...extra });
      if (action === 'testar') {
        if (r.ok) avisar('Tudo certo com a conexão', { texto: 'O canal está respondendo.' });
        else if (r.aguardando) avisar('Aguardando a Meta', { texto: r.erro });
        else avisar('A conexão falhou', { erro: true, texto: r.erro });
      }
      if (action === 'quem_responde') {
        avisar(extra.equipe ? 'Agora a equipe atende neste canal' : 'O assistente voltou a responder', extra.aviso !== undefined ? { texto: 'Aviso salvo.' } : undefined);
      }
      // o número do WhatsApp passa a ter a foto do assistente novo
      if (action === 'trocar_assistente' && canal.tipo === 'whatsapp') {
        await porFotoNoWhatsApp(canal, assistentes.find((a) => a.id === extra.assistant_id));
      }
      if (action === 'trocar_assistente' && r.discord) {
        avisar(r.discord.nome ? 'O bot mudou de nome' : 'Assistente trocado', {
          texto: r.discord.nome
            ? 'No Discord ele já aparece com o nome do assistente novo.'
            : 'O Discord limita a troca de nome do bot a duas por hora; o nome muda na próxima tentativa.',
        });
      }
      await carregar();
    } catch (e) {
      avisar('Não deu certo', { erro: true, texto: e.message });
    } finally {
      setOcupado(false);
    }
  };

  // quem responde no site (link do chat e widget), por assistente
  const quemNoSite = async (a, equipe, aviso) => {
    setOcupado(true);
    try {
      await chamar('canais', { action: 'site_quem_responde', assistant_id: a.id, equipe, ...(aviso !== undefined ? { aviso } : {}) });
      avisar(equipe ? 'Agora a equipe atende no site' : 'O assistente voltou a responder no site', aviso !== undefined ? { texto: 'Aviso salvo.' } : undefined);
      await carregar();
    } catch (e) {
      avisar('Não deu certo', { erro: true, texto: e.message });
    } finally {
      setOcupado(false);
    }
  };

  const desconectar = async () => {
    const c = apagar;
    setApagar(null);
    setOcupado(true);
    try {
      await chamar('canais', { action: 'desconectar', canal_id: c.id });
      avisar('Canal desconectado', { texto: 'A chave de acesso foi apagada do cofre.' });
      await carregar();
    } catch (e) {
      avisar('Não deu certo', { erro: true, texto: e.message });
    } finally {
      setOcupado(false);
    }
  };

  const contasMeta = (canais ?? []).filter((c) => c.tipo !== 'discord').length;

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Canais</h1>
          <p>O mesmo assistente, com as mesmas regras e os mesmos dados, onde o seu cliente já conversa.</p>
        </div>
      </header>

      {/* os canais ligados vêm primeiro (no celular, o status fica logo à vista) */}
      {(canais ?? []).length > 0 && (
        <section className="canais-ligados">
          <h2 className="canais-ligados-titulo">Conectados</h2>
          <div className="canais-ligados-grade">
            {SERVICOS.flatMap((s) => (canais ?? []).filter((c) => c.tipo === s.tipo).map((c) => {
              const I = Icone[s.tipo];
              return (
                <section key={c.id} className="card canal-card canal-ligado">
                  <div className="canal-topo">
                    <span className={`canal-icone canal-${s.tipo}`}><I width={20} height={20} /></span>
                    <h3 className="card-title">{s.nome}</h3>
                  </div>
                  <CanalConectado canal={c} assistentes={assistentes} ocupado={ocupado} atividade={atividade[c.id]} onAcao={(a, extra) => acao(c, a, extra)} />
                </section>
              );
            }))}
          </div>
        </section>
      )}

      {(canais ?? []).length > 0 && <h2 className="canais-ligados-titulo">Conectar outro canal</h2>}
      <div className="canais-grade">
        <section className="card canal-card">
          <div className="canal-topo">
            <span className="canal-icone canal-link"><Link2 size={22} /></span>
            <div>
              <h2 className="card-title">Link do chat</h2>
              <span className="badge badge-closed">Sempre ligado</span>
            </div>
          </div>
          <p className="muted canal-frase">Um endereço para pôr no site, na bio e no QR code do balcão. Já vem em todos os planos.</p>
          {assistentes.map((a) => (
            <QuemResponde
              key={a.id}
              ondeFica={assistentes.length > 1 ? `no site · ${a.name}` : 'no site'}
              semAssistente={!!a.meta?.site_sem_assistente}
              aviso={a.meta?.aviso_sem_assistente}
              semAvisoPermitido={false}
              ocupado={ocupado}
              onMudar={(equipe, aviso) => quemNoSite(a, equipe, aviso)}
            />
          ))}
          <div className="canal-pe">
            <Link to="/painel/assistentes" className="btn btn-ghost btn-sm" style={{ alignSelf: 'flex-start' }}>Ver links e QR codes</Link>
          </div>
        </section>

        {SERVICOS.map((s) => {
          const I = Icone[s.tipo];
          const doTipo = (canais ?? []).filter((c) => c.tipo === s.tipo);
          const bloqueado = s.meta && !plano.canaisMeta;
          const cheio = s.meta && plano.canaisMeta > 0 && contasMeta >= plano.canaisMeta;
          return (
            <section key={s.tipo} className={`card canal-card${bloqueado ? ' canal-bloqueado' : ''}`}>
              <div className="canal-topo">
                <span className={`canal-icone canal-${s.tipo}`}><I width={22} height={22} /></span>
                <div>
                  <h2 className="card-title">{s.nome}</h2>
                  {bloqueado ? (
                    <span className="badge badge-plain badge-human">Fora do seu plano</span>
                  ) : doTipo.some((c) => c.status === 'erro') ? (
                    <span className="badge badge-waiting">Precisa de atenção</span>
                  ) : doTipo.some((c) => c.status === 'pendente') ? (
                    <span className="badge badge-human">Aguardando a Meta</span>
                  ) : doTipo.length ? (
                    <span className="badge badge-closed">{doTipo.length} conectad{doTipo.length > 1 ? 'os' : 'o'}</span>
                  ) : (
                    <span className="badge badge-bot">Desligado</span>
                  )}
                </div>
              </div>
              <p className="muted canal-frase">{s.frase}</p>

              {bloqueado ? (
                <div className="canal-pe">
                  <Link to="/painel/plano" className="btn btn-ghost btn-sm" style={{ alignSelf: 'flex-start' }}>Ver planos</Link>
                </div>
              ) : (
                <div className="canal-pe">
                  <button
                    type="button"
                    className={`btn btn-sm ${doTipo.length ? 'btn-ghost' : 'btn-primary'}`}
                    style={{ alignSelf: 'flex-start' }}
                    disabled={!canais || !assistentes.length || cheio}
                    onClick={() => setConectando(s)}
                  >
                    {doTipo.length ? `Conectar outro ${s.nome}` : `Conectar ${s.nome}`}
                  </button>
                  {/* o motivo do botão travado aparece escrito (title não aparece no toque) */}
                  {canais && (cheio || !assistentes.length) && (
                    <span className="faint" style={{ fontSize: 12.5 }}>
                      {cheio ? (
                        <>Seu plano conecta até {plano.canaisMeta} {plano.canaisMeta === 1 ? 'conta' : 'contas'} de WhatsApp e Instagram. <Link to="/painel/plano">Ver planos</Link></>
                      ) : (
                        <>Crie um assistente primeiro. <Link to="/painel/assistentes/novo">Criar agora</Link></>
                      )}
                    </span>
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>

      <p className="faint" style={{ fontSize: 13, marginTop: 18, maxWidth: 680 }}>
        As conversas de todos os canais caem em Atendimentos, contam no mesmo limite do plano e seguem as mesmas regras de chamado.
        Quando alguém da equipe responde por lá, a resposta sai pelo canal de onde o cliente escreveu.
        {plano.canaisMeta > 0 && ` Seu plano conecta até ${plano.canaisMeta} ${plano.canaisMeta === 1 ? 'conta' : 'contas'} de WhatsApp e Instagram (${contasMeta} em uso).`}
      </p>

      {conectando?.tipo === 'discord' && <ConectarDiscord assistentes={assistentes} onFechar={() => setConectando(null)} />}
      {conectando && conectando.tipo !== 'discord' && (
        <Conectar
          servico={conectando}
          assistentes={assistentes}
          onFechar={() => setConectando(null)}
          onPronto={async () => {
            setConectando(null);
            await carregar();
          }}
        />
      )}
      <Confirmar
        aberto={!!apagar}
        titulo={`Desconectar ${apagar?.nome ?? 'o canal'}?`}
        texto="O assistente para de responder por lá e a chave de acesso é apagada. As conversas que já aconteceram continuam em Atendimentos."
        acao="Desconectar"
        perigo
        onConfirmar={desconectar}
        onFechar={() => setApagar(null)}
      />
    </div>
  );
}

