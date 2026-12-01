'use strict';
// Run: npm test   (spins up a fake "website" on 127.0.0.1 and the proxy in front of it)
process.env.ALLOW_PRIVATE_NETWORKS = '1';
process.env.ACCESS_TOKEN = 'tok';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { server, rewriteHtml, isPrivateIp, rewriteSetCookie } = require('../server');

let site, sitePort, proxyPort;

test.before(async () => {
  site = http.createServer((req, res) => {
    if (req.url === '/old') { res.writeHead(301, { location: '/new' }); return res.end(); }
    if (req.url === '/arabic') {
      res.writeHead(200, { 'content-type': 'text/html; charset=windows-1256' });
      return res.end(Buffer.from([0x3c, 0x70, 0x3e, 0xe3, 0xd1, 0xcd, 0xc8, 0xc7, 0x3c, 0x2f, 0x70, 0x3e])); // <p>مرحبا</p>
    }
    if (req.url === '/style.css') {
      res.writeHead(200, { 'content-type': 'text/css' });
      return res.end('body{background:url("/img/bg.png")} @import "theme.css";');
    }
    if (req.url === '/echo' && req.method === 'POST') {
      let b = ''; req.on('data', c => (b += c)); req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`got:${b};cookie:${req.headers.cookie || ''}`);
      });
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'x-frame-options': 'DENY',
      'content-security-policy': "frame-ancestors 'none'",
      'set-cookie': ['sid=abc; Path=/; Domain=example.test; HttpOnly; SameSite=Lax'],
    });
    res.end(`<html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'">
      <link rel="stylesheet" href="/style.css" integrity="sha384-xyz"></head>
      <body><a href="/about?a=1&amp;b=2">About</a><a href="sub/page">Rel</a>
      <a href="https://other.test/x" target="_top">Ext</a><img srcset="/a.png 1x, /b.png 2x">
      <form action="/echo" method="post"></form><script>var href = "/keep-me";</script>
      <div style="background:url('/bg.jpg')"></div><a href="#top">hash</a><a href="mailto:a@b.c">m</a></body></html>`);
  });
  await new Promise(r => site.listen(0, '127.0.0.1', r));
  sitePort = site.address().port;
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  proxyPort = server.address().port;
});
test.after(() => { site.close(); server.close(); });

const P = p => `http://127.0.0.1:${proxyPort}${p}`;
const auth = { cookie: 'zwb_t=tok' };

test('requires the access token', async () => {
  assert.strictEqual((await fetch(P('/'))).status, 401);
  const r = await fetch(P('/?zwb_token=tok'));
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('set-cookie'), /zwb_t=tok;.*SameSite=None; Partitioned/);
});

test('strips frame-blocking headers and rewrites links', async () => {
  const r = await fetch(P(`/p/http/127.0.0.1:${sitePort}/`), { headers: auth });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers.get('x-frame-options'), null);
  assert.strictEqual(r.headers.get('content-security-policy'), null);
  const h = await r.text();
  const base = `/p/http/127.0.0.1:${sitePort}`;
  assert.ok(h.includes(`href="${base}/about?a=1&amp;b=2"`), 'root-relative link');
  assert.ok(h.includes(`href="${base}/sub/page"`), 'relative link');
  assert.ok(h.includes('href="/p/https/other.test/x" target="_self"'), 'absolute link + target');
  assert.ok(h.includes(`srcset="${base}/a.png 1x, ${base}/b.png 2x"`), 'srcset');
  assert.ok(h.includes(`action="${base}/echo"`), 'form action');
  assert.ok(h.includes(`url('${base}/bg.jpg')`), 'inline style');
  assert.ok(h.includes('var href = "/keep-me"'), 'script content untouched');
  assert.ok(h.includes('href="#top"') && h.includes('href="mailto:a@b.c"'), 'special links untouched');
  assert.ok(!/integrity=/.test(h), 'integrity removed');
  assert.ok(!/Content-Security-Policy/i.test(h), 'meta CSP removed');
  assert.ok(h.includes('window.__ZWB__='), 'client script injected');
  const cookies = r.headers.getSetCookie();
  assert.ok(cookies.some(c => c.startsWith(`sid=abc; Path=${base}/`) && !/Domain=/i.test(c)), 'cookie rescoped');
});

test('rewrites redirects', async () => {
  const r = await fetch(P(`/p/http/127.0.0.1:${sitePort}/old`), { headers: auth, redirect: 'manual' });
  assert.strictEqual(r.status, 301);
  assert.strictEqual(r.headers.get('location'), `/p/http/127.0.0.1:${sitePort}/new`);
});

test('rewrites CSS', async () => {
  const t = await (await fetch(P(`/p/http/127.0.0.1:${sitePort}/style.css`), { headers: auth })).text();
  assert.ok(t.includes(`url("/p/http/127.0.0.1:${sitePort}/img/bg.png")`));
  assert.ok(t.includes(`@import "/p/http/127.0.0.1:${sitePort}/theme.css"`));
});

test('converts legacy Arabic encodings to UTF-8', async () => {
  const r = await fetch(P(`/p/http/127.0.0.1:${sitePort}/arabic`), { headers: auth });
  assert.match(r.headers.get('content-type'), /utf-8/);
  assert.ok((await r.text()).includes('مرحبا'));
});

test('forwards POST bodies and site cookies, not the access cookie', async () => {
  const r = await fetch(P(`/p/http/127.0.0.1:${sitePort}/echo`), {
    method: 'POST', body: 'q=1', headers: { cookie: 'zwb_t=tok; sid=abc', 'content-type': 'application/x-www-form-urlencoded' },
  });
  assert.strictEqual(await r.text(), 'got:q=1;cookie:sid=abc');
});

test('maps escaped root-relative requests back via Referer', async () => {
  const r = await fetch(P('/api/data?x=1'), {
    headers: { ...auth, referer: P(`/p/https/site.test/page`) }, redirect: 'manual',
  });
  assert.strictEqual(r.status, 307);
  assert.strictEqual(r.headers.get('location'), '/p/https/site.test/api/data?x=1');
});

test('unit: private IP detection', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fd00::1'])
    assert.ok(isPrivateIp(ip), ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700::1111']) assert.ok(!isPrivateIp(ip), ip);
});

test('unit: base href and noscript', () => {
  const h = rewriteHtml('<head><base href="https://cdn.test/assets/"></head><noscript><img src="x.png"></noscript>',
    new URL('https://site.test/page'));
  assert.ok(h.includes('src="/p/https/cdn.test/assets/x.png"'));
  assert.strictEqual((h.match(/window\.__ZWB__=\{/g) || []).length, 1);
  assert.strictEqual(rewriteSetCookie('__Host-a=1; Path=/; Secure', new URL('https://s.test')),
    'a=1; Path=/p/https/s.test/; Secure; SameSite=None; Partitioned');
});
