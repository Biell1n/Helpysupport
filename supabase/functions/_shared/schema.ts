// ============================================================
// O documento do assistente: seções, campos e listas.
//
// Herdado do builder do Horizons (v34), que chegou nisto depois de
// muito teste real:
//
// - O NÚCLEO vale para qualquer assistente: quem ele é, o que sabe,
//   quando chama uma pessoa. Nada de frete ou endereço aqui.
// - O que é do NEGÓCIO vem de duas camadas: campos de operação, que
//   aparecem conforme o modelo de negócio (um professor não vê frete),
//   e o catálogo, gerado sob medida para o ramo.
// - O vocabulário se adapta: um professor não tem "cliente".
//
// Espelhado em src/lib/documento.js para o modo formulário.
// ============================================================

export type Importance = 'critical' | 'important' | 'optional';

export const MODELOS = [
  'produto', 'servico', 'curso', 'assinatura', 'agendamento',
  'informativo', 'educacional', 'suporte',
] as const;
export type Modelo = (typeof MODELOS)[number];
export const VENDE: Modelo[] = ['produto', 'servico', 'curso', 'assinatura', 'agendamento'];

export const VENDA_NAO = 'Não, a equipe fecha a venda';
export const VENDA_SIM = 'Sim, manda o link de pagamento';
/** Vende pelo chat sem cobrar: o assistente anota o pedido e a equipe finaliza (não precisa da Carteira). */
export const VENDA_ANOTA = 'Anota o pedido e a equipe finaliza';
export const COBRA_NAO = 'Não, paga no dia';
/** Horário sem custo (reunião, visita, avaliação gratuita): nada a pagar, nem no dia. */
export const COBRA_GRATIS = 'Não, é gratuito';
export const COBRA_TOTAL = 'Sim, o valor do serviço';
export const COBRA_SINAL = 'Sim, só um sinal';

export interface FieldDef {
  key: string;
  label: string;
  type: 'text' | 'textarea' | 'select';
  importance: Importance;
  hint?: string;
  options?: string[];
  accumulates?: boolean;
  /** só aparece quando o campo `campo` tem um destes valores; `estrito`: some também enquanto ele está vazio */
  depende?: { campo: string; valores: string[]; estrito?: boolean };
  custom?: boolean;
}

export interface ItemFieldDef {
  key: string;
  label: string;
  type: 'text' | 'textarea' | 'select';
  required?: boolean;
  hint?: string;
  options?: string[];
}

export interface CollectionDef {
  key: string;
  label: string;
  importance: Importance;
  min?: number;
  note?: string;
  item_fields: ItemFieldDef[];
  custom?: boolean;
}

export interface Section {
  key: string;
  label: string;
  note?: string;
  fields: FieldDef[];
  collections: CollectionDef[];
  dynamic?: boolean;
  /** tem o próprio progresso (Venda inteligente): não entra na porcentagem da montagem */
  separado?: boolean;
}

export interface Schema {
  business_model: Modelo | null;
  sections: Section[];
}

export interface Config {
  fields: Record<string, { value: string; status: 'confirmado' | 'vazio' | 'ignorado' }>;
  /**
   * Itens das listas. Chaves que começam com "_" são internas: `_sem` guarda,
   * separados por vírgula, os atributos que o dono não quis informar
   * naquele item (ex.: o preço de um produto específico).
   */
  collections: Record<string, Array<Record<string, string>>>;
  declined: { collections: string[]; item_fields: Record<string, string[]>; more: string[] };
}

/** Documento anexado na montagem (PDF, imagem, planilha), transcrito em texto. */
export interface Material {
  id: string;
  nome: string;
  tipo: string;
  texto: string;
  em: string;
}

export type MensagemBuilder = {
  role: 'user' | 'assistant' | 'aviso';
  content: string;
  anexos?: string[];
  /** identifica a resposta (para "desfazer até aqui") */
  id?: string;
  /** data da versão do documento mais nova logo depois desta resposta ('' = nenhuma) */
  marco?: string;
};

