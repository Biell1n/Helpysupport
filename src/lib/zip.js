// Lê o texto de dentro de um .zip no próprio navegador, sem biblioteca.
// Feito para a conversa exportada do WhatsApp no iPhone, que vem como .zip com um _chat.txt dentro.

const u16 = (v, i) => v.getUint16(i, true);
const u32 = (v, i) => v.getUint32(i, true);

async function descomprimir(bytes) {
  const fluxo = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(fluxo).arrayBuffer());
}

/** Devolve { nome, texto } do arquivo de texto do .zip (a conversa, se houver), ou null. */
export async function textoDoZip(arquivo) {
  const buf = await arquivo.arrayBuffer();
  const v = new DataView(buf);
  // fim do diretório central: assinatura 0x06054b50, procurada de trás para frente
  let fim = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
    if (u32(v, i) === 0x06054b50) {
      fim = i;
      break;
    }
  }
  if (fim < 0) return null;
  const total = u16(v, fim + 10);
  let p = u32(v, fim + 16);
  const textos = [];
  for (let n = 0; n < total && p + 46 <= buf.byteLength && u32(v, p) === 0x02014b50; n++) {
    const metodo = u16(v, p + 10);
    const tamanho = u32(v, p + 20);
    const lenNome = u16(v, p + 28);
    const lenExtra = u16(v, p + 30);
    const lenComent = u16(v, p + 32);
    const local = u32(v, p + 42);
    const nome = new TextDecoder().decode(new Uint8Array(buf, p + 46, lenNome));
    p += 46 + lenNome + lenExtra + lenComent;
    if (!/\.txt$/i.test(nome) || /(^|\/)__MACOSX\//.test(nome)) continue;
    textos.push({ nome, metodo, tamanho, local });
  }
  // a conversa é o _chat.txt; senão, o primeiro .txt
  const alvo = textos.find((t) => /chat/i.test(t.nome)) ?? textos[0];
  if (!alvo || alvo.tamanho > 20 * 1024 * 1024) return null;
  const ini = alvo.local + 30 + u16(v, alvo.local + 26) + u16(v, alvo.local + 28);
  const dados = new Uint8Array(buf, ini, alvo.tamanho);
  const bytes = alvo.metodo === 0 ? dados : alvo.metodo === 8 ? await descomprimir(dados) : null;
  if (!bytes) return null;
  return { nome: alvo.nome.split('/').pop(), texto: new TextDecoder().decode(bytes) };
}
