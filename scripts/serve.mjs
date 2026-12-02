// Production server (Railway). Serves the hub, and every box repo at /<slug>/,
// exactly as the local dev server does. Boxes are public GitHub repos tagged
// with the box topic. The server downloads each one's latest code and media
// at start-up, checks for changes every 10 minutes, and can be told to check
// right away by POST /__sync (Authorization: Bearer $SYNC_TOKEN).
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ROOT, SITE, config, appsFromDirs } from './lib/apps.mjs';
import { pages } from './build.mjs';
import { hubCsp, hubReferrer, ads } from './lib/analytics.mjs';
import { agentAdHtml } from './lib/agentads.mjs';
import { adminRoutes } from './lib/admin.mjs';
import { publicApi, runJobs } from './lib/subscribers.mjs';
import { autoPublish, runSchedule } from './lib/publisher.mjs';
import { runQueue as runBoxQueue } from './lib/boxcom.mjs';
import { niceName } from './lib/buffer.mjs';
import { injectBoxSeo } from './lib/seo.mjs';
import { buildShared, sharedFile, prepareBoxPage } from './lib/boxpage.mjs';
import { asset } from './lib/render.mjs';

const PORT = Number(process.env.PORT || 8080);
const BOXES = path.join(process.env.BOXES_DIR || path.join(ROOT, '.boxes'));
const SITE_DIR = path.join(ROOT, 'site');
const EVERY = Number(process.env.SYNC_MINUTES || 10) * 60e3;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.mp4': 'video/mp4', '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.glb': 'model/gltf-binary', '.wasm': 'application/wasm',
  '.md': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json',
};
const TEXT = /^(text\/|application\/(json|xml|javascript|manifest)|image\/svg)/;
const SECURITY = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'SAMEORIGIN',
  'Strict-Transport-Security': 'max-age=31536000', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
};
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------------------------------------------------------------- box sync
let state = { apps: [], pages: {}, tags: new Map(), synced: null, error: null };
const stateFile = path.join(BOXES, 'state.json');
const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } };

async function listRepos() {
  // Walk every page of the account's repos (core API: 60/h unauthenticated, 5000/h with a
  // token) and keep the ones with the box topic. Topic search is the fallback: its limit is
  // only 10 a minute, and shared egress IPs used it up, leaving fresh replicas empty.
  const headers = { 'User-Agent': 'glassbox-server', Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const keep = (list) => list.filter((r) => !r.private && !r.archived && (r.topics || []).includes(config.topic));
  try {
    const all = [];
    for (let page = 1; page <= 20; page++) {
      const res = await fetch(`https://api.github.com/users/${config.org}/repos?per_page=100&page=${page}&sort=pushed`, { headers });
      if (!res.ok) throw new Error(`GitHub repos ${res.status}`);
      const items = await res.json();
      all.push(...items);
      if (items.length < 100) break;
    }
    return keep(all);
  } catch (e) {
    log(`${e.message}; trying topic search`);
    const all = [];
    for (let page = 1; page <= 10; page++) {
      const q = encodeURIComponent(`user:${config.org} topic:${config.topic}`);
      const res = await fetch(`https://api.github.com/search/repositories?q=${q}&per_page=100&page=${page}`, { headers });
      if (!res.ok) throw new Error(`${e.message}, search ${res.status}`);
      const body = await res.json();
      all.push(...(body.items || []));
      if (body.incomplete_results) throw new Error('GitHub search returned incomplete results');
      if (all.length >= (body.total_count || 0) || !(body.items || []).length) break;
    }
    return keep(all);
  }
}

// Streams the repo's tarball into a fresh folder, then swaps it in.
async function download(repo) {
  const url = `https://codeload.github.com/${repo.full_name}/tar.gz/refs/heads/${repo.default_branch}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${repo.name}: download ${res.status}`);
  const tmp = path.join(BOXES, `.${repo.name}-${Date.now()}`);
  fs.mkdirSync(tmp, { recursive: true });
  try {
    await new Promise((ok, fail) => {
      const tar = spawn('tar', ['-xzf', '-', '-C', tmp, '--strip-components=1']);
      tar.on('error', fail);
      tar.on('close', (code) => (code === 0 ? ok() : fail(new Error(`${repo.name}: tar exited ${code}`))));
      // pipeline() surfaces a dropped connection as a rejection; a bare pipe() crashed the server.
      pipeline(Readable.fromWeb(res.body), tar.stdin).catch((e) => { tar.kill(); fail(new Error(`${repo.name}: ${e.message}`)); });
    });
  } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
  const dest = path.join(BOXES, repo.name);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.renameSync(tmp, dest);
}