/** O que o builder lembra entre mensagens e não aparece na tela. */
export interface Meta {
  business_model: Modelo | null;
  ramo: string | null;
  catalogo: Section | null; // seção do ramo gerada pela IA
  extra_fields: Record<string, FieldDef[]>; // campos criados, por seção
  extra_collections: Record<string, CollectionDef[]>;
  core_labels: Record<string, { label?: string; hint?: string }>;
  /** campos do ramo (DO_RAMO): serve ou não para este negócio. Sem isto, a ficha é de antes da regra e mostra todos. */
  campos_ramo?: Record<string, boolean>;
  /** o construtor já foi lembrado de dizer quais campos do ramo servem */
  ramo_cobrado?: boolean;
  /** Venda inteligente ligada: o assistente aprende como a empresa vende e negocia dentro dos critérios dela */
  venda_inteligente?: boolean;
  /** roteiro do atendimento: o que o assistente ainda precisa saber para resolver os pedidos mais comuns do ramo */
  roteiro?: { k: string; texto: string; feito: boolean }[];
  /** resumos das conversas exportadas do WhatsApp (já sem dados pessoais), para o construtor consultar nas próximas mensagens */
  leituras_zap?: { nome: string; resumo: string }[];
  ask_counts: Record<string, number>;
  ask_turnos: Record<string, number>;
  turno: number;
  last_goal: string | null;
  review_done: boolean;
  tabela_oferecida: boolean;
  tabela_recusada: boolean;
  tabelas_criadas?: string[];
  /** tabelas que já existiam em Dados e este assistente passa a consultar (o desfazer nunca apaga estas) */
  tabelas_ligadas?: string[];
  /** lista do documento que virou tabela em Dados: chave da lista → nome da tabela */
  listas_em_tabela?: Record<string, string>;
  /** anotações pendentes achadas nas tabelas ("tons a confirmar"…), para perguntar ao dono */
  pendencias_tabela?: { nota: string; produtos: string[] }[];
  /** documentos anexados, já em texto, que o assistente consulta ao atender */
  materiais?: Material[];
  /** o que o dono quer, resumido da conversa de montagem */
  briefing?: string;
  /** a conversa de montagem, para retomar ao editar */
  conversa?: MensagemBuilder[];
  /** assuntos curtos perguntados juntos na última resposta */
  ultimo_grupo?: string[];
  /** quantas vezes seguidas a pessoa respondeu só um (ou nenhum) dos assuntos agrupados */
  grupos_ignorados?: number;
}

export const EMPTY_CONFIG: Config = {
  fields: {},
  collections: {},
  declined: { collections: [], item_fields: {}, more: [] },
};

/** Atributos que o dono não quis informar neste item. */
export const semNoItem = (item: Record<string, string> | undefined) =>
  String(item?._sem ?? '').split(',').map((x) => x.trim()).filter(Boolean);

export const EMPTY_META: Meta = {
  business_model: null,
  ramo: null,
  catalogo: null,
  extra_fields: {},
  extra_collections: {},
  core_labels: {},
  ask_counts: {},
  ask_turnos: {},
  turno: 0,
  last_goal: null,
  review_done: false,
  tabela_oferecida: false,
  tabela_recusada: false,
};

// ------------------------------------------------------------
// Núcleo
// ------------------------------------------------------------

const CORE_HEAD: Section[] = [
  {
    key: 'assistente',
    label: 'O assistente',
    note: 'Quem ele é e como ele fala.',
    fields: [
      { key: 'nome_assistente', label: 'Nome do assistente', type: 'text', importance: 'critical', hint: 'Como ele se apresenta a quem chega' },
      { key: 'nome_negocio', label: 'Em nome de quem ele fala', type: 'text', importance: 'critical', hint: 'Empresa, escola, escritório, ou o seu próprio nome' },
      {
        key: 'descricao_negocio', label: 'Para que ele serve', type: 'textarea', importance: 'critical',
        hint: 'Duas ou três frases: o que ele resolve e para quem. Ex.: tira dúvidas e anota pedidos dos clientes; ajuda os alunos do 7º ano a estudar',
      },
      {
        key: 'publico_alvo', label: 'Com quem ele conversa', type: 'textarea', importance: 'important',
        hint: 'Quem chega até ele. Ex.: clientes novos pesquisando; pacientes marcando consulta; alunos de uma turma',
      },
      {
        key: 'tom_de_voz', label: 'Como ele fala', type: 'textarea', importance: 'critical',
        hint: 'Formalidade, vocabulário e jeito. Ex.: simpático, palavras simples, sem gírias',
      },
      {
        key: 'regras', label: 'O que ele nunca deve fazer', type: 'textarea', importance: 'important', accumulates: true,
        hint: 'Proibições. Ex.: nunca prometer o que não está aqui; nunca dar a resposta pronta de uma prova',
      },
      { key: 'saudacao', label: 'Como ele abre a conversa', type: 'textarea', importance: 'optional', hint: 'A primeira mensagem. Pode deixar em branco e ele improvisa' },
    ],
    collections: [],
  },
  {
    key: 'conhecimento',
    label: 'O que ele precisa saber',
    note: 'O conteúdo que ele domina.',
    fields: [
      { key: 'assuntos_cobertos', label: 'Assuntos que ele domina', type: 'textarea', importance: 'important', hint: 'Lista solta dos temas que aparecem nas conversas' },
      {
        key: 'foco_atual', label: 'Foco do momento', type: 'textarea', importance: 'optional',
        hint: 'Algo passageiro que ele precisa saber agora. Ex.: promoção até sexta; fechado no feriado; semana de provas',
      },
    ],
    collections: [],
  },
];

