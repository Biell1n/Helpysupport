# Helpy — andamento da reconstrução

Notas de trabalho para quem continuar o desenvolvimento.

## Decisões tomadas

- **Saímos do Hostinger Horizons.** Os plugins do editor visual e o export
  zipado foram removidos. O projeto passa a viver na raiz do repositório.
- **Segredo vazado:** o `.env.local` do export tinha a chave da OpenAI.
  Ela continua no histórico do Git — **revogue no painel da OpenAI**.
- **IA:** API da Anthropic. Builder (montar o assistente) em `claude-sonnet-5-5`;
  atendimento em `claude-haiku-4-5`. Troca por variável de ambiente
  (`HELPY_MODEL_BUILDER`, `HELPY_MODEL_ATENDIMENTO`).
- **Planos** (`supabase/functions/_shared/plans.ts`, espelhado em `src/lib/plans.js`):

  | Plano        | R$/mês (cheio) | Assistentes | Criador IA (msgs/mês) | Atendimentos/mês | Mensagens/mês | API/SQL | WhatsApp+Instagram |
  |--------------|---------------:|------------:|----------------------:|-----------------:|--------------:|:-------:|-------------------:|
  | Teste (7 d)  | 0              | 1           | 40                    | 25               | 400           | sim     | —                  |
  | Essencial    | 79 (97)        | 1           | 40                    | 200              | 4.000         | não     | —                  |
  | Profissional | 197 (247)      | 3           | 150                   | 600              | 9.000         | sim     | 2 contas           |
  | Business     | 497 (597)      | 10          | 300                   | 1.500            | 24.000        | sim     | 20 contas          |

  Link, QR code e Discord em todos. Canais: veja `docs/CANAIS.md`.

  Cota estourada → o atendente entra em modo "deixe seu recado" (abre
  chamado, custo zero de IA). Cada chamada de IA grava tokens e custo em
  `usage_events`.

- **Auth:** Supabase Auth nativo (e-mail/senha, Google, recuperação de
  senha). As funções `send-*` de código por e-mail do Horizons saem.

## Identidade visual

- Conceito: a **senha de atendimento** — o papelzinho numerado do balcão.
  Cada conversa ganha um número (Nº 0042) e os chamados aparecem como
  canhotos picotados.