let syncing = null, retryIn = 10e3;
async function sync(reason) {
  if (syncing) return syncing;
  syncing = (async () => {
    fs.mkdirSync(BOXES, { recursive: true });
    const seen = readState();
    try {
      const repos = await listRepos();
      const stale = repos.filter((r) => !(seen[r.name] === r.pushed_at && fs.existsSync(path.join(BOXES, r.name, 'glassbox.json'))));
      // A few at a time, each retried: 100+ parallel downloads made GitHub drop connections.
      const queue = [...stale], results = [];
      await Promise.all(Array.from({ length: 8 }, async () => {
        for (let r; (r = queue.shift());) {
          log(`sync ${r.name} (${reason})`);
          for (let attempt = 1; ; attempt++) {
            try { await download(r); seen[r.name] = r.pushed_at; results.push({ status: 'fulfilled' }); break; }
            catch (e) { if (attempt >= 3) { results.push({ status: 'rejected', reason: e }); break; } await new Promise((ok) => setTimeout(ok, 2000 * attempt)); }
          }
        }
      }));
      const failed = results.find((x) => x.status === 'rejected');
      if (failed) throw failed.reason;
      // Only drop boxes GitHub no longer lists when the list looks complete; a short list from a
      // flaky API must never empty the site.
      const known = Object.keys(seen);
      if (repos.length >= known.length * 0.9) {
        for (const name of known) if (!repos.some((r) => r.name === name)) { fs.rmSync(path.join(BOXES, name), { recursive: true, force: true }); delete seen[name]; }
      } else log(`sync: GitHub listed ${repos.length} boxes but ${known.length} are known; keeping them all`);
      fs.writeFileSync(stateFile, JSON.stringify(seen, null, 2));
      state.error = null;
    } catch (e) {
      // Keep serving whatever we already have.
      state.error = e.message;
      log('sync failed:', e.message);
    }
    rebuild();
    state.ready = true;
    // A replica with nothing to serve retries soon instead of waiting for the timer.
    if (!state.apps.length || state.error) { retryIn = Math.min(retryIn * 2, 300e3); setTimeout(() => sync('retry'), retryIn).unref(); } else retryIn = 10e3;
    // New boxes go out on their own when auto-publish is on (one replica wins each box).
    autoPublish(state.apps, (m) => log(m)).catch((e) => log('auto-publish:', e.message));
    // Scheduled drafts carry on after a restart (one replica at a time).
    runSchedule(() => state.apps, (m) => log(m)).catch((e) => log('schedule:', e.message));
    runBoxQueue(() => state.apps, (m) => log(m)).catch((e) => log('box:', e.message));
    // Subscriber emails and notifications: new explainers, the weekly digest, the daily count.
    runJobs(() => state.apps, (m) => log(m)).catch((e) => log('subscribers:', e.message));
  })().finally(() => { syncing = null; });
  return syncing;
}

function rebuild() {
  const dirs = fs.existsSync(BOXES) ? fs.readdirSync(BOXES).filter((d) => !d.startsWith('.') && fs.existsSync(path.join(BOXES, d, 'glassbox.json'))).map((d) => path.join(BOXES, d)) : [];
  const apps = [];
  for (const d of dirs) { try { apps.push(...appsFromDirs([d])); } catch (e) { log(`skip ${path.basename(d)}: ${e.message}`); } }
  apps.sort((a, b) => b.box - a.box);
  state = { ...state, apps, pages: pages(apps), tags: new Map(), synced: new Date().toISOString() };
  try { buildShared(apps, SITE_DIR, asset('/assets/fonts/fonts.css')); } catch (e) { log('shared files:', e.message); }
  log(`serving ${apps.length} box(es): ${apps.map((a) => a.slug).join(', ') || 'none'}`);
}

// ---------------------------------------------------------------- serving
function headers(type, extra = {}) {
  return { 'Content-Type': type, ...SECURITY, ...extra };
}