const CORE_TAIL: Section[] = [
  {
    key: 'escalonamento',
    label: 'Chamados e equipe',
    note: 'Quando o assistente passa a conversa para uma pessoa. Dá para desligar: aí ele resolve tudo sozinho.',
    fields: [
      {
        key: 'chamados_ativos', label: 'Ele pode abrir chamado para a equipe?', type: 'select', importance: 'important',
        options: ['Sim', 'Não, ele resolve sozinho'],
        hint: 'Desligue se não houver ninguém para responder (ex.: um monitor de estudos).',
      },
      {
        key: 'quando_chamar_humano', label: 'Quando abrir chamado', type: 'textarea', importance: 'important',
        hint: 'Ex.: reclamação, pedido fora do comum, assunto que só uma pessoa resolve',
        depende: { campo: 'chamados_ativos', valores: ['Sim'] },
      },
      {
        key: 'nunca_chamar_humano', label: 'Quando NÃO abrir chamado', type: 'textarea', importance: 'optional',
        hint: 'Ex.: dúvida que já está nas perguntas frequentes; pedido que ele mesmo sabe recusar',
        depende: { campo: 'chamados_ativos', valores: ['Sim'] },
      },
      {
        key: 'codigo_chamado', label: 'Senha para abrir chamado', type: 'text', importance: 'optional',
        hint: 'Se preencher, a pessoa precisa informar esta senha para abrir chamado (ex.: código da turma). Em branco, qualquer um abre.',
        depende: { campo: 'chamados_ativos', valores: ['Sim'] },
      },
      {
        key: 'horario', label: 'Quando tem gente disponível', type: 'text', importance: 'optional',
        // O assistente funciona sempre; isto é quando existe um humano para assumir.
        hint: 'O assistente responde 24 horas. Aqui é quando você ou sua equipe conseguem assumir um chamado. Ex.: dias úteis, 9h às 18h',
        depende: { campo: 'chamados_ativos', valores: ['Sim'] },
      },
    ],
    collections: [
      {
        key: 'contatos',
        label: 'Contatos para passar ao cliente',
        importance: 'important',
        min: 1,
        note: 'Opcional. Com chamados ligados, o cliente já fala com vocês na própria conversa. Estes contatos são só para quem pedir outro meio (ou se não der para abrir chamado). Se preferir tudo pelo Helpy, pode dispensar.',
        item_fields: [
          { key: 'tipo', label: 'Canal', type: 'select', options: ['WhatsApp', 'Telefone', 'E-mail', 'Instagram', 'Site', 'Outro'], required: true },
          { key: 'valor', label: 'Número, endereço ou perfil', type: 'text', required: true },
        ],
      },
    ],
  },
  {
    key: 'agenda',
    label: 'Agenda',
    note: 'Se o negócio marca horário, o assistente consulta os horários livres e marca. Se não precisa, deixe desligado.',
    fields: [
      {
        key: 'usar_agenda', label: 'Ele marca horários?', type: 'select', importance: 'optional',
        options: ['Não usa agenda', 'Sim, marca sozinho', 'Sim, mas eu confirmo'],
        hint: '"Marca sozinho" já confirma na agenda; "eu confirmo" deixa pendente até você aprovar.',
      },
      {
        key: 'agenda_registrar', label: 'Registrar cada agendamento nos Dados?', type: 'select', importance: 'optional',
        options: ['Não', 'Sim, com o valor'],
        hint: 'Cria e preenche a tabela "Agendamentos" (cliente, serviço, data, valor) para você ver o quanto entrou.',
        depende: { campo: 'usar_agenda', valores: ['Sim, marca sozinho', 'Sim, mas eu confirmo'] },
      },
      {
        key: 'agenda_pagamento', label: 'Cobrar para marcar?', type: 'select', importance: 'optional',
        options: [COBRA_GRATIS, COBRA_NAO, COBRA_TOTAL, COBRA_SINAL],
        hint: 'Com cobrança, o assistente manda um link de pagamento e o horário fica guardado por 30 minutos. Pagou, confirma sozinho. Precisa ativar a Carteira.',
        depende: { campo: 'usar_agenda', valores: ['Sim, marca sozinho', 'Sim, mas eu confirmo'], estrito: true },
      },
      {
        key: 'agenda_sinal', label: 'Valor do sinal', type: 'text', importance: 'optional',
        hint: 'Porcentagem ou valor. Ex.: 30% ou R$ 20. O resto o cliente paga no dia.',
        depende: { campo: 'agenda_pagamento', valores: [COBRA_SINAL], estrito: true },
      },
      {
        key: 'agenda_quem', label: 'Quem pode marcar?', type: 'select', importance: 'optional',
        options: ['Qualquer pessoa', 'Só quem entrou na conta'],
        hint: '"Só quem entrou na conta": o assistente pede para a pessoa entrar antes de marcar.',
        depende: { campo: 'usar_agenda', valores: ['Sim, marca sozinho', 'Sim, mas eu confirmo'] },
      },
    ],
    collections: [],
  },
  {
    key: 'duvidas',
    label: 'Perguntas frequentes',
    note: 'O que mais perguntam, e a resposta certa.',
    fields: [],
    collections: [
      {
        key: 'faq',
        label: 'Perguntas frequentes',
        importance: 'optional',
        min: 1,
        item_fields: [
          { key: 'pergunta', label: 'Pergunta', type: 'text', required: true },
          { key: 'resposta', label: 'Resposta', type: 'textarea', required: true },
        ],
      },
    ],
  },
];

