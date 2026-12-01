/* Injected into every proxied HTML page. Keeps JavaScript-driven navigation
 * and requests inside the proxy, and tells the browser UI where we are.
 * window.__ZWB__ = { url: "<real page url>", base: "<real base url>" } is set by the server. */
(function () {
  'use strict';
  if (window.__ZWB_INSTALLED__) return;
  window.__ZWB_INSTALLED__ = true;
  var C = window.__ZWB__ || {};
  var real = new URL(C.url || location.href);
  var realBase = C.base || real.href;
  var here = location.origin;

  function toProxy(u) {
    if (u == null) return u;
    var s = String(u);
    if (!s || /^(#|javascript:|data:|blob:|about:|mailto:|tel:)/i.test(s.trim())) return u;
    var abs;
    try {
      // URLs already pointing at our own origin (e.g. "/api" resolved by the browser)
      abs = new URL(s, location.href);
      if (abs.origin === here) {
        if (/^\/(p\/|__zwb)/.test(abs.pathname)) return abs.pathname + abs.search + abs.hash;
        abs = new URL(abs.pathname + abs.search + abs.hash, real.origin);
      } else {
        abs = new URL(s, realBase);
      }
    } catch (e) { return u; }
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return u;
    return '/p/' + abs.protocol.slice(0, -1) + '/' + abs.host + abs.pathname + abs.search + abs.hash;
  }
  window.__zwbProxy = toProxy;

  // fetch / XHR / sendBeacon
  var oFetch = window.fetch;
  if (oFetch) {
    window.fetch = function (input, init) {
      try {
        if (typeof input === 'string' || input instanceof URL) input = toProxy(String(input));
        else if (input && input.url) input = new Request(toProxy(input.url), input);
      } catch (e) { /* keep original */ }
      return oFetch.call(this, input, init);
    };
  }
  var oOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u) {
    var args = Array.prototype.slice.call(arguments);
    args[1] = toProxy(u);
    return oOpen.apply(this, args);
  };
  if (navigator.sendBeacon) {
    var oBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (u, d) { return oBeacon(toProxy(u), d); };
  }

  // window.open, history API
  var oWinOpen = window.open;
  window.open = function (u, name, feat) {
    if (name === '_top' || name === '_parent') name = '_self';
    return oWinOpen.call(window, u ? toProxy(u) : u, name, feat);
  };
  ['pushState', 'replaceState'].forEach(function (k) {
    var o = history[k];
    history[k] = function (state, title, u) {
      var r = o.call(history, state, title, u == null ? u : toProxy(u));
      report();
      return r;
    };
  });

  // Property setters on elements created by scripts (img.src = ..., a.href = ...)
  function hook(proto, prop) {
    if (!proto) return;
    var d = Object.getOwnPropertyDescriptor(proto, prop);
    if (!d || !d.set) return;
    Object.defineProperty(proto, prop, {
      configurable: true, enumerable: d.enumerable,
      get: d.get, set: function (v) { d.set.call(this, toProxy(v)); }
    });
  }
  [['HTMLImageElement', 'src'], ['HTMLScriptElement', 'src'], ['HTMLIFrameElement', 'src'],
   ['HTMLSourceElement', 'src'], ['HTMLMediaElement', 'src'], ['HTMLEmbedElement', 'src'],
   ['HTMLTrackElement', 'src'], ['HTMLInputElement', 'src'], ['HTMLAnchorElement', 'href'],
   ['HTMLLinkElement', 'href'], ['HTMLAreaElement', 'href'], ['HTMLFormElement', 'action'],
   ['HTMLObjectElement', 'data']].forEach(function (p) {
    var ctor = window[p[0]];
    if (ctor) hook(ctor.prototype, p[1]);
  });
  var oSetAttr = Element.prototype.setAttribute;
  var URL_ATTR = /^(src|href|action|formaction|poster|data)$/i;
  Element.prototype.setAttribute = function (n, v) {
    if (URL_ATTR.test(n)) v = toProxy(v);
    else if (/^target$/i.test(n) && /^_(top|parent)$/i.test(v)) v = '_self';
    return oSetAttr.call(this, n, v);
  };

  // Safety net for clicks / form submits that escaped rewriting.
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    var raw = a.getAttribute('href');
    var fixed = toProxy(raw);
    if (fixed !== raw) oSetAttr.call(a, 'href', fixed);
    if (/^_(top|parent)$/i.test(a.target)) a.target = '_self';
  }, true);
  document.addEventListener('submit', function (e) {
    var f = e.target;
    if (f && f.getAttribute) {
      var act = f.getAttribute('action') || real.href;
      oSetAttr.call(f, 'action', toProxy(act));
      if (/^_(top|parent)$/i.test(f.target)) f.target = '_self';
    }
  }, true);

  // A service worker on the proxy origin would hijack every site — refuse it.
  if (navigator.serviceWorker) {
    try {
      navigator.serviceWorker.register = function () { return Promise.reject(new Error('Disabled by proxy')); };
    } catch (e) { /* ignore */ }
  }

  // Tell the surrounding browser UI (parent frame) where we are.
  function currentRealUrl() {
    var m = /^\/p\/(https?)\/([^/?#]+)(.*)$/.exec(location.pathname + location.search + location.hash);
    return m ? m[1] + '://' + m[2] + (m[3] || '/') : real.href;
  }
  function report() {
    try {
      if (window.parent !== window) {
        window.parent.postMessage({ type: 'zwb:nav', url: currentRealUrl(), title: document.title }, '*');
      }
    } catch (e) { /* ignore */ }
  }
  window.addEventListener('DOMContentLoaded', report);
  window.addEventListener('hashchange', report);
  window.addEventListener('popstate', report);
})();
