'use strict';
/**
 * Zoho Web Browser — rewriting web proxy.
 *
 * Most websites refuse to be shown inside an <iframe> (X-Frame-Options /
 * CSP frame-ancestors). This server fetches pages on your behalf, strips those
 * headers, rewrites every link so navigation stays inside the proxy, and serves
 * a small browser UI. Embed it in Zoho Creator / Zoho Mail with an iframe or widget.
 *
 * URL scheme:  /p/<scheme>/<host[:port]>/<path>?<query>
 *   e.g.       /p/https/en.wikipedia.org/wiki/Cairo
 *
 * No dependencies. Node.js >= 20.
 */
const http = require('http');
const net = require('net');
const dns = require('dns').promises;
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

// Catalyst AppSail injects X_ZOHO_CATALYST_LISTEN_PORT; other hosts use PORT.
const PORT = Number(process.env.X_ZOHO_CATALYST_LISTEN_PORT || process.env.PORT || 9000);
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || '';
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE_NETWORKS === '1';
const MAX_REWRITE_BYTES = Number(process.env.MAX_REWRITE_BYTES || 20 * 1024 * 1024);
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 10 * 1024 * 1024);
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 25000);
const BLOCKED_HOSTS = (process.env.BLOCKED_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const USER_AGENT = process.env.USER_AGENT ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

const AUTH_COOKIE = 'zwb_t';
const ORIGIN_COOKIE = 'zwb_o';
const PUBLIC_DIR = path.join(__dirname, 'public');
const CLIENT_JS = fs.readFileSync(path.join(PUBLIC_DIR, 'client.js'), 'utf8');

/* ------------------------------------------------------------------ URLs */

function toProxy(absUrl) {
  const u = new URL(absUrl);
  return `/p/${u.protocol.slice(0, -1)}/${u.host}${u.pathname}${u.search}${u.hash}`;
}

function fromProxyPath(p) {
  const m = /^\/p\/(https?)\/([^/?#]+)(.*)$/i.exec(p);
  if (!m) return null;
  let rest = m[3] || '/';
  if (rest[0] !== '/') rest = '/' + rest;
  try { return new URL(`${m[1].toLowerCase()}://${m[2]}${rest}`); } catch { return null; }
}

const SKIP_SCHEMES = /^(#|javascript:|data:|mailto:|tel:|blob:|about:|sms:|intent:|vbscript:)/i;

function rewriteUrl(raw, base) {
  if (raw == null) return raw;
  const v = raw.trim();
  if (!v || SKIP_SCHEMES.test(v)) return raw;
  try {
    const abs = new URL(v, base);
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return raw;
    return toProxy(abs.href);
  } catch { return raw; }
}

function normalizeUserInput(input) {
  let s = String(input || '').trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) {
    // Looks like a domain? otherwise treat as a search query.
    if (/^[^\s]+\.[a-z]{2,}([/:?#].*)?$/i.test(s)) s = 'https://' + s;
    else s = 'https://duckduckgo.com/html/?q=' + encodeURIComponent(s);
  }
  try { return new URL(s); } catch { return null; }
}

/* ------------------------------------------------------- SSRF protection */

const blockList = new net.BlockList();
for (const c of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4']) {
  const [a, p] = c.split('/'); blockList.addSubnet(a, Number(p), 'ipv4');
}
for (const c of ['::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'ff00::/8']) {
  const [a, p] = c.split('/'); blockList.addSubnet(a, Number(p), 'ipv6');
}

function isPrivateIp(ip) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) ip = mapped[1];
  return blockList.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
}

async function assertAllowedHost(url) {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (BLOCKED_HOSTS.some(b => host === b || host.endsWith('.' + b))) throw httpError(403, 'This site is blocked by the administrator.');
  if (ALLOW_PRIVATE) return;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) throw httpError(403, 'Private addresses are not allowed.');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => {
    throw httpError(502, `Could not resolve ${host}`);
  });
  if (addrs.some(a => isPrivateIp(a.address))) throw httpError(403, 'Private addresses are not allowed.');
}

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

/* -------------------------------------------------------------- cookies */

function parseCookies(header) {
  const out = [];
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out.push([part.slice(0, i).trim(), part.slice(i + 1).trim()]);
  }
  return out;
}

function getCookie(req, name) {
  const hit = parseCookies(req.headers.cookie).find(([k]) => k === name);
  return hit ? decodeURIComponent(hit[1]) : '';
}

// Cookies work inside a third-party iframe only with SameSite=None; Secure;
// Partitioned (CHIPS). Browsers accept Secure cookies on http://localhost too.
const COOKIE_FLAGS = 'Secure; SameSite=None; Partitioned';

/** Upstream Set-Cookie -> a cookie scoped to /p/<scheme>/<host>/... on our origin. */
function rewriteSetCookie(sc, target) {
  const parts = sc.split(';').map(s => s.trim()).filter(Boolean);
  const [nameValue, ...attrs] = parts;
  if (!nameValue || nameValue.startsWith(AUTH_COOKIE + '=') || nameValue.startsWith(ORIGIN_COOKIE + '=')) return null;
  let cookiePath = '/';
  const kept = [];
  for (const a of attrs) {
    const key = a.split('=')[0].trim().toLowerCase();
    if (key === 'path') cookiePath = a.slice(a.indexOf('=') + 1).trim() || '/';
    else if (key === 'expires' || key === 'max-age' || key === 'httponly') kept.push(a);
    // domain / samesite / secure / partitioned are replaced below
  }
  const prefix = `/p/${target.protocol.slice(0, -1)}/${target.host}`;
  return [nameValue.replace(/^__(Host|Secure)-/, ''), `Path=${prefix}${cookiePath.startsWith('/') ? cookiePath : '/' + cookiePath}`, ...kept, COOKIE_FLAGS].join('; ');
}

function upstreamCookieHeader(req) {
  return parseCookies(req.headers.cookie)
    .filter(([k]) => k !== AUTH_COOKIE && k !== ORIGIN_COOKIE)
    .map(([k, v]) => `${k}=${v}`).join('; ');
}

/* ------------------------------------------------------------ rewriting */

const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'poster', 'background', 'data', 'longdesc', 'cite', 'manifest', 'icon', 'xlink:href']);
const DROP_ATTRS = new Set(['integrity', 'nonce']);