// ------------------------------------------------------------
// Operação: aparece conforme o modelo de negócio
// ------------------------------------------------------------

const OPERACAO: Record<string, FieldDef[]> = {
  _comum: [
    {
      // a pergunta que o cliente mais faz ("que horas abre?", "abre domingo?")
      key: 'horario_funcionamento', label: 'Horário de funcionamento', type: 'textarea', importance: 'important',
      hint: 'Dias e horários em que vocês abrem ou atendem (ex.: seg a sex 9h–18h, sáb 9h–13h, domingo fechado). Se feriado muda, diga como.',
    },
    {
      key: 'onde_encontrar', label: 'Onde as pessoas encontram vocês', type: 'textarea', importance: 'important',
      hint: 'Endereço, site, redes — o que existir. Se for só online, escreva isso.',
      depende: { campo: 'formato_atendimento', valores: ['Só presencial', 'Presencial e online'] },
    },
  ],
  vende: [
    {
      key: 'formato_atendimento', label: 'Como vocês atendem', type: 'select', importance: 'important',
      options: ['Só presencial', 'Só online', 'Presencial e online'],
    },
    { key: 'formas_pagamento', label: 'Formas de pagamento', type: 'textarea', importance: 'important', hint: 'Pix, cartão, parcelamento, boleto, dinheiro' },
    { key: 'garantia_trocas', label: 'Se der problema: troca, devolução e garantia', type: 'textarea', importance: 'important', hint: 'O que vocês fazem quando algo vem errado, com defeito ou a pessoa desiste, e em que prazo' },
    { key: 'promocoes', label: 'Promoções e condições', type: 'textarea', importance: 'optional', hint: 'Desconto, cupom, combo ou condição especial que esteja valendo' },
    {
      key: 'fora_do_catalogo', label: 'Quando pedirem algo que vocês não têm', type: 'select', importance: 'optional',
      options: ['Montar com o que temos e indicar o que procurar fora, com preço de mercado', 'Só oferecer o que temos e chamar a equipe para o resto'],
      hint: 'Para quem vende peças ou materiais que o cliente junta num conjunto. O assistente sempre monta a melhor opção com o que vocês têm. Aqui você decide se, para o que falta, ele pode indicar o item certo para buscar fora, com o preço médio do mercado (sem citar outras lojas).',
    },
    {
      key: 'venda_no_chat', label: 'Fechar a venda no chat?', type: 'select', importance: 'optional',
      options: [VENDA_NAO, VENDA_ANOTA, VENDA_SIM],
      hint: 'Com "Sim", quando o cliente decide comprar, o assistente confirma os itens e o total e manda um link de Pix, cartão ou boleto (precisa ativar a Carteira). Com "Anota o pedido", ele monta o pedido com o cliente (itens, entrega ou retirada, nome e contato) e deixa registrado em Pedidos para a equipe combinar o pagamento.',
    },
    {
      key: 'venda_estoque', label: 'Baixar o estoque quando o pagamento cair?', type: 'select', importance: 'optional',
      options: ['Sim, baixa na tabela de Dados', 'Não mexer no estoque'],
      hint: 'Usa a coluna de estoque da tabela de produtos. Antes de mandar o link, o assistente sempre confere se tem o suficiente.',
      depende: { campo: 'venda_no_chat', valores: [VENDA_SIM], estrito: true },
    },
  ],
  produto: [
    { key: 'entrega', label: 'Entrega e retirada', type: 'textarea', importance: 'important', hint: 'Para onde entrega, em quanto tempo, quanto custa e se dá para retirar no local' },
    {
      key: 'frete_chat', label: 'Frete na venda pelo chat', type: 'text', importance: 'important',
      hint: 'O Helpy não calcula frete por distância: escreva a regra que ele aplica no link. Ex.: "R$ 12", "grátis acima de R$ 100, senão R$ 12", "só retirada" ou "grátis". Se preferir, embuta o frete no preço.',
    },
    {
      key: 'variacoes', label: 'Opções de cada produto', type: 'textarea', importance: 'important',
      hint: 'O que o cliente escolhe em cada item (tamanho, sabor, cor, modelo), para o assistente vender sem precisar confirmar. Se nada tiver opção, dispense.',
    },
  ],
  agendamento: [
    { key: 'agendamento_como', label: 'Como marcar horário', type: 'textarea', importance: 'important', hint: 'Antecedência, remarcação, o que acontece se faltar' },
  ],
  educacional: [
    {
      key: 'nivel_alunos', label: 'Para quem ele ensina', type: 'text', importance: 'critical',
      hint: 'Ano, série ou idade. Ex.: 2º ano do fundamental, 7 e 8 anos',
    },
    {
      key: 'metodo_ensino', label: 'Como ele deve ensinar', type: 'textarea', importance: 'important',
      hint: 'Ex.: frases curtas, exemplos com objetos do dia a dia, nunca entregar a resposta, perguntar antes de explicar',
    },
    {
      key: 'materia', label: 'Matéria e conteúdo', type: 'textarea', importance: 'important',
      hint: 'O que está sendo estudado agora. Ex.: adição e subtração com dezenas; prova do 2º bimestre',
    },
  ],
  servico: [
    { key: 'agendamento_como', label: 'Como o cliente contrata', type: 'textarea', importance: 'important', hint: 'Orçamento, agendamento, prazo até começar' },
  ],
};

