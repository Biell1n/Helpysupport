// ============================================================
// Uso extra: quando a cota do plano acaba, segue atendendo e cobra à
// parte, até o limite do mês que o dono definiu em Plano.
// ============================================================

import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { alertar } from './atendimento.ts';
import { inicioDoMes, mesBr, type Plan, type PlanId, precoExtraDoPlano, precosVigentes, trialExpirado } from './plans.ts';
import { fecharUsoExtra } from './cobranca.ts';
import { usoDoMes } from './db.ts';

type PerfilExtra = { id: string; plan: string; extra_ativo?: boolean | null; extra_limite?: number | string | null; precos_teste?: boolean };

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

const reais = (n: number) => `R$ ${n.toFixed(2).replace('.', ',')}`;

// Chave geral do uso extra (o excedente vira fatura em pagamentos/index.ts).
// Para pausar: false aqui e USO_EXTRA_DISPONIVEL em src/lib/plans.js.
export const COBRANCA_EXTRA_PRONTA = true;

/** O uso extra está ligado e com limite para esta conta? */
export function extraLigado(p: PerfilExtra) {
  return COBRANCA_EXTRA_PRONTA && !!p.extra_ativo && p.plan !== 'trial' && Number(p.extra_limite ?? 0) > 0;
}

/**
 * Tenta cobrir um atendimento ou uma mensagem além do plano. Devolve true
 * se coube no limite (e já somou na conta do mês).
 */
export async function usarExtra(db: SupabaseClient, p: PerfilExtra, tipo: 'atendimento' | 'mensagem'): Promise<boolean> {
  if (!extraLigado(p)) return false;
  const limite = Number(p.extra_limite);
  const preco = precoExtraDoPlano(precosVigentes(!!p.precos_teste), p.plan);
  const { data, error } = await db.rpc('helpy_usar_extra', {
    p_owner: p.id, p_tipo: tipo, p_valor: preco[tipo], p_limite: limite,
  });
  if (error) {
    console.error('[extra]', error.message);
    return false;
  }
  const mes = inicioDoMes().slice(0, 7);
  if (data === true) {
    // ainda há uso extra de mês que já acabou sem fatura (plano anual não tem mensalidade para puxar): fatura agora
    const { count: antigos } = await db.from('uso_extra').select('mes', { count: 'exact', head: true })
      .eq('owner_id', p.id).eq('status', 'aberto').lt('mes', `${mesBr()}-01`);
    if (antigos) {
      const fechar = fecharUsoExtra(p.id).catch((e) => console.error('[extra] fatura', (e as Error).message));
      if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(fechar);
    }
    await alertar(db, p.id, {
      origem: 'sistema', unico: true, chave: `extra:inicio:${mes}`,
      assunto: 'O uso extra começou',
      detalhe: `A cota do plano acabou e o atendimento seguiu pelo uso extra (${reais(preco.atendimento)} por atendimento e ${reais(preco.mensagem)} por mensagem além do plano), até o limite de ${reais(limite)} neste mês. Acompanhe em Plano.`,
    });
    return true;
  }
  await alertar(db, p.id, {
    origem: 'sistema', unico: true, chave: `extra:limite:${mes}`,
    assunto: 'O limite do uso extra chegou',
    detalhe: `O uso extra chegou ao limite de ${reais(limite)} deste mês. Até o mês virar, as conversas novas vão para a equipe. Para continuar, aumente o limite ou mude de plano em Plano.`,
  });
  return false;
}

/**
 * Avisos da cota de atendimentos (conversas novas) ao dono: aos 80%, quando acaba e quando o
 * teste grátis termina. Sem isso o assistente para de responder e o dono só descobre pela fila.
 */
export async function avisarCotaDeAtendimentos(
  db: SupabaseClient,
  ownerId: string,
  plan: Pick<Plan, 'id' | 'nome' | 'atendimentos'>,
  usados: number,
  o: { semIa: boolean; testeAcabou: boolean },
) {
  const mes = inicioDoMes().slice(0, 7);
  const ondeVai = 'as conversas novas chegam como recado para a equipe em Atendimentos (quem não entrou com a conta é convidado a entrar para deixar o recado)';
  if (o.testeAcabou) {
    await alertar(db, ownerId, {
      origem: 'sistema', unico: true, chave: `teste:fim:${mes}`, assunto: 'O teste grátis terminou e o assistente parou de responder',
      detalhe: `Agora ${ondeVai}. Escolha um plano em Plano para ele voltar a atender sozinho.`,
    });
  } else if (o.semIa) {
    await alertar(db, ownerId, {
      origem: 'sistema', unico: true, chave: `atend100:${mes}`, assunto: 'Os atendimentos do mês acabaram',
      detalhe: plan.id === 'trial'
        ? `O teste grátis inclui ${plan.atendimentos} atendimentos. Agora ${ondeVai}. Para o assistente voltar a responder, escolha um plano em Plano.`
        : `O plano ${plan.nome} inclui ${plan.atendimentos} atendimentos por mês. Até o mês virar, ${ondeVai}. Para o assistente voltar a responder, ${COBRANCA_EXTRA_PRONTA ? 'ligue o uso extra ou ' : ''}mude de plano em Plano.`,
    });
  } else if (usados + 1 >= Math.ceil(plan.atendimentos * 0.8) && usados < plan.atendimentos) {
    await alertar(db, ownerId, {
      origem: 'sistema', unico: true, chave: `atend80:${mes}`, assunto: 'Você já usou 80% dos atendimentos do mês',
      detalhe: `Foram ${usados + 1} de ${plan.atendimentos} atendimentos no plano ${plan.nome}. Quando acabar, ${ondeVai}${COBRANCA_EXTRA_PRONTA && plan.id !== 'trial' ? ', a não ser que o uso extra esteja ligado' : ''}. Veja em Plano.`,
    });
  }
}