function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0*39;|&#x0*27;/gi, "'")
    .replace(/&#x0*2f;|&#0*47;/gi, '/').replace(/&#x0*3a;|&#0*58;/gi, ':');
}
function encodeAttr(s) { return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;'); }

function rewriteSrcset(value, base) {
  return value.split(/,(?=\s*\S)/).map(item => {
    const m = /^(\s*)(\S+)(.*)$/s.exec(item);
    return m ? m[1] + rewriteUrl(m[2], base) + m[3] : item;
  }).join(',');
}

function rewriteCss(css, base) {
  return css
    .replace(/url\(\s*(['"]?)([^'")]+?)\1\s*\)/gi, (all, q, u) => `url(${q}${rewriteUrl(decodeEntities(u), base)}${q})`)
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (all, q, u) => `@import ${q}${rewriteUrl(u, base)}${q}`);
}

function rewriteTag(tag, base) {
  const nameMatch = /^<([a-zA-Z][\w:-]*)/.exec(tag);
  const tagName = nameMatch ? nameMatch[1].toLowerCase() : '';

  if (tagName === 'meta') {
    if (/http-equiv\s*=\s*["']?(content-security-policy|x-frame-options)/i.test(tag)) return '';
    if (/name\s*=\s*["']?referrer/i.test(tag)) return '';
    if (/charset\s*=/i.test(tag) && !/content\s*=/i.test(tag)) return ''; // we always re-encode as UTF-8
    if (/http-equiv\s*=\s*["']?content-type/i.test(tag)) return '';
  }

  let isRefresh = tagName === 'meta' && /http-equiv\s*=\s*["']?refresh/i.test(tag);

  return tag.replace(/(\s)([a-zA-Z_:][-\w:.]*)(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'=<>`]+)/g, (all, sp, name, eq, rawVal) => {
    const lname = name.toLowerCase();
    if (DROP_ATTRS.has(lname)) return '';
    const quoted = rawVal[0] === '"' || rawVal[0] === "'";
    const val = decodeEntities(quoted ? rawVal.slice(1, -1) : rawVal);
    let out = null;
    if (URL_ATTRS.has(lname)) out = rewriteUrl(val, base);
    else if (lname === 'srcset' || lname === 'imagesrcset') out = rewriteSrcset(val, base);
    else if (lname === 'style') out = rewriteCss(val, base);
    else if (lname === 'target' && /^_(top|parent)$/i.test(val)) out = '_self';
    else if (isRefresh && lname === 'content') {
      out = val.replace(/(url\s*=\s*['"]?)([^'";]+)/i, (m, p, u) => p + rewriteUrl(u, base));
    }
    if (out === null) return all;
    return `${sp}${name}="${encodeAttr(out)}"`;
  });
}

function rewriteMarkup(html, base) {
  const token = /<!--[\s\S]*?-->|<(script|style|textarea|title|noscript)\b([^>]*)>([\s\S]*?)<\/\1\s*>|<[a-zA-Z][^>]*>/gi;
  return html.replace(token, (all, block, attrs, content) => {
    if (all.startsWith('<!--')) return all;
    if (block) {
      const lb = block.toLowerCase();
      const open = rewriteTag(`<${block}${attrs}>`, base);
      const body = lb === 'style' ? rewriteCss(content, base)
        : lb === 'noscript' ? rewriteMarkup(content, base)
          : content;
      return `${open}${body}</${block}>`;
    }
    return rewriteTag(all, base);
  });
}

function rewriteHtml(html, pageUrl) {
  // Respect <base href> for relative URL resolution.
  let base = pageUrl.href;
  const baseTag = /<base\b[^>]*\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(html);
  if (baseTag) { try { base = new URL(decodeEntities(baseTag[1]), pageUrl).href; } catch { /* ignore */ } }

  let out = rewriteMarkup(html, base);

  const cfg = JSON.stringify({ url: pageUrl.href, base }).replace(/</g, '\\u003c');
  const inject = `<script>window.__ZWB__=${cfg};${CLIENT_JS}</script>`;
  if (/<head\b[^>]*>/i.test(out)) out = out.replace(/<head\b[^>]*>/i, m => m + inject);
  else if (/<html\b[^>]*>/i.test(out)) out = out.replace(/<html\b[^>]*>/i, m => m + inject);
  else out = inject + out;
  return out;
}

function detectCharset(contentType, bytes) {
  const fromHeader = /charset=([\w-]+)/i.exec(contentType || '');
  if (fromHeader) return fromHeader[1];
  const head = bytes.subarray(0, 4096).toString('latin1');
  const fromMeta = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head);
  return fromMeta ? fromMeta[1] : 'utf-8';
}

function decodeText(bytes, contentType) {
  const cs = detectCharset(contentType, bytes);
  try { return new TextDecoder(cs).decode(bytes); } catch { return new TextDecoder('utf-8').decode(bytes); }
}

/* ------------------------------------------------------------- handlers */

const PASS_RESPONSE_HEADERS = ['content-type', 'cache-control', 'expires', 'last-modified', 'etag',
  'content-disposition', 'content-language', 'accept-ranges', 'content-range', 'vary'];
const PASS_REQUEST_HEADERS = ['accept', 'accept-language', 'content-type', 'range', 'if-none-match',
  'if-modified-since', 'x-requested-with', 'cache-control', 'pragma'];

async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY_BYTES) throw httpError(413, 'Request body too large.');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function readLimited(body) {
  const chunks = []; let size = 0;
  for await (const c of Readable.fromWeb(body)) {
    size += c.length;
    if (size > MAX_REWRITE_BYTES) throw httpError(502, 'Page is too large to display.');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function handleProxy(req, res, target) {
  await assertAllowedHost(target);

  // Drop our own token param if it was carried along.
  target.searchParams.delete('zwb_token');

  const headers = { 'user-agent': USER_AGENT };
  for (const h of PASS_REQUEST_HEADERS) if (req.headers[h]) headers[h] = req.headers[h];
  const cookie = upstreamCookieHeader(req);
  if (cookie) headers.cookie = cookie;

  const refUrl = req.headers.referer ? fromProxyPath(safePath(req.headers.referer)) : null;
  if (refUrl) headers.referer = refUrl.href;
  if (req.headers.origin) headers.origin = (refUrl || target).origin;

  const method = req.method.toUpperCase();
  const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req);

  let upstream;
  try {
    upstream = await fetch(target, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw httpError(502, `Could not reach ${target.host}: ${e.cause?.code || e.message}`);
  }

  const outHeaders = {};
  for (const h of PASS_RESPONSE_HEADERS) {
    const v = upstream.headers.get(h);
    if (v) outHeaders[h] = v;
  }
  const setCookies = (upstream.headers.getSetCookie?.() || [])
    .map(sc => rewriteSetCookie(sc, target)).filter(Boolean);

  // Redirects: send the browser to the proxied location.
  const loc = upstream.headers.get('location');
  if (upstream.status >= 300 && upstream.status < 400 && loc) {
    outHeaders.location = rewriteUrl(loc, target.href);
    if (setCookies.length) outHeaders['set-cookie'] = setCookies;
    res.writeHead(upstream.status, outHeaders);
    return res.end();
  }

  const ct = (upstream.headers.get('content-type') || '').toLowerCase();
  const isHtml = ct.includes('text/html') || ct.includes('application/xhtml');
  const isCss = ct.includes('text/css');

  if (isHtml) setCookies.push(`${ORIGIN_COOKIE}=${encodeURIComponent(target.origin)}; Path=/; ${COOKIE_FLAGS}`);
  if (setCookies.length) outHeaders['set-cookie'] = setCookies;
  outHeaders['x-content-type-options'] = 'nosniff';
  outHeaders['referrer-policy'] = 'same-origin';

  if (method === 'HEAD' || !upstream.body || upstream.status === 204 || upstream.status === 304) {
    res.writeHead(upstream.status, outHeaders);
    return res.end();
  }

  if (isHtml || isCss) {
    const bytes = await readLimited(upstream.body);
    const text = decodeText(bytes, ct);
    const rewritten = isHtml ? rewriteHtml(text, target) : rewriteCss(text, target.href);
    outHeaders['content-type'] = (isHtml ? 'text/html' : 'text/css') + '; charset=utf-8';
    delete outHeaders.etag; // content changed
    res.writeHead(upstream.status, outHeaders);
    return res.end(rewritten);
  }

  // Everything else (images, JS, fonts, video, downloads) is streamed as-is.
  res.writeHead(upstream.status, outHeaders);
  Readable.fromWeb(upstream.body).on('error', () => res.destroy()).pipe(res);
}

function safePath(u) { try { return new URL(u, 'http://x').pathname + new URL(u, 'http://x').search; } catch { return ''; } }

function isAuthorized(req, url) {
  if (!ACCESS_TOKEN) return { ok: true };
  const q = url.searchParams.get('zwb_token');
  if (q && q === ACCESS_TOKEN) return { ok: true, setCookie: true };
  return { ok: getCookie(req, AUTH_COOKIE) === ACCESS_TOKEN };
}

function sendStatic(res, file, type) {
  fs.readFile(path.join(PUBLIC_DIR, file), (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
    res.end(data);
  });
}

function errorPage(res, status, message) {
  const safe = String(message).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:system-ui,sans-serif;padding:40px;color:#333;text-align:center">
<h2 style="margin:0 0 8px">تعذّر فتح الصفحة · Could not open page</h2><p>${safe}</p></body>`);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  try {
    if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }

    const auth = isAuthorized(req, url);
    if (!auth.ok) return errorPage(res, 401, 'Access token missing or invalid. Open the browser with ?zwb_token=YOUR_TOKEN');
    if (auth.setCookie) {
      res.setHeader('set-cookie', `${AUTH_COOKIE}=${encodeURIComponent(ACCESS_TOKEN)}; Path=/; HttpOnly; ${COOKIE_FLAGS}; Max-Age=2592000`);
    }

    if (url.pathname === '/' || url.pathname === '/index.html') return sendStatic(res, 'index.html', 'text/html; charset=utf-8');

    if (url.pathname === '/go') {
      const t = normalizeUserInput(url.searchParams.get('url'));
      if (!t) return errorPage(res, 400, 'Invalid address.');
      res.writeHead(302, { location: toProxy(t.href) });
      return res.end();
    }

    if (url.pathname.startsWith('/p/')) {
      const target = fromProxyPath(req.url);
      if (!target) return errorPage(res, 400, 'Invalid proxied URL.');
      return await handleProxy(req, res, target);
    }

    // Root-relative URL that escaped rewriting (e.g. set by JavaScript):
    // map it back to the site the user is currently on.
    const ref = req.headers.referer ? fromProxyPath(safePath(req.headers.referer)) : null;
    const origin = ref ? ref.origin : getCookie(req, ORIGIN_COOKIE);
    if (origin) {
      res.writeHead(307, { location: toProxy(new URL(req.url, origin).href) });
      return res.end();
    }
    return errorPage(res, 404, 'Not found.');
  } catch (e) {
    if (!res.headersSent) return errorPage(res, e.status || 500, e.message || 'Error');
    res.destroy();
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Zoho Web Browser proxy listening on :${PORT}${ACCESS_TOKEN ? ' (token required)' : ' (WARNING: no ACCESS_TOKEN set)'}`);
  });
}

module.exports = { server, rewriteHtml, rewriteCss, rewriteUrl, toProxy, fromProxyPath, rewriteSetCookie, isPrivateIp };