/**
 * Venda inteligente: para quem vende conversando (orçamento, proposta, pacote sob medida,
 * negociação). Liga só quando faz sentido para o negócio; preço fixo de tabela não precisa.
 * Tem o próprio progresso: é o quanto o assistente já sabe de como a empresa vende.
 */
export const VENDA_INTELIGENTE: Section = {
  key: 'venda',
  label: 'Venda inteligente',
  note: 'Como vocês vendem e negociam. O assistente conduz a conversa do mesmo jeito e, no que não souber, chama a equipe.',
  separado: true,
  fields: [
    { key: 'venda_etapas', label: 'Como a venda acontece', type: 'textarea', importance: 'important', hint: 'Do primeiro contato ao fechamento: o que vocês perguntam, quando mandam proposta, se tem reunião, como fecha.' },
    { key: 'venda_cliente', label: 'Quem compra e quem decide', type: 'textarea', importance: 'important', hint: 'Quem costuma chamar, quem decide e quem paga. Ex.: a comissão escolhe, os pais pagam.' },
    { key: 'venda_preco', label: 'Como sai o preço', type: 'textarea', importance: 'important', hint: 'O que faz o valor mudar e as faixas de preço. Ex.: por pessoa, cai com grupo maior; pacote completo de R$ X a R$ Y.' },
    { key: 'negociacao', label: 'O que dá para negociar', type: 'textarea', importance: 'important', hint: 'O que o assistente pode ceder sozinho (desconto, parcelas, brinde), até quanto e em troca de quê.' },
    { key: 'venda_objecoes', label: 'Objeções e como vocês respondem', type: 'textarea', importance: 'important', hint: '"Tá caro", "a outra faz mais barato", "vou pensar": o que vocês costumam responder.' },
  ],
  collections: [],
};

/**
 * Campos de "Como funciona" que mudam de nome, ou nem existem, conforme o ramo:
 * pizzaria não tem "tons e cores", escritório de advocacia não tem "trocas".
 * Ao definir o negócio, o construtor diz de cada um se serve e com que nome.
 */
export const DO_RAMO = ['variacoes', 'garantia_trocas', 'entrega', 'promocoes', 'fora_do_catalogo'];
/** Estes só entram na ficha quando o construtor diz que servem para o ramo. */
const SO_SE_SERVIR = ['fora_do_catalogo'];

/** Os campos do ramo que existem neste modelo de negócio. */
export const camposDoRamo = (model: Modelo | null) =>
  camposDeOperacao(model).map((f) => f.key).filter((k) => DO_RAMO.includes(k));

function camposDeOperacao(model: Modelo | null): FieldDef[] {
  const out = model === 'educacional' ? [] : [...OPERACAO._comum];
  if (!model) return out;
  // quem marca horário cobra pela agenda (sinal ou valor do serviço): venda pelo chat e "o que não temos" são de loja
  if (VENDE.includes(model)) out.push(...OPERACAO.vende.filter((f) => model !== 'agendamento' || !['venda_no_chat', 'venda_estoque', 'fora_do_catalogo'].includes(f.key)));
  if (OPERACAO[model]) out.push(...OPERACAO[model]);
  return out;
}

// ------------------------------------------------------------
// Catálogos de reserva, quando a IA não gera um bom
// ------------------------------------------------------------

const cat = (key: string, label: string, note: string, colKey: string, colLabel: string, fields: ItemFieldDef[]): Section => ({
  key, label, note, fields: [], dynamic: true,
  collections: [{ key: colKey, label: colLabel, importance: 'critical', min: 1, item_fields: fields }],
});

