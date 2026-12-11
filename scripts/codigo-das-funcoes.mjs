// Junta o código-fonte das funções do servidor (cada index.ts e tudo o que ele importa do
// repositório, nos mesmos caminhos) num JSON { arquivos: { caminho: conteúdo } }.
// A Action "Enviar código das funções" manda esse JSON para a função `codigo`, que o guarda no
// banco; o deploy das funções lê o código de lá, então o repositório pode ficar privado.
import { build } from 'esbuild';
import { readdirSync, readFileSync, existsSync } from 'node:fs';

const BASE = 'supabase/functions';
const funcoes = readdirSync(BASE, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith('_') && d.name !== 'tests' && existsSync(`${BASE}/${d.name}/index.ts`))
  .map((d) => d.name);

const caminhos = new Set();
for (const f of funcoes) {
  const r = await build({
    entryPoints: [`${BASE}/${f}/index.ts`],
    bundle: true, write: false, metafile: true, platform: 'neutral', format: 'esm', logLevel: 'error',
    external: ['npm:*', 'https:*', 'jsr:*', 'node:*'],
  });
  for (const c of Object.keys(r.metafile.inputs)) caminhos.add(c);
}
const arquivos = {};
for (const c of [...caminhos].sort()) arquivos[c] = readFileSync(c, 'utf8');
process.stdout.write(JSON.stringify({ funcoes, arquivos }));