// Compressed bodies are cached by ETag (or by the generated string), so each file is
// compressed once per version. Brotli when the browser takes it, gzip otherwise.
const zcache = new Map();
function send(req, res, code, body, type, cache = 'no-cache', extra = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const h = headers(type, { 'Cache-Control': cache, Vary: 'Accept-Encoding', ...extra });
  const ae = req.headers['accept-encoding'] || '';
  const enc = /\bbr\b/.test(ae) ? 'br' : /\bgzip\b/.test(ae) ? 'gzip' : null;
  if (TEXT.test(type) && buf.length > 1024 && enc) {
    const key = enc + ':' + (extra.ETag || (typeof body === 'string' ? hashOf(buf) : ''));
    let z = key.length > enc.length + 1 ? zcache.get(key) : null;
    if (!z) {
      z = enc === 'br' ? zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 10, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }) : zlib.gzipSync(buf, { level: 9 });
      if (key.length > enc.length + 1) { if (zcache.size > 2000) zcache.clear(); zcache.set(key, z); }
    }
    res.writeHead(code, { ...h, 'Content-Encoding': enc, 'Content-Length': z.length });
    return res.end(req.method === 'HEAD' ? undefined : z);
  }
  res.writeHead(code, { ...h, 'Content-Length': buf.length });
  res.end(req.method === 'HEAD' ? undefined : buf);
}
const hashOf = (buf) => `"${crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 20)}"`;
const IMMUTABLE = 'public, max-age=31536000, immutable';
const notModified = (req, etag) => (req.headers['if-none-match'] || '').split(/\s*,\s*/).includes(etag);

// A box page is prepared by lib/boxpage.mjs: every module gets a content-hashed address that is
// cached for a year, the whole module graph is preloaded in parallel, and three.js and the fonts
// come from one address shared by all boxes. If that ever fails the page is sent as written.
// It also gets the hub's title, description, canonical, share cards, JSON-LD and a
// crawlable summary linking to its explainer (injectBoxSeo in lib/seo.mjs).
const boxPages = new Map();
function boxPage(dir, file, st) {
  const k = `${file}:${st.mtimeMs}:${st.size}:${state.synced}`;
  if (boxPages.has(k)) return boxPages.get(k);
  let html = fs.readFileSync(file, 'utf8');
  try { html = prepareBoxPage(html, path.dirname(file)); } catch (e) { log(`page ${path.basename(dir)}: ${e.message}`); }
  try { html = injectBoxSeo(html, state.apps.find((a) => a.dir === dir)); } catch (e) { log(`seo ${path.basename(dir)}: ${e.message}`); }
  const out = { body: html, etag: hashOf(Buffer.from(html)) };
  if (boxPages.size > 200) boxPages.clear();
  boxPages.set(k, out);
  return out;
}

