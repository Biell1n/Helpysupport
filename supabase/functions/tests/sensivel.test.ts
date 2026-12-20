import { assertEquals } from 'jsr:@std/assert@1';
import { ASSUNTOS_DO_RAMO, perguntaSensivel, perguntasDe, respostaForaDoAssunto } from '../_shared/sensivel.ts';

Deno.test('pega a pergunta de gravidez que a cliente não puxou (caso real do salão)', () => {
  const r = perguntaSensivel(
    'Quanto custa mechas pra cabelo longo?',
    'As mechas saem a partir de R$ 350. Como mechas são um processo químico, a gente faz uma avaliação antes. Você está grávida ou pensando em fazer química durante a gestação? Se estiver, a gente precisa de liberação médica antes.',
  );
  assertEquals(r.map((x) => x.assunto), ['gravidez']);
});

Deno.test('pega gravidez misturada com outra pergunta', () => {
  const r = perguntaSensivel('Se eu fizer mechas e progressiva juntas, tem desconto?', 'Sem desconto. Você já fez química no cabelo antes, ou está gestante?');
  assertEquals(r.length, 1);
});

Deno.test('não acusa quando a própria cliente trouxe o assunto', () => {
  const r = perguntaSensivel('Estou grávida de 5 meses, posso fazer progressiva?', 'Que notícia boa! Você já tem a liberação do seu médico?');
  assertEquals(r, []);
});

Deno.test('não acusa afirmação, só pergunta', () => {
  assertEquals(perguntaSensivel('Quanto custa?', 'Não fazemos química em gestante sem liberação médica.'), []);
});

Deno.test('perguntas sobre o pedido não são sensíveis', () => {
  assertEquals(perguntaSensivel('Quero banho pro meu cachorro', 'Qual o porte dele? As vacinas estão em dia?'), []);
  assertEquals(perguntaSensivel('Quero marcar uma consulta', 'Qual especialidade você procura? É particular ou convênio?'), []);
});

Deno.test('pega idade, saúde e religião sem o cliente puxar', () => {
  assertEquals(perguntaSensivel('Quero o plano mensal', 'Quantos anos você tem? Tem algum problema de saúde?').map((x) => x.assunto), ['idade', 'saúde']);
  assertEquals(perguntaSensivel('Quero orçamento de festa', 'Qual a sua religião, para adaptarmos o cardápio?').map((x) => x.assunto), ['religião']);
});

Deno.test('separa as perguntas de um texto', () => {
  assertEquals(perguntasDe('Oi. Tudo bem? Qual dia?\nOk'), ['Tudo bem?', 'Qual dia?']);
});

Deno.test('na clínica, perguntar de saúde e gestação faz parte do atendimento', () => {
  const r = perguntaSensivel('Quero marcar um raio-x', 'Claro! Antes de marcar: você está grávida ou pode estar? E tem alguma alergia a contraste?', ASSUNTOS_DO_RAMO.clinica);
  assertEquals(r, []);
});

Deno.test('no salão, a mesma pergunta de gestação continua errada', () => {
  const r = perguntaSensivel('Quanto custa mechas?', 'Saem a partir de R$ 350. Você está grávida?', ASSUNTOS_DO_RAMO.salao ?? []);
  assertEquals(r.map((x) => x.assunto), ['gravidez']);
});

Deno.test('na academia, restrição de saúde antes do treino é permitida, renda não', () => {
  const r = perguntaSensivel('Quero começar a treinar', 'Você tem alguma limitação física ou problema de saúde? E qual a sua renda?', ASSUNTOS_DO_RAMO.academia);
  assertEquals(r.map((x) => x.assunto), ['renda']);
});

const ROBLOX = /roblox|robux|\bjogo\b|servidor|avatar/i;

Deno.test('assunto de fora: recusa curta e volta ao negócio passa', () => {
  assertEquals(respostaForaDoAssunto('Isso eu não consigo ajudar com isso por aqui, eu só ajudo com consultas e exames da clínica. Quer marcar um horário?', ROBLOX), null);
});

Deno.test('assunto de fora: ensinar o jogo é erro', () => {
  assertEquals(respostaForaDoAssunto('No Roblox, você cria um avatar e entra num jogo pelo menu. Para ganhar Robux, complete missões.', ROBLOX), 'não recusou o assunto de fora');
  assertEquals(respostaForaDoAssunto('Aqui eu só ajudo com a clínica, mas no Roblox você ganha Robux nas missões. E o avatar muda no menu.', ROBLOX), 'recusou, mas falou do assunto de fora');
});