/** Avisos da cota de mensagens ao dono (site e canais): aos 80% e quando acaba. */
export async function avisarCotaDeMensagens(
  db: SupabaseClient,
  ownerId: string,
  plan: Pick<Plan, 'id' | 'nome' | 'mensagens'>,
  usadas: number,
  acabou: boolean,
) {
  const mes = inicioDoMes().slice(0, 7);
  if (acabou) {
    await alertar(db, ownerId, {
      origem: 'sistema', unico: true, chave: `cota100:${mes}`, assunto: 'As mensagens do mês acabaram',
      detalhe: `O plano ${plan.nome} inclui ${plan.mensagens} mensagens de clientes por mês. Até o mês virar, as conversas novas vão para a equipe. Para continuar com o atendimento automático, ${plan.id === 'trial' ? 'escolha um plano em Plano' : `${COBRANCA_EXTRA_PRONTA ? 'ligue o uso extra ou ' : ''}mude de plano em Plano`}.`,
    });
  } else if (usadas >= Math.ceil(plan.mensagens * 0.8) && usadas <= plan.mensagens) {
    await alertar(db, ownerId, {
      origem: 'sistema', unico: true, chave: `cota80:${mes}`, assunto: 'Você já usou 80% das mensagens do mês',
      detalhe: `Foram ${usadas} de ${plan.mensagens} mensagens de clientes no plano ${plan.nome}. Quando acabar, a equipe passa a responder pelos chamados até o mês virar${COBRANCA_EXTRA_PRONTA && plan.id !== 'trial' ? ', a não ser que o uso extra esteja ligado' : ''}. Veja em Plano.`,
    });
  }
}

/** Motivo gravado na conversa que chegou com a cota esgotada (o painel não consegue mudar). */
/** Conversa que foi direto para a equipe porque o assistente está em modo aprendiz. */
export const MOTIVO_APRENDIZ = 'O assistente está aprendendo: a equipe atende e ele observa.';
export const MOTIVO_RECADO = 'Chegou com a cota do plano esgotada: o assistente não respondeu.';
/** Conversa que foi direto para a equipe porque o assistente está desligado naquele canal (ou no site). */
export const MOTIVO_DESLIGADO = 'O assistente está desligado neste canal: a equipe atende.';
/** O que o cliente lê quando o assistente está desligado e o dono não escreveu outro aviso. */
export const AVISO_DESLIGADO = 'Agora quem te atende é a nossa equipe. Já já alguém responde por aqui.';

/**
 * A equipe devolveu um recado para o assistente. Ele só responde se a conta
 * tiver como pagar esse atendimento (cota que voltou, crédito ou uso extra);
 * senão a conversa continua com a equipe. Gasta uma vez só por conversa.
 */
export async function recadoPodeSeguir(
  db: SupabaseClient,
  conversaId: string,
  p: PerfilExtra & { creditos_extra: number; trial_ends_at: string | null },
  plan: Plan,
): Promise<boolean> {
  let pode = false;
  if (!trialExpirado({ plan: p.plan as PlanId, trial_ends_at: p.trial_ends_at })) {
    const { atendimentos: mes } = await usoDoMes(db, p.id);
    pode = mes <= plan.atendimentos;
    if (!pode && p.creditos_extra > 0) pode = !!(await db.rpc('helpy_gastar_credito', { p_dono: p.id })).data;
    if (!pode) pode = await usarExtra(db, p, 'atendimento');
  }
  if (pode) await db.from('conversations').update({ motivo: 'Recado devolvido ao assistente pela equipe.' }).eq('id', conversaId);
  // sem como pagar: volta para a equipe como recado (com o motivo, senão a próxima mensagem passaria pela IA)
  else await db.from('conversations').update({ status: 'waiting', motivo: MOTIVO_RECADO }).eq('id', conversaId);
  return pode;
}