function cacheFor(file) {
  if (/\.woff2$/.test(file)) return 'public, max-age=2592000';   // font files keep their names; a new cut gets a new name
  if (/\.(mp4|jpg|jpeg|png|webp|glb)$/.test(file)) return 'public, max-age=86400';
  if (/\/vendor\//.test(file)) return 'public, max-age=86400';
  // Pages, styles and scripts always revalidate (a cheap 304), so a box update can never
  // pair new HTML with a stale stylesheet.
  return 'no-cache';
}

// ETag from content, not mtime: every sync rewrites the files, but unchanged files keep their tag.
const tags = new Map();
function etagFor(file, st) {
  const k = `${file}:${st.size}:${st.mtimeMs}`;
  let t = tags.get(k);
  if (!t) {
    t = st.size < 2e7 ? `"${crypto.createHash('sha1').update(fs.readFileSync(file)).digest('base64url').slice(0, 20)}"` : `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    if (tags.size > 5000) tags.clear();
    tags.set(k, t);
  }
  return t;
}

function serveFile(req, res, file, boxDir, forever) {
  let st;
  try { st = fs.statSync(file); } catch { return false; }
  if (st.isDirectory()) {
    if (!req.url.split('?')[0].endsWith('/')) { res.writeHead(301, { Location: req.url.split('?')[0] + '/' + (req.url.includes('?') ? '?' + req.url.split('?')[1] : ''), ...SECURITY }); res.end(); return true; }
    return serveFile(req, res, path.join(file, 'index.html'), boxDir);
  }
  const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
  if (boxDir && path.basename(file) === 'index.html' && path.dirname(file) === boxDir) {
    const page = boxPage(boxDir, file, st);
    if (notModified(req, page.etag)) { res.writeHead(304, { ETag: page.etag, 'Cache-Control': 'no-cache', ...SECURITY }); res.end(); return true; }
    return send(req, res, 200, page.body, type, 'no-cache', { ETag: page.etag }), true;
  }
  const etag = etagFor(file, st);
  const cache = forever || /[?&]v=/.test(req.url) ? IMMUTABLE : cacheFor(file);
  if (notModified(req, etag)) { res.writeHead(304, { ETag: etag, 'Cache-Control': cache, ...SECURITY }); res.end(); return true; }
  const base = { 'Cache-Control': cache, ETag: etag, 'Accept-Ranges': 'bytes' };
  const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  if (range && st.size) {
    const start = range[1] ? +range[1] : Math.max(0, st.size - +range[2]), end = range[1] && range[2] ? Math.min(+range[2], st.size - 1) : st.size - 1;
    res.writeHead(206, headers(type, { ...base, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 }));
    if (req.method === 'HEAD') return res.end(), true;
    fs.createReadStream(file, { start, end }).pipe(res);
    return true;
  }
  if (TEXT.test(type) && st.size < 2e6) return send(req, res, 200, fs.readFileSync(file), type, base['Cache-Control'], { ETag: etag }), true;
  res.writeHead(200, headers(type, { ...base, 'Content-Length': st.size }));
  if (req.method === 'HEAD') return res.end(), true;
  fs.createReadStream(file).pipe(res);
  return true;
}

function inside(root, rel) {
  const p = path.resolve(root, '.' + path.posix.normalize('/' + rel));
  return p === root || p.startsWith(root + path.sep) ? p : null;
}

// /ads.txt is managed in Yieldo and fetched from there by this server, never by the browser.
// A copy is kept for 10 minutes; if a refresh fails the last good copy stays (retry in a minute).
// Null when ads are off or nothing has been fetched yet.
let adsTxt = { url: '', body: null, next: 0, busy: null };
async function adsTxtBody() {
  const a = ads();
  if (!a) return null;
  const url = `${a.url}/a/${a.key}/ads.txt`;
  if (adsTxt.url !== url) adsTxt = { url, body: null, next: 0, busy: null };
  const t = adsTxt;
  if (Date.now() >= t.next && !t.busy) {
    t.busy = fetch(url, { signal: AbortSignal.timeout(5000) })
      .then(async (r) => { if (!r.ok) throw new Error(`status ${r.status}`); t.body = await r.text(); t.next = Date.now() + 600e3; })
      .catch((e) => { t.next = Date.now() + 60e3; log('ads.txt:', e.message); })
      .finally(() => { t.busy = null; });
  }
  if (t.body === null && t.busy) await t.busy;   // only the first request waits; later ones get the copy
  return t.body;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    let p;
    try { p = decodeURIComponent(url.pathname); } catch { return send(req, res, 400, 'bad request', TYPES['.txt']); }
    // Old links on the Railway address move to the real domain for good. Health checks and
    // the admin's own callbacks stay where they are.
    const host = (req.headers.host || '').toLowerCase();
    if (host.endsWith('.up.railway.app') && new URL(SITE).host !== host
      && (req.method === 'GET' || req.method === 'HEAD') && !/^\/(healthz|__)/.test(p)) {
      res.writeHead(301, { Location: SITE + req.url, 'Cache-Control': 'public, max-age=86400', ...SECURITY });
      return res.end();
    }
    if (await publicApi(req, res, url)) return;
    if (await adminRoutes(req, res, url, { send, TYPES, state, SECURITY })) return;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (p === '/__sync' && req.method === 'POST' && process.env.SYNC_TOKEN && req.headers.authorization === `Bearer ${process.env.SYNC_TOKEN}`) {
        sync('webhook');
        return send(req, res, 202, '{"ok":true}', TYPES['.json']);
      }
      return send(req, res, 405, 'method not allowed', TYPES['.txt']);
    }
    if (p === '/healthz') return send(req, res, state.ready && state.apps.length ? 200 : 503, JSON.stringify({ ok: state.ready && state.apps.length > 0, boxes: state.apps.map((a) => a.slug), synced: state.synced, error: state.error }), TYPES['.json'], 'no-store');

    // A fresh replica has no boxes until its first sync finishes (~30 s). Never show an empty
    // shelf: pages get a short self-refreshing holding page instead.
    if (!state.apps.length && !p.startsWith('/assets/') && !/\.\w+$/.test(p)) {
      res.writeHead(503, { ...headers(TYPES['.html'], { 'Cache-Control': 'no-store', 'Retry-After': '5' }), 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
      return res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="4"><meta name="robots" content="noindex"><title>Glassbox</title><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#07080c;color:#c9cedb;font:16px/1.5 system-ui,sans-serif"><p>Opening the cabinet&hellip; this page refreshes in a moment.</p></body>`);
    }

    if (p === '/ads.txt') {
      const body = await adsTxtBody();
      if (body !== null) return send(req, res, 200, body, TYPES['.txt'], 'public, max-age=600');
    }

    const key = p === '/' ? 'index.html' : p.replace(/^\//, '').replace(/\/$/, '/index.html');
    const gen = state.pages[key];
    if (gen) {
      const type = TYPES[path.extname(key)] || TYPES['.html'];
      // Hub pages only: the same policy as their <meta> (widened when ads are on), and with ads on
      // a referrer policy that lets Yieldo see which site a beacon came from. Boxes are served by
      // serveFile below with the strict defaults and their own <meta> policy.
      const hub = type.startsWith('text/html');
      const extra = hub ? { 'Content-Security-Policy': hubCsp(), ...(ads() ? { 'Referrer-Policy': hubReferrer() } : {}) } : {};
      if (hub && req.method === 'GET') {
        const inject = await agentAdHtml(req, p, (gen.match(/<title>([^<]*)/i) || [])[1] || '');
        if (inject) return send(req, res, 200, gen.replace(/<\/p>/i, (m) => m + inject), type, 'no-store', { ...extra, Vary: 'User-Agent' });
      }
      const etag = state.tags.get(key) || state.tags.set(key, hashOf(Buffer.from(gen))).get(key);
      if (notModified(req, etag)) { res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache', ...SECURITY, ...(hub && ads() ? { 'Referrer-Policy': hubReferrer() } : {}) }); return res.end(); }
      return send(req, res, 200, gen, type, /[?&]v=/.test(req.url) ? IMMUTABLE : 'no-cache', { ...extra, ETag: etag });
    }
    if (state.pages[key.replace(/index\.html$/, '').replace(/\/$/, '') + '/index.html'] && !p.endsWith('/')) {
      res.writeHead(301, { Location: p + '/', ...SECURITY }); return res.end();
    }

    // Files every box shares (three.js and its addons), at an address named after their content.
    if (p.startsWith('/_s/')) {
      const s = sharedFile(p);
      if (s?.redirect) { res.writeHead(302, { Location: s.redirect, 'Cache-Control': 'public, max-age=600', ...SECURITY }); return res.end(); }
      if (s && serveFile(req, res, s.file, null, true)) return;
      return send(req, res, 404, 'Not found', TYPES['.txt'], 'no-store');
    }

    const seg = p.split('/')[1];
    const box = state.apps.find((a) => a.slug === seg);
    if (box) {
      if (p === `/${seg}`) { res.writeHead(301, { Location: `/${seg}/`, ...SECURITY }); return res.end(); }
      // /<slug>/media/<descriptive-name> → the matching file in glassbox/ (what social posts link to).
      const mm = p.match(/^\/[\w-]+\/media\/([\w.-]+)$/);
      if (mm) {
        let plan = null; try { plan = JSON.parse(fs.readFileSync(path.join(box.dir, 'glassbox', 'post.json'), 'utf8')); } catch {}
        const file = plan && Object.values(plan.assets || {}).flat().find((f) => typeof f === 'string' && niceName({ ...plan, slug: box.slug }, f) === mm[1]);
        if (file && serveFile(req, res, path.join(box.dir, 'glassbox', file), box.dir)) return;
      }
      // Keep repo plumbing private-ish: no dotfiles, no git metadata.
      if (!p.split('/').some((s) => s.startsWith('.'))) {
        const f = inside(box.dir, p.slice(seg.length + 1));
        if (f && serveFile(req, res, f, box.dir)) return;
      }
    } else if (!p.split('/').some((s) => s.startsWith('.'))) {
      const f = inside(SITE_DIR, p);
      if (f && serveFile(req, res, f)) return;
    }
    send(req, res, 404, state.pages['404.html'] || 'Not found', TYPES['.html'], 'no-cache');
  } catch (e) {
    log(e);
    if (!res.headersSent) send(req, res, 500, 'Something went wrong.', TYPES['.txt']);
  }
});

// One bad download or socket must never take the whole site down.
process.on('uncaughtException', (e) => log('uncaught:', e.message));
process.on('unhandledRejection', (e) => log('unhandled:', e?.message || e));

rebuild();
server.listen(PORT, '0.0.0.0', () => log(`${config.brand} on :${PORT} as ${SITE}`));
sync('start');
setInterval(() => sync('timer'), EVERY).unref();
setInterval(() => runJobs(() => state.apps, (m) => log(m)).catch(() => {}), 5 * 60e3).unref();
// Videos waiting to be filed in Box (queued by a publish, or from the admin).
setInterval(() => runBoxQueue(() => state.apps, (m) => log(m)).catch(() => {}), 60e3).unref();
