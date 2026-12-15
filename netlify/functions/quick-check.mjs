// Free AI Visibility Quick Check: runs a visitor's buyer questions through ChatGPT (OpenAI) and Perplexity
// with web search, and returns the answer text and cited URLs. Abuse limits use Netlify Blobs.
//
// Netlify environment variables:
//   OPENAI_API_KEY, PERPLEXITY_API_KEY   (required)
//   QC_SECRET                            (required: any long random string, signs check tokens)
//   OPENAI_MODEL      default "gpt-6.2-sol"      (any Responses-API model that supports the web_search tool)
//   PPLX_MODEL        default "perplexity/sonar"
//   QC_DAILY_CAP      default 150   (checks per day, whole site)
//   QC_PER_EMAIL      default 2     (checks per email per day)
//   QC_PER_IP         default 4     (checks per IP per day)
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { getStore } from '@netlify/blobs';

const MAX_PROMPTS = 3;
const ENGINES = ['chatgpt', 'perplexity'];
const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const env = (k, d) => (process.env[k] ?? d);
const day = () => new Date().toISOString().slice(0, 10);
const b64 = (s) => Buffer.from(s).toString('base64url');
const sign = (s) => createHmac('sha256', env('QC_SECRET', '')).update(s).digest('base64url');
const clean = (s, n) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n) : '');
const isEmail = (s) => /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i.test(s);
const isDomain = (s) => /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(s);
const normDomain = (s) => clean(s, 200).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];

function makeToken(p) {
  const body = b64(JSON.stringify(p));
  return body + '.' + sign(body);
}
function readToken(t) {
  if (typeof t !== 'string' || !t.includes('.')) return null;
  const [body, sig] = t.split('.');
  const want = Buffer.from(sign(body)), got = Buffer.from(sig || '');
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    return p.exp > Date.now() ? p : null;
  } catch { return null; }
}

async function bump(store, key, limit) {
  // Returns false when the key is already at its limit. Best effort (not atomic).
  const n = Number((await store.get(key)) || 0);
  if (n >= limit) return false;
  await store.set(key, String(n + 1));
  return true;
}

async function withTimeout(url, init, ms = 50000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...init, signal: ac.signal }); } finally { clearTimeout(t); }
}

function parseResponses(j) {
  // Shared parser for OpenAI and Perplexity Responses-style output.
  let text = '';
  const cited = [], sources = [];
  for (const item of j?.output || []) {
    if (item.type === 'message') {
      for (const c of item.content || []) {
        if (c.type === 'output_text' && c.text) text += (text ? '\n' : '') + c.text;
        for (const a of c.annotations || []) if (a.url) cited.push(a.url);
      }
    } else if (item.type === 'web_search_call') {
      for (const s of item.action?.sources || []) if (s.url) sources.push(s.url);
    } else if (item.type === 'search_results') {
      for (const r of item.results || []) if (r.url) sources.push(r.url);
    }
  }
  if (!text && typeof j?.output_text === 'string') text = j.output_text;
  return { text: text.slice(0, 6000), cited: [...new Set(cited)].slice(0, 30), sources: [...new Set(sources)].slice(0, 30) };
}

async function askChatGPT(prompt) {
  const r = await withTimeout('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env('OPENAI_API_KEY'), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: env('OPENAI_MODEL', 'gpt-6.2-sol'),
      input: prompt,
      tools: [{ type: 'web_search', user_location: { type: 'approximate', country: 'US' } }],
      include: ['web_search_call.action.sources'],
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.message || `OpenAI error ${r.status}`);
  return parseResponses(j);
}

async function askPerplexity(prompt) {
  const r = await withTimeout('https://api.perplexity.ai/v1/responses', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env('PERPLEXITY_API_KEY'), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: env('PPLX_MODEL', 'perplexity/sonar'),
      input: prompt,
      instructions: 'Search the web for current, source-grounded information before answering. Answer as you would for a regular user.',
      tools: [{ type: 'web_search', user_location: { country: 'US' } }],
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.message || j?.detail || `Perplexity error ${r.status}`);
  if (j.status && j.status !== 'completed') throw new Error(`Perplexity run ${j.status}`);
  return parseResponses(j);
}

export default async (req, context) => {
  if (req.method !== 'POST') return out({ error: 'POST only' }, 405);
  if (!env('QC_SECRET') || !env('OPENAI_API_KEY') || !env('PERPLEXITY_API_KEY')) return out({ error: 'The quick check is not set up yet.' }, 503);
  let b;
  try { b = await req.json(); } catch { return out({ error: 'Bad request' }, 400); }
  let store = null;
  try { store = getStore('quick-check'); } catch { store = null; }

  if (b.action === 'start') {
    const email = clean(b.email, 254).toLowerCase();
    const brand = clean(b.brand, 80);
    const domain = normDomain(b.domain || '');
    const competitors = (Array.isArray(b.competitors) ? b.competitors : []).map((c) => clean(c, 80)).filter(Boolean).slice(0, 2);
    const prompts = (Array.isArray(b.prompts) ? b.prompts : []).map((p) => clean(p, 220)).filter((p) => p.length >= 8).slice(0, MAX_PROMPTS);
    if (!isEmail(email)) return out({ error: 'Enter a valid work email.' }, 400);
    if (!brand) return out({ error: 'Enter your brand name.' }, 400);
    if (!isDomain(domain)) return out({ error: 'Enter your website (e.g. yourbrand.com).' }, 400);
    if (!prompts.length) return out({ error: 'Add at least one question (8+ characters).' }, 400);
    if (store) {
      const d = day(), ip = context?.ip || 'unknown';
      if (!(await bump(store, `${d}/global`, +env('QC_DAILY_CAP', 150)))) return out({ error: 'Today\'s free checks are used up. Try again tomorrow, or book a Snapshot for the full picture.' }, 429);
      if (!(await bump(store, `${d}/email/${email}`, +env('QC_PER_EMAIL', 2)))) return out({ error: 'You\'ve used your free checks for today. Try again tomorrow.' }, 429);
      if (!(await bump(store, `${d}/ip/${ip}`, +env('QC_PER_IP', 4)))) return out({ error: 'Too many checks from this network today. Try again tomorrow.' }, 429);
    }
    const id = randomUUID();
    const token = makeToken({ id, brand, domain, competitors, prompts, exp: Date.now() + 20 * 60 * 1000 });
    return out({ token, prompts, engines: ENGINES });
  }

  if (b.action === 'run') {
    const t = readToken(b.token);
    if (!t) return out({ error: 'This check expired. Start a new one.' }, 401);
    const i = Number(b.i), engine = b.engine;
    if (!Number.isInteger(i) || i < 0 || i >= t.prompts.length || !ENGINES.includes(engine)) return out({ error: 'Bad request' }, 400);
    if (store) {
      const k = `runs/${t.id}/${i}/${engine}`;
      if (await store.get(k)) return out({ error: 'Already run.' }, 409);
      await store.set(k, '1');
    }
    try {
      const r = engine === 'chatgpt' ? await askChatGPT(t.prompts[i]) : await askPerplexity(t.prompts[i]);
      return out({ ok: true, i, engine, ...r });
    } catch (e) {
      return out({ ok: false, i, engine, error: e.name === 'AbortError' ? 'Timed out' : String(e.message || e).slice(0, 200) }, 200);
    }
  }
  return out({ error: 'Unknown action' }, 400);
};

export const config = { path: '/api/quick-check' };
