// ============================================================
// Fotos e áudios que o cliente manda pelo WhatsApp e pelo Instagram.
//
// Foto: a mensagem guarda só a referência (o id da Meta ou o endereço do Instagram) e
// a imagem é baixada na hora de responder, para a IA ver. Nada fica guardado no Helpy.
// Áudio: vira texto ao chegar, se houver uma chave de transcrição configurada
// (TRANSCRICAO_API_KEY nas variáveis das funções); sem ela, segue o aviso de sempre.
// ============================================================

import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { type Canal, tokenDo } from './canais.ts';

export type Midia = { tipo: 'imagem' | 'audio'; id?: string; url?: string; mime?: string };

const GRAPH = 'https://graph.facebook.com/v21.0';
const MAX_BYTES = 5 * 1024 * 1024; // a IA aceita imagens de até 5 MB
const IMAGENS_OK = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

/** Endereços de mídia do Instagram vêm dos servidores da Meta; qualquer outro é recusado. */
function daMeta(u: string): boolean {
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && /(^|\.)(fbcdn\.net|cdninstagram\.com|fbsbx\.com|facebook\.com|instagram\.com)$/.test(url.hostname);
  } catch {
    return false;
  }
}

async function lerAte(res: Response, max: number): Promise<Uint8Array | null> {
  const tamanho = Number(res.headers.get('content-length') ?? 0);
  if (tamanho > max) return null;
  const leitor = res.body?.getReader();
  if (!leitor) return null;
  const partes: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await leitor.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await leitor.cancel().catch(() => {});
      return null;
    }
    partes.push(value);
  }
  const out = new Uint8Array(total);
  let i = 0;
  for (const p of partes) {
    out.set(p, i);
    i += p.length;
  }
  return out;
}

/** Os bytes da mídia (ou null se não deu: venceu, grande demais, canal sem token). */
export async function baixarMidia(db: SupabaseClient, canal: Canal, m: Midia, max = MAX_BYTES): Promise<{ bytes: Uint8Array; mime: string } | null> {
  try {
    if (canal.tipo === 'whatsapp' && m.id) {
      const token = await tokenDo(db, canal.id);
      const info = await fetch(`${GRAPH}/${encodeURIComponent(m.id)}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
      if (!info.ok) return null;
      const { url, mime_type } = await info.json() as { url?: string; mime_type?: string };
      if (!url || !daMeta(url)) return null;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) return null;
      const bytes = await lerAte(res, max);
      return bytes ? { bytes, mime: String(mime_type ?? m.mime ?? res.headers.get('content-type') ?? '').split(';')[0].trim() } : null;
    }
    if (canal.tipo === 'instagram' && m.url && daMeta(m.url)) {
      // segue os redirecionamentos um a um, conferindo cada destino antes de ir
      let alvo = m.url;
      let res: Response | null = null;
      for (let i = 0; i < 4; i++) {
        res = await fetch(alvo, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
        const prox = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
        if (!prox) break;
        alvo = new URL(prox, alvo).toString();
        if (!daMeta(alvo)) return null;
        res = null;
      }
      if (!res || !res.ok) return null;
      const bytes = await lerAte(res, max);
      return bytes ? { bytes, mime: String(res.headers.get('content-type') ?? m.mime ?? '').split(';')[0].trim() } : null;
    }
  } catch (e) {
    console.warn('[midia] baixar', canal.tipo, (e as Error).message);
  }
  return null;
}

function emBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Tipo de imagem pelo começo do arquivo (o que a Meta diz às vezes vem errado). */
function tipoDaImagem(b: Uint8Array, dito: string): string | null {
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return IMAGENS_OK.includes(dito) ? dito : null;
}

/** As fotos prontas para a IA ver (até 4 por resposta). */
export async function imagensParaIa(db: SupabaseClient, canal: Canal, midias: Midia[]): Promise<{ media_type: string; data: string }[]> {
  const fotos = midias.filter((m) => m.tipo === 'imagem').slice(-4);
  const baixadas = await Promise.all(fotos.map((m) => baixarMidia(db, canal, m)));
  const out: { media_type: string; data: string }[] = [];
  for (const b of baixadas) {
    if (!b) continue;
    const tipo = tipoDaImagem(b.bytes, b.mime);
    if (tipo) out.push({ media_type: tipo, data: emBase64(b.bytes) });
  }
  return out;
}

/** O áudio em texto, ou null quando não há transcrição configurada ou ela falhou. */
export async function transcreverAudio(db: SupabaseClient, canal: Canal, m: Midia): Promise<string | null> {
  const chave = Deno.env.get('TRANSCRICAO_API_KEY');
  if (!chave) return null;
  const audio = await baixarMidia(db, canal, m, 20 * 1024 * 1024);
  if (!audio) return null;
  try {
    const ext = /ogg|opus/.test(audio.mime) ? 'ogg' : /mpeg|mp3/.test(audio.mime) ? 'mp3' : /mp4|m4a|aac/.test(audio.mime) ? 'm4a' : /wav/.test(audio.mime) ? 'wav' : 'ogg';
    const form = new FormData();
    form.append('file', new Blob([audio.bytes], { type: audio.mime || 'audio/ogg' }), `audio.${ext}`);
    form.append('model', Deno.env.get('TRANSCRICAO_MODELO') ?? 'gpt-4o-mini-transcribe');
    form.append('language', 'pt');
    const res = await fetch(Deno.env.get('TRANSCRICAO_URL') ?? 'https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${chave}` },
      body: form,
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      console.warn('[midia] transcrição', res.status, (await res.text()).slice(0, 200));
      return null;
    }
    const j = await res.json() as { text?: string };
    const texto = String(j.text ?? '').trim();
    return texto ? texto.slice(0, 2000) : null;
  } catch (e) {
    console.warn('[midia] transcrição', (e as Error).message);
    return null;
  }
}