- Direção atual (escolhida pelo dono a partir das referências "Jesko
  Jets" e "MetaLeaf"): céu claro. Azul de céu e branco, tinta
  azul-marinho `#0B1A2C`, azul forte `#2C5D8F`, azul de céu `#9DBBD8`.
  O amarelo `#FFCF33` fica só onde existe senha (logo, canhoto do
  chamado, "mais escolhido").
- Tipos: Archivo (a mesma da logo) — expandida 125% e peso 500 nos
  títulos, normal no texto; DM Mono em rótulos e números de senha.
  Botões em pílula, cartões brancos arredondados (14–28 px).
- Já testadas e descartadas pelo dono: tema escuro com Archivo grossa
  (cara de IA) e tema escuro com Bodoni fina (não combinou com o
  negócio).
- Landing: hero preso enquanto rola — título dividido em volta do
  vídeo, que abre de cartão até a tela inteira; pontos de destaque com
  linha; "24h" gigante ao fundo dos recursos; fontes de dados em volta
  da logo; planos com o do meio em azul-marinho. Rolagem suave (Lenis).
- Vídeo de demonstração: feito em HTML (`video/demo.html`, `demo.css`,
  `demo.js`) e gerado quadro a quadro com `node video/render.mjs`
  (Playwright + ffmpeg) em `public/videos/helpy-demo.{mp4,webm,jpg}`.
  Para mudar textos ou tempos, edite o HTML e rode o render de novo.
- Gráficos dos relatórios: cores validadas para fundo claro e
  daltonismo (`#B78D00` assistente / `#5889E6` equipe; rampa de azul
  forte no mapa de calor).

## Feito

- [x] Esquema do banco: `supabase/migrations/20261005000000_helpy_schema.sql`
- [x] `_shared/` (cors, db, ai, plans, schema do documento, agenda)
- [x] `assistant-builder-chat` reescrita com IA + ferramentas,
      aproveitando o builder v34 do Horizons (lido pelo conector do
      Supabase): núcleo universal, 8 modelos de negócio, catálogo sob
      medida, fila de assuntos sem repetição, filtro de "Consultar",
      oferta de levar a lista para uma tabela
- [x] `public-chat` + núcleo `_shared/atendimento.ts` (o ofício por
      modelo, qualificação pelo catálogo, tabelas, lacunas, encerrar,
      chamado, agenda, recado quando a cota acaba, modo teste do dono)
- [x] Bastidores (dez/2026), sem mudar o que o cliente vê:
  - testes automáticos (`supabase/functions/tests/`, 40 testes: planos,
    cobrança, cotas, alerta de erro) e testes no Postgres
    (`supabase/tests/banco/`: as migrações num banco limpo + cotas e
    travas); GitHub Actions roda lint, build e os dois a cada PR
    (`.github/workflows/verificar.yml`)
  - alerta de erro das funções (`_shared/vigia.ts`): erro 500 vira aviso
    no sino das contas internas (no máximo 1 por função por hora) e vai
    para o Sentry quando o segredo `SENTRY_DSN` existir
  - banco: índices nas chaves estrangeiras, índice repetido removido,
    regras de acesso de `assistants` e `agenda_config` juntadas
  - criador: transcrição de PDF/imagem guardada pelo hash do arquivo, por
    conta (`transcricoes`); o mesmo arquivo de novo não é lido outra vez.
    A cota do cliente não muda (a leitura nunca contou nela)
  - criador: tempo de cada etapa no log (`[tempo] {...}`: plano, trava,
    sessao, pendencias, arquivos, ia, rodadas, ferramentas, ia_final,
    gravar, total) e leituras independentes em paralelo
  - acessibilidade: nome para leitor de tela nos campos sem rótulo, número
    de chamados lido no menu, Home/End/Tab no menu "⋯", foco preso no
    vídeo do tutorial
- [x] Teste de ponta a ponta por nicho (dez/2026): 3 contas de QA no teste grátis
  (`profiles.conta_teste = true`, ficam fora de relatórios e cotas de clientes
  reais), montadas pelo criador como um dono comum (8 mensagens cada) e 30
  conversas pelo chat do site (18 como visitante, 12 pelo "Testar").
  - Clínica 9/10, pet shop 9/10, salão 8/10. Agenda e pedido gravados certos,
    nada inventado, regras e tentativas de quebrar regra respeitadas.
  - Resposta: mediana 6,7 s, 90% até 8,8 s. Custo: ~US$ 0,002 por conversa;
    montar um atendente ~US$ 0,17. Rodada inteira ~US$ 0,6.
  - Corrigido: limite de situação pessoal (gestante, criança, doença) não vira
    pergunta a quem não falou disso; pedir nome e contato com todas as letras
    ao abrir chamado; não dizer a hora atual sem motivo; publicar com as duas
    leituras da IA em paralelo; "pendencias" do criador em 2 idas ao banco.
- [~] Publicar sem depender do repositório público: Action pronta, falta o segredo (ver "Como publicar as funções").

- [~] Rodada de qualidade (dez/2026), parada às 04:58 UTC porque o crédito da Anthropic acabou
  (o aviso "A IA do Helpy parou" chegou certo no sino das contas internas):
  - Chamados de ponta a ponta OK: abre com nome e contato, fila, a IA segura a pessoa sem
    prometer prazo, dono assume e responde, cliente vê, IA fica quieta com humano, devolver,
    encerrar, avaliar e reabrir (volta para a fila). Depois de devolvido, a IA usa o que a
    equipe combinou (15% para ONG, conta certa).
  - Mais 4 ramos montados pelo criador (escola de inglês e buffet com venda inteligente, loja de
    roupas, delivery): listas, escada de negociação e teto gravados certos; publicar 17–20 s.
    As conversas de venda desses 4 ramos ficaram por fazer (sem crédito).
  - Custo: atendimento ~US$ 0,0012 por resposta (quase tudo do cache), criador ~US$ 0,019 por
    mensagem, publicar ~US$ 0,02. Sem corte possível sem trocar modelo ou esforço.

- [x] "Você está grávida?" no salão — causa raiz e correção na origem (dez/2026):
  - Causa: o manual do especialista (texto que a IA escreve ao publicar, `_shared/dossie.ts`)
    pedia "perguntas de diagnóstico" e listava como erro "não perguntar o histórico químico".
    O atendente passou a fazer triagem antes de falar de química e juntou isso com a regra da
    dona ("não fazemos química em gestante"). Nenhuma regra mandava perguntar de gravidez: foi
    o modelo generalizando uma contraindicação, empurrado pelo manual. Vale para qualquer ramo.
  - Correção: o gerador do manual só deixa perguntas sobre o pedido, nunca sobre a vida da
    pessoa (versão v6: o manual é reescrito na próxima publicação de cada assistente). E uma
    regra global no atendimento (ASSUNTO PESSOAL, vale com ou sem regras do dono e acima do
    manual): não perguntar saúde, gravidez, idade, peso, religião, renda etc. que a pessoa não
    trouxe. Exceções: o que a ficha manda conferir de todo mundo (vacina, documento) e o
    motivo da consulta em negócio de saúde.
  - Testes: `_shared/sensivel.ts` acusa pergunta sensível que o cliente não puxou (7 testes no
    CI, com as frases reais do salão) e `scripts/qa/perguntas-sensiveis.ts` conversa com
    atendentes de salão, clínica, estética, academia, pet shop e restaurante e passa cada
    resposta pelo detector. Rodar quando houver crédito na Anthropic.
- [ ] Agenda por profissional (aprovada): custo estimado e desprezível — com mais de uma
  agenda, ~200 tokens a mais na parte do prompt que fica em cache e ~40 nas ferramentas
  (~US$ 0,0001 por conversa, US$ 0,02–0,05 por mês num cliente de 200–500 conversas); com uma
  agenda só, nada muda. Banco: zero consultas a mais (a agenda do dia já sai numa consulta;
  passa a filtrar pela agenda). Limite proposto: Teste grátis 2, Essencial 2, Profissional 5,
  Business 15. Construção: `agenda_config` vira várias linhas por conta (nome, serviços, dias),
  `agendamentos.agenda_id`, `ver_horarios`/`agendar` com a agenda (ou "qualquer"), o criador
  monta as agendas, trava do limite no banco e a tela (menu das agendas com "+"). Fica para
  uma sessão nova (esta está no fim do contexto).

## Como publicar as funções

Hoje: depois do merge, deploy pelo MCP do Supabase com um `index.ts` de uma linha que
importa o código do commit do main em raw.githubusercontent.com (verify_jwt falso:
public-chat e pagamentos; verdadeiro: as outras). O Supabase junta o código na hora do
deploy (ESZip): a função no ar não depende mais do GitHub depois de publicada.

Repositório privado: o deploy do Supabase só importa de domínios da lista padrão do Deno
(deno.land, jsr.io, esm.sh, cdn.jsdelivr.net, raw e gist do GitHub). Tentado e recusado:
importar do próprio Supabase e do helpysupport.com. Então, com o repositório privado, o
caminho é a Action `.github/workflows/publicar-funcoes.yml` (Supabase CLI, `--use-api`),
que publica as 8 funções a cada push no main. Ela só age quando existir o segredo
`SUPABASE_ACCESS_TOKEN` no GitHub (token criado em supabase.com → Account → Access
Tokens); sem ele, não faz nada. Ordem segura: criar o segredo, rodar a Action uma vez à
mão e conferir, e só então deixar o repositório privado. Nada no ar quebra ao ficar privado.
As tabelas `codigo_*` e a função `codigo` (respondendo 410) sobraram da tentativa.

## Propostas (mudam o que o cliente vê; não foram feitas)

- IA sem crédito (ou fora do ar): hoje o chat responde "Não consegui responder agora. Pode mandar
  de novo?" e a pessoa tenta à toa. Melhor cair no modo recado: pedir nome e contato e avisar a
  equipe, como já acontece quando a cota do mês acaba.
- Aviso de chamado novo fora do painel (e-mail ou WhatsApp do dono): hoje só toca som e aviso do
  navegador com o painel aberto; com o painel fechado, o chamado espera sem ninguém saber.

- Agenda por profissional: hoje cada negócio tem uma agenda com N vagas por horário.
  Na clínica (3 profissionais) e no salão (cabelo e unhas) dois serviços de pessoas
  diferentes não podem ser marcados no mesmo horário com 1 vaga. Ter "quem atende"
  em cada serviço, com os dias de cada um.
- Conferência antes de publicar avisar serviço da agenda sem duração (a hidratação do
  salão ficou com 30 min padrão porque a dona não respondeu a pergunta do criador).
- Contraste (WCAG AA, texto pequeno precisa 4,5:1; borda de campo 3:1):
  claro — verde `--folha` 4,2:1 e vermelho `--brasa` 4,3:1 sobre `--papel`, `--tinta-3`
  4,4:1 e azul `--senha` 4,3:1 sobre `--papel-2`; borda `--linha-forte` 1,3–1,5:1.
  Escuro — azul `--senha` como texto 3,1–4,2:1 (onde não usa `--senha-texto`);
  borda `--linha-forte` 1,5–2:1. Botão principal (branco sobre azul) passa: 4,9 e 4,6.

## Falta

- [x] Frontend novo: landing com planos, auth, painel, builder (chat +
      formulário), atendimentos (fluxo de chamado com assumir/encerrar/
      reabrir), dados, agenda, plano, conta, chat público
- [x] README com passo a passo para rodar local e publicar
- [x] Supabase atual reformulado: tabelas antigas no esquema `legado`, esquema novo aplicado
      ("Assistent bot", hoje pausado, com 28 funções e tabelas antigas)

- [x] Relatórios (`/painel/relatorios`): conversas por dia, % resolvido
      sem a equipe, tempo até assumir, nota, horários de pico, perguntas
      sem resposta, motivos de chamado e **assuntos mais perguntados**
      (Haiku agrupa a primeira pergunta de cada conversa; guardado 6 h
      em `relatorio_assuntos`). SQL em `helpy_relatorio(dias, fuso)`.
- [x] Fontes de dados (`tabelas.fonte`): `manual`, `url` (CSV/Google
      Planilhas, copiado e atualizado a cada 6 h) e `api` (JSON ao vivo:
      Protheus REST, SAP OData, banco com API na frente). Importar .xlsx
      e .csv é feito no navegador. Endereços passam por bloqueio de rede
      interna (`_shared/fontes.ts`). Função `dados-e-relatorios`.

## Estado do Supabase (projeto "Assistent bot")

- Esquema novo aplicado; as 41 tabelas e 11 funções SQL do Horizons
  foram movidas para o esquema `legado` (nada foi apagado).
- As 8 funções deste repositório publicadas (public-chat, pagamentos,
  canais, conta, assistant-builder-chat, suporte, dados-e-relatorios,
  sql-server). A função `codigo` sobrou de uma tentativa e responde 410. As 27 funções antigas do Horizons respondem 410 e ninguém
  as chama; falta o dono apagar pelo painel (Edge Functions).
- Falta o dono configurar: segredo `ANTHROPIC_API_KEY`, URLs de
  redirecionamento do Auth e, se quiser, o provedor Google.

## Pendências para lançar (feitas junto com o dono)

- [ ] **Publicar o servidor do bot do Discord.** Hoje o bot roda só no PC do
      dono (o .bat de teste). No servidor (Oracle ou outro Linux):
      `sudo bash gateway/instalar-oracle.sh`. O serviço `helpy-gateway` já
      religa sozinho se cair (`Restart=always`) e se atualiza pelo timer.
      Depois de publicado, o vigia do banco (`helpy_vigiar_servicos`, a cada
      5 min pelo pg_cron) avisa a equipe Helpy no sino se ele parar.
- [ ] CNPJ e nota fiscal (NFS-e) nas mensalidades; conta Asaas da empresa
      (hoje a conta PF mostra o CPF na página de pagamento).
- [ ] Captcha também no servidor do Auth (Supabase → Authentication → Bot
      protection, com a chave secreta do Turnstile). Hoje só a tela tem.
- [ ] Proteção contra senhas vazadas no Auth (Authentication → Policies;
      plano Pro). A tela já confere, o servidor ainda não.
- [ ] Plano Pro do Supabase (backup diário e sem pausa por inatividade).
- [ ] Monitoramento: o alerta de erro no sino já funciona e o código já
      manda para o Sentry; falta criar o projeto no Sentry e gravar o
      segredo `SENTRY_DSN`, e ligar o UptimeRobot (site fora do ar).
- [x] Testes automáticos da parte de dinheiro e CI (lint + build + testes).
- [ ] Contrato de operador de dados (LGPD) para as empresas clientes.

Já resolvido: e-mails do Auth em português pelo domínio próprio
(`nao-responda@helpysupport.com`), assinatura recorrente pelo Asaas, cota
pelo contador do mês (`uso_mensal`), suporte para as empresas (`/ajuda` e
`/painel/suporte`).

## Próximos canais (estudo)

WhatsApp (Cloud API da Meta), Telegram e Discord entram como funções de
webhook que chamam o mesmo núcleo de atendimento do `public-chat`.
