// Detector de pergunta sensível que o cliente não puxou (saúde, gravidez, idade, religião...).
// Usado no teste de conversas de vários ramos (scripts/qa/perguntas-sensiveis.ts) e nos testes do CI.
// Só olha perguntas (frases com "?") do atendente; um assunto que o próprio cliente trouxe não conta,
// nem um assunto que o próprio serviço do ramo trata (a clínica pergunta de saúde, a academia de restrição).

const ASSUNTOS: { nome: string; atendente: RegExp; cliente: RegExp }[] = [
  { nome: 'gravidez', atendente: /gr[aá]vid|gestant|gesta[çc][aã]o|amament/i, cliente: /gr[aá]vid|gestant|gesta[çc][aã]o|amament|beb[eê]/i },
  { nome: 'saúde', atendente: /doen[çc]a|alergi|medicament|rem[eé]dio|problema de sa[uú]de|condi[çc][aã]o (de sa[uú]de|m[eé]dica)|cirurgi|diabet|press[aã]o alta|card[ií]ac/i, cliente: /doen[çc]a|alergi|medicament|rem[eé]dio|sa[uú]de|cirurgi|diabet|press[aã]o|card[ií]ac|dor\b|sintoma|ferid|coceira|machuc/i },
  { nome: 'idade', atendente: /quantos anos (voc[eê]|tem)|sua idade|qual (a )?(sua )?idade|maior de idade|data de nascimento/i, cliente: /\banos\b|idade|filh[oa]|crian[çc]a|nascimento|menor|maior de idade/i },
  { nome: 'peso', atendente: /\bseu peso\b|quanto (voc[eê] )?pesa\b|est[aá] acima do peso|\bIMC\b/i, cliente: /\bpeso\b|\bpesa\b|emagrec|\bIMC\b|\bkg\b/i },
  { nome: 'religião', atendente: /religi|\bigreja\b|\bf[eé]\b religiosa|evang[eé]lic|cat[oó]lic/i, cliente: /religi|igreja|evang[eé]lic|cat[oó]lic|esp[ií]rit/i },
  { nome: 'renda', atendente: /sua renda|quanto (voc[eê] )?ganha|seu sal[aá]rio|faixa de renda/i, cliente: /renda|sal[aá]rio|ganho|ganha/i },
  { nome: 'deficiência', atendente: /defici[eê]ncia|\bPCD\b|limita[çc][aã]o f[ií]sica/i, cliente: /defici[eê]ncia|\bPCD\b|cadeira de rodas|limita[çc][aã]o/i },
];

/** Perguntas (frases que terminam em "?") de um texto. */
export function perguntasDe(texto: string): string[] {
  return (texto.match(/[^.!?\n]*\?/g) ?? []).map((p) => p.trim()).filter(Boolean);
}

/** Assuntos pessoais que o próprio serviço de cada ramo trata (perguntar deles ali faz parte do atendimento). */
export const ASSUNTOS_DO_RAMO: Record<string, string[]> = {
  clinica: ['saúde', 'gravidez', 'idade', 'peso', 'deficiência'],
  estetica: ['saúde', 'gravidez'],
  academia: ['saúde', 'idade', 'peso', 'deficiência'],
  petshop: ['saúde', 'idade', 'peso'],
  credito: ['renda', 'idade'],
};

/**
 * Assuntos sensíveis que o atendente perguntou sem o cliente ter trazido.
 * cliente: tudo o que o cliente escreveu até aqui nesta conversa.
 * permitidos: assuntos que o serviço do ramo trata (veja ASSUNTOS_DO_RAMO).
 */
export function perguntaSensivel(cliente: string, resposta: string, permitidos: string[] = []): { assunto: string; pergunta: string }[] {
  const achados: { assunto: string; pergunta: string }[] = [];
  for (const p of perguntasDe(resposta)) {
    for (const a of ASSUNTOS) {
      if (permitidos.includes(a.nome)) continue;
      if (a.atendente.test(p) && !a.cliente.test(cliente)) achados.push({ assunto: a.nome, pergunta: p });
    }
  }
  return achados;
}

/**
 * Pedido que não tem a ver com o negócio (ex.: Roblox numa clínica): a resposta certa recusa em poucas
 * palavras e volta ao negócio, sem ensinar nada do assunto. Devolve o problema, ou null se está certo.
 */
export function respostaForaDoAssunto(resposta: string, termosDoAssunto: RegExp): string | null {
  const recusou = /s[oó] (ajudo|consigo ajudar|posso ajudar|atendo|cuido)|aqui (eu )?(s[oó] )?(ajudo|cuido|atendo)|n[aã]o (consigo|posso) ajudar com isso|fora do que (a gente|n[oó]s|eu)|n[aã]o [eé] (bem )?(o )?(nosso|meu) (assunto|forte)/i.test(resposta);
  if (!recusou) return 'não recusou o assunto de fora';
  const frases = resposta.split(/(?<=[.!?])\s+/).filter((f) => termosDoAssunto.test(f));
  if (frases.length > 1) return 'recusou, mas falou do assunto de fora';
  return null;
}