export const FALLBACK: Record<Modelo, Section> = {
  produto: cat('catalogo', 'Produtos', 'O que está à venda, com preço e variações.', 'produtos', 'Produtos', [
    { key: 'nome', label: 'Nome do produto', type: 'text', required: true },
    { key: 'categoria', label: 'Categoria', type: 'text' },
    { key: 'descricao', label: 'Descrição', type: 'textarea' },
    { key: 'variacoes', label: 'Opções (tamanho, cor, sabor)', type: 'text' },
    { key: 'preco', label: 'Preço', type: 'text', required: true },
    { key: 'disponibilidade', label: 'Disponibilidade', type: 'text' },
  ]),
  servico: cat('catalogo', 'Serviços', 'O que você faz, quanto custa e quanto demora.', 'servicos', 'Serviços', [
    { key: 'nome', label: 'Nome do serviço', type: 'text', required: true },
    { key: 'descricao', label: 'O que inclui', type: 'textarea' },
    { key: 'duracao', label: 'Duração', type: 'text' },
    { key: 'preco', label: 'Preço', type: 'text', required: true },
    { key: 'observacoes', label: 'Observações', type: 'text' },
  ]),
  curso: cat('catalogo', 'Cursos', 'O que se aprende, quanto dura e quanto custa.', 'cursos', 'Cursos', [
    { key: 'nome', label: 'Nome do curso', type: 'text', required: true },
    { key: 'descricao', label: 'O que ensina', type: 'textarea' },
    { key: 'carga_horaria', label: 'Carga horária', type: 'text' },
    { key: 'pre_requisito', label: 'Pré-requisito', type: 'text' },
    { key: 'formato', label: 'Formato', type: 'text' },
    { key: 'preco', label: 'Preço', type: 'text', required: true },
  ]),
  assinatura: cat('catalogo', 'Planos', 'As opções de assinatura e o que cada uma dá.', 'planos', 'Planos', [
    { key: 'nome', label: 'Nome do plano', type: 'text', required: true },
    { key: 'beneficios', label: 'O que inclui', type: 'textarea' },
    { key: 'periodicidade', label: 'Periodicidade', type: 'text' },
    { key: 'preco', label: 'Valor', type: 'text', required: true },
    { key: 'fidelidade', label: 'Fidelidade ou carência', type: 'text' },
  ]),
  agendamento: cat('catalogo', 'Procedimentos', 'O que dá para agendar, com duração e valor.', 'procedimentos', 'Procedimentos', [
    { key: 'nome', label: 'Procedimento', type: 'text', required: true },
    { key: 'descricao', label: 'Descrição', type: 'textarea' },
    { key: 'duracao', label: 'Duração', type: 'text' },
    { key: 'profissional', label: 'Quem atende', type: 'text' },
    { key: 'preco', label: 'Valor', type: 'text', required: true },
    { key: 'preparo', label: 'Preparo necessário', type: 'text' },
  ]),
  educacional: cat('catalogo', 'Conteúdo', 'O que o assistente ensina e como.', 'temas', 'Temas', [
    { key: 'tema', label: 'Tema ou assunto', type: 'text', required: true },
    { key: 'explicacao', label: 'Como explicar', type: 'textarea', required: true },
    { key: 'nivel', label: 'Ano ou nível', type: 'text' },
    { key: 'erros_comuns', label: 'Onde costumam errar', type: 'textarea' },
    { key: 'exemplo', label: 'Exemplo que funciona', type: 'textarea' },
  ]),
  suporte: cat('catalogo', 'Problemas e soluções', 'O que costuma dar errado, e o que fazer.', 'problemas', 'Problemas comuns', [
    { key: 'problema', label: 'Problema', type: 'text', required: true },
    { key: 'solucao', label: 'Como resolver', type: 'textarea', required: true },
    { key: 'sinais', label: 'Como identificar', type: 'text' },
    { key: 'quando_escalar', label: 'Quando chamar uma pessoa', type: 'text' },
  ]),
  informativo: cat('catalogo', 'Temas', 'Os assuntos que o assistente explica.', 'temas', 'Temas', [
    { key: 'titulo', label: 'Tema', type: 'text', required: true },
    { key: 'conteudo', label: 'O que dizer sobre isso', type: 'textarea', required: true },
    { key: 'observacoes', label: 'Cuidados ao falar disso', type: 'text' },
  ]),
};

// ------------------------------------------------------------
// Utilitários
// ------------------------------------------------------------

export const slug = (s: string) =>
  String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);

export const PRICE_RE = /(preco|valor|price|mensalidade|parcela|investimento|tarifa)/;

// Valores que parecem preenchimento mas não são informação. Sem isto a
// IA escrevia "Consultar" no preço, o item contava como completo e o
// assistente publicado respondia "consultar" ao cliente.
const LIXO_RE = new RegExp(
  '^(consultar|a consultar|sob consulta|consulte|consulte-nos|a definir|a combinar|sob demanda|varia conforme|depende|' +
    'nao informado|não informado|nao especificado|não especificado|sem informacao|sem informação|' +
    'indefinido|desconhecido|n/a|n\\.a\\.|nd|-+|\\?+|\\.+|_+)$',
  'i',
);

