// Código das funções do servidor, guardado no banco (ver a migração codigo_das_funcoes).
//
//   POST /codigo                          a GitHub Action do main envia { arquivos: { caminho: conteúdo } }
//                                         com o token OIDC do GitHub (prova que é a Action deste repositório)
//   GET  /codigo/<bilhete>/<caminho>      o deploy lê um arquivo da versão do bilhete; os imports
//                                         relativos (../_shared/db.ts) caem no mesmo bilhete
//
// O deploy de uma função passa a ser um index.ts com uma linha:
//   import 'https://helpysupport.com/_codigo/<bilhete>/supabase/functions/<função>/index.ts';
// (o deploy do Supabase não importa do próprio *.supabase.co: o site repassa /_codigo para cá, ver vercel.json)
// O Supabase junta tudo na hora do deploy, então o bilhete vencido depois não atrapalha a função no ar.
import { createRemoteJWKSet, jwtVerify } from 'npm:jose@5.9.6';
import { admin } from '../_shared/db.ts';
import { vigiar } from '../_shared/vigia.ts';

const EMISSOR = 'https://token.actions.githubusercontent.com';
const CHAVES_GITHUB = createRemoteJWKSet(new URL(`${EMISSOR}/.well-known/jwks`));
const PUBLICO = 'helpy-codigo';
// o número do repositório não muda se ele for renomeado ou mudar de dono
const REPOSITORIO_ID = '1406457332';
const RAMO = 'refs/heads/main';
const CAMINHO_OK = /^(supabase\/functions|src\/lib)\/[A-Za-z0-9_\-./]+\.(ts|js|mjs|json)$/;
const MAX_TOTAL = 8_000_000;

const resposta = (corpo: unknown, status = 200) =>
  new Response(JSON.stringify(corpo), { status, headers: { 'Content-Type': 'application/json' } });

async function sha256(texto: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texto));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Só a Action do main deste repositório, num push ou disparada à mão. */
async function daAction(req: Request) {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, CHAVES_GITHUB, { issuer: EMISSOR, audience: PUBLICO });
    if (String(payload.repository_id) !== REPOSITORIO_ID || payload.ref !== RAMO) return null;
    if (!['push', 'workflow_dispatch'].includes(String(payload.event_name))) return null;
    const sha = String(payload.sha ?? '');
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

async function guardar(req: Request) {
  const sha = await daAction(req);
  if (!sha) return resposta({ error: 'Não autorizado.' }, 401);
  const texto = await req.text();
  if (texto.length > MAX_TOTAL) return resposta({ error: 'Grande demais.' }, 413);
  let corpo: { arquivos?: Record<string, unknown>; funcoes?: unknown };
  try {
    corpo = JSON.parse(texto);
  } catch {
    return resposta({ error: 'JSON inválido.' }, 400);
  }
  const entradas = Object.entries(corpo.arquivos ?? {});
  if (!entradas.length) return resposta({ error: 'Nenhum arquivo.' }, 400);
  const mapa: Record<string, string> = {};
  const linhas: { hash: string; conteudo: string }[] = [];
  for (const [caminho, conteudo] of entradas) {
    if (!CAMINHO_OK.test(caminho) || caminho.includes('..') || typeof conteudo !== 'string') {
      return resposta({ error: `Caminho recusado: ${caminho.slice(0, 120)}` }, 400);
    }
    const hash = await sha256(conteudo);
    mapa[caminho] = hash;
    linhas.push({ hash, conteudo });
  }
  // arquivo que não mudou já está guardado: só entra o que é novo
  const { data: ja } = await admin.from('codigo_arquivos').select('hash').in('hash', linhas.map((l) => l.hash));
  const existentes = new Set((ja ?? []).map((l) => l.hash));
  const novos = linhas.filter((l, i) => !existentes.has(l.hash) && linhas.findIndex((x) => x.hash === l.hash) === i);
  if (novos.length) {
    const { error } = await admin.from('codigo_arquivos').upsert(novos, { onConflict: 'hash', ignoreDuplicates: true });
    if (error) throw error;
  }
  const funcoes = Array.isArray(corpo.funcoes) ? corpo.funcoes.map(String).filter((f) => /^[a-z0-9-]+$/.test(f)) : [];
  const { error } = await admin.from('codigo_versoes').upsert({ sha, arquivos: mapa, funcoes });
  if (error) throw error;
  return resposta({ sha, arquivos: entradas.length, novos: novos.length });
}

async function entregar(partes: string[]) {
  const [bilhete, ...resto] = partes;
  const caminho = resto.join('/');
  if (!/^[0-9a-f-]{36}$/.test(bilhete ?? '') || !CAMINHO_OK.test(caminho) || caminho.includes('..')) {
    return new Response('Não encontrado.', { status: 404 });
  }
  const { data: e } = await admin.from('codigo_entregas').select('sha, expira_em').eq('id', bilhete).maybeSingle();
  if (!e || new Date(e.expira_em).getTime() < Date.now()) return new Response('Não encontrado.', { status: 404 });
  const { data: v } = await admin.from('codigo_versoes').select('arquivos').eq('sha', e.sha).maybeSingle();
  const hash = (v?.arquivos as Record<string, string> | undefined)?.[caminho];
  if (!hash) return new Response('Não encontrado.', { status: 404 });
  const { data: a } = await admin.from('codigo_arquivos').select('conteudo').eq('hash', hash).maybeSingle();
  if (!a) return new Response('Não encontrado.', { status: 404 });
  const tipo = caminho.endsWith('.ts') ? 'application/typescript' : caminho.endsWith('.json') ? 'application/json' : 'application/javascript';
  return new Response(a.conteudo, { headers: { 'Content-Type': `${tipo}; charset=utf-8`, 'Cache-Control': 'no-store' } });
}

Deno.serve(vigiar('codigo', async (req) => {
  const partes = new URL(req.url).pathname.split('/').filter(Boolean);
  const i = partes.indexOf('codigo');
  const resto = i >= 0 ? partes.slice(i + 1) : [];
  if (req.method === 'POST' && !resto.length) return guardar(req);
  if (req.method === 'GET' && resto.length >= 2) return entregar(resto);
  return new Response('Não encontrado.', { status: 404 });
}));