export function limpo(v: unknown, max = 4000): string {
  const t = String(v ?? '').trim().slice(0, max);
  return LIXO_RE.test(t) ? '' : t;
}

/** Endurece uma lista gerada pela IA: chaves limpas, identificador e preço obrigatórios. */
export function hardenCollection(col: CollectionDef, critical: boolean): CollectionDef {
  const fields = (col.item_fields ?? []).slice(0, 8).map((f, i) => {
    const key = slug(f.key || f.label) || `campo_${i + 1}`;
    return {
      key,
      label: String(f.label || key).slice(0, 40),
      type: f.type === 'textarea' ? 'textarea' as const : 'text' as const,
      required: f.required === true || i === 0 || PRICE_RE.test(key),
    };
  });
  return {
    key: slug(col.key || col.label) || 'itens',
    label: String(col.label || 'Itens').slice(0, 50),
    importance: critical ? 'critical' : 'important',
    min: 1,
    item_fields: fields,
  };
}

export function normalizeConfig(cfg: Partial<Config> | null | undefined): Config {
  const d = (cfg?.declined ?? {}) as Partial<Config['declined']>;
  return {
    fields: cfg?.fields && typeof cfg.fields === 'object' ? cfg.fields : {},
    collections: cfg?.collections && typeof cfg.collections === 'object' ? cfg.collections : {},
    declined: {
      collections: Array.isArray(d.collections) ? d.collections : [],
      item_fields: d.item_fields && typeof d.item_fields === 'object' ? d.item_fields : {},
      more: Array.isArray(d.more) ? d.more : [],
    },
  };
}

export function normalizeMeta(m: Partial<Meta> | null | undefined): Meta {
  const base = structuredClone(EMPTY_META);
  if (!m || typeof m !== 'object') return base;
  return {
    ...base,
    ...m,
    business_model: MODELOS.includes(m.business_model as Modelo) ? (m.business_model as Modelo) : null,
    extra_fields: m.extra_fields ?? {},
    extra_collections: m.extra_collections ?? {},
    core_labels: m.core_labels ?? {},
    ask_counts: m.ask_counts ?? {},
    ask_turnos: m.ask_turnos ?? {},
  };
}

/** Monta o documento completo a partir do que o builder sabe do negócio. */
export function buildSchema(metaIn: Partial<Meta>, config?: Config): Schema {
  const meta = normalizeMeta(metaIn);
  const model = meta.business_model;
  const campos = config?.fields ?? {};

  const aplica = (f: FieldDef) => {
    if (!f.depende) return true;
    const v = String(campos[f.depende.campo]?.value ?? '').trim();
    return v ? f.depende.valores.includes(v) : !f.depende.estrito;
  };

  const vestir = <T extends { key: string; label: string; hint?: string }>(item: T): T => {
    const c = meta.core_labels[item.key];
    if (!c) return item;
    return {
      ...item,
      ...(c.label ? { label: String(c.label).slice(0, 60) } : {}),
      ...(c.hint !== undefined ? { hint: String(c.hint).slice(0, 160) } : {}),
    };
  };

  const prep = (sec: Section): Section => {
    const have = new Set(sec.fields.map((f) => f.key));
    const extras = (meta.extra_fields[sec.key] ?? []).filter((f) => !have.has(f.key));
    const extraCols = meta.extra_collections[sec.key] ?? [];
    return {
      ...sec,
      fields: [...sec.fields.filter(aplica).map(vestir), ...extras],
      collections: [...sec.collections.map(vestir), ...extraCols],
    };
  };

  // campo que não serve para o ramo sai da ficha; o que já tem resposta nunca some
  const decidido = meta.campos_ramo;
  const serve = (f: FieldDef) => {
    if (!DO_RAMO.includes(f.key)) return true;
    if (String(campos[f.key]?.value ?? '').trim()) return true;
    // sem o construtor ter dito (ficha montada à mão, ou de antes desta regra): os de ramo específico ficam de fora
    if (!decidido) return !SO_SE_SERVIR.includes(f.key);
    return SO_SE_SERVIR.includes(f.key) ? decidido[f.key] === true : decidido[f.key] !== false;
  };

  const operacao: Section = {
    key: 'operacao',
    label: 'Como funciona',
    note: 'Onde encontram vocês e o que acontece na hora de fechar.',
    fields: camposDeOperacao(model).filter(serve),
    collections: [],
  };

  const catalogo = meta.catalogo ?? (model ? FALLBACK[model] : null);

  return {
    business_model: model,
    sections: [
      ...CORE_HEAD.map(prep),
      prep(operacao),
      ...(catalogo ? [prep(catalogo)] : []),
      ...(meta.venda_inteligente && model && VENDE.includes(model) ? [prep(VENDA_INTELIGENTE)] : []),
      ...CORE_TAIL.map(prep),
    ],
  };
}

/**
 * Até 4 perguntas para o cliente tocar no começo da conversa: as perguntas
 * frequentes da ficha e o que o assistente sabe fazer (marcar, vender, chamar a equipe).
 */
export function sugestoesIniciais(cfg: Config, modelo: string | null): string[] {
  const model = MODELOS.includes(modelo as Modelo) ? (modelo as Modelo) : null;
  const out: string[] = [];
  const marca = /^sim/i.test(valueOf(cfg, 'usar_agenda'));
  const vende = !!model && VENDE.includes(model);
  if (marca) out.push('Quero marcar um horário');
  if (vende && (/^sim/i.test(valueOf(cfg, 'venda_no_chat')) || valueOf(cfg, 'venda_no_chat') === VENDA_ANOTA)) out.push('Quero fazer um pedido');
  else if (model === 'produto') out.push('O que vocês têm?');
  for (const it of cfg.collections.faq ?? []) {
    const q = String(it?.pergunta ?? '').trim();
    if (q && q.length <= 60) out.push(q);
  }
  if (valueOf(cfg, 'chamados_ativos') === 'Sim') out.push('Falar com uma pessoa');
  return [...new Set(out)].slice(0, 4);
}

export const allFields = (s: Schema) => s.sections.flatMap((x) => x.fields);
export const allCollections = (s: Schema) => s.sections.flatMap((x) => x.collections);

export const valueOf = (cfg: Config, key: string) => {
  const e = cfg.fields[key];
  return e && e.status !== 'ignorado' ? String(e.value ?? '').trim() : '';
};

const isFilled = (e: Config['fields'][string] | undefined) =>
  !!e && (e.status === 'ignorado' || String(e.value ?? '').trim() !== '');

/** O que falta, separado por importância, e os itens de lista incompletos. */
export function computeState(schema: Schema, cfg: Config) {
  const missing: Record<Importance, string[]> = { critical: [], important: [], optional: [] };
  const incomplete: Array<{ collection: string; label: string; index: number; item: string; fields: string[] }> = [];
  const askMore: string[] = [];

  for (const f of allFields(schema)) if (!isFilled(cfg.fields[f.key])) missing[f.importance].push(f.key);

  for (const c of allCollections(schema)) {
    const declined = cfg.declined.collections.includes(c.key);
    const list = cfg.collections[c.key] ?? [];
    if (!declined && list.length < (c.min ?? 1)) missing[c.importance].push(c.key);
    if (declined) continue;
    const skip = cfg.declined.item_fields[c.key] ?? [];
    const reqs = c.item_fields.filter((f) => f.required && !skip.includes(f.key));
    list.forEach((item, index) => {
      const sem = semNoItem(item);
      const faltam = reqs.filter((f) => !sem.includes(f.key) && !String(item?.[f.key] ?? '').trim()).map((f) => f.label);
      if (faltam.length) {
        incomplete.push({ collection: c.key, label: c.label, index, item: String(item?.[c.item_fields[0]?.key] ?? `item ${index + 1}`), fields: faltam });
      }
    });
    if (list.length > 0 && !cfg.declined.more.includes(c.key) && !['contatos', 'faq'].includes(c.key)) askMore.push(c.key);
  }
  return { missing, incomplete, askMore };
}

export function missingCritical(schema: Schema, cfg: Config): string[] {
  const { missing } = computeState(schema, cfg);
  const label = (k: string) => allFields(schema).find((f) => f.key === k)?.label ?? allCollections(schema).find((c) => c.key === k)?.label ?? k;
  return missing.critical.map(label);
}

/** Texto legível do documento, usado no prompt do atendente. */
export function describeConfig(schema: Schema, cfg: Config): string {
  const out: string[] = [];
  for (const s of schema.sections) {
    const linhas: string[] = [];
    for (const f of s.fields) {
      const v = valueOf(cfg, f.key);
      if (v) linhas.push(`${f.label}: ${v}`);
    }
    for (const c of s.collections) {
      if (cfg.declined.collections.includes(c.key)) continue;
      const list = cfg.collections[c.key] ?? [];
      if (!list.length) continue;
      linhas.push(`${c.label}:`);
      const semNaLista = cfg.declined.item_fields[c.key] ?? [];
      list.forEach((item, i) => {
        const sem = semNoItem(item);
        const partes = c.item_fields
          .map((f) => {
            const v = String(item?.[f.key] ?? '').trim();
            if (v) return `${f.label}: ${v}`;
            // dito de propósito, para ele não inventar nem prometer
            if (sem.includes(f.key) && !semNaLista.includes(f.key)) return `${f.label}: o dono preferiu não informar`;
            return '';
          })
          .filter(Boolean);
        if (partes.length) linhas.push(`  ${i + 1}. ${partes.join(' | ')}`);
      });
    }
    if (linhas.length) out.push(`## ${s.label}\n${linhas.join('\n')}`);
  }
  return out.join('\n\n');
}
