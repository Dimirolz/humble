// humble tracker: sets no cookies and writes nothing to the browser's storage. The server makes a hash of the IP and the
// User-Agent with a salt that changes every day.
//   <script defer src="/_a/script.js" data-site="blog.example.com"></script>
// Options: data-api (endpoint; default: next to the script), data-dnt (respect Do Not Track and Global
// Privacy Control), data-allow-local (count localhost), data-outbound (clicks on links to other sites:
// event "Outbound Link: Click" {url}), data-files (clicks on file links: event "File Download" {url}; the
// value lists extensions, e.g. data-files="pdf,zip"; empty: a default list). Either loads links.js. SPA and Astro view transitions:
// history.pushState, replaceState with a new path, popstate and astro:page-load are all covered; each path
// counts once. A page load (and astro:page-load) also sends document.title. Custom events:
// humble("signup", {plan: "free"}). localStorage.humble_ignore set (the dashboard's "Don't count this
// browser"): nothing is sent from this browser. Automated sessions are sent, not skipped: w = 1 when
// navigator.webdriver is set, | 2 when Chromium's userAgentData brands disagree with navigator.userAgent (empty, or
// another Chromium version: a User-Agent rewritten by CDP or --user-agent). The Worker counts them as AI agents.
(function (w, d) {
  var s = d.currentScript, n = w.navigator, L = location, last;
  if (!s || w.humble) return; // loaded twice (e.g. a re-run script after a view transition)
  function A(k) { return s.getAttribute("data-" + k); }
  var api = A("api") || new URL("api/event", s.src).href;
  var site = A("site") || L.hostname;
  var local = A("allow-local") != null;
  // z: automation signals (see the header); a Chromium without brands, or with another version, had its UA rewritten
  var B = (n.userAgentData || 0).brands, z = n.webdriver ? 1 : 0;
  if (B) {
    if (!B.length) z |= 2;
    B.map(function (b) { if (b.brand == "Chromium" && n.userAgent.indexOf("Chrome/" + b.version + ".") < 0) z |= 2; });
  }
  function send(name, props, title) {
    try {
      if (localStorage.humble_ignore) return;
    } catch (e) {}
    if ((A("dnt") != null && (n.doNotTrack == "1" || n.globalPrivacyControl)) || (/^(localhost|127\.|\[::1\])/.test(L.hostname) && !local)) return;
    var x = w.innerWidth;
    var b = JSON.stringify({ d: site, u: L.href, r: d.referrer || null, s: x < 576 ? "mobile" : x < 992 ? "tablet" : "desktop", n: name, p: props, t: title, w: z || undefined });
    try {
      if (n.sendBeacon && n.sendBeacon(api, b)) return; // a string body is text/plain: no CORS preflight
      fetch(api, { method: "POST", body: b, keepalive: true, credentials: "omit" });
    } catch (e) {}
  }
  // t: a full page load knows its title; after pushState the app may not have set the new one yet
  function pv(t) {
    var p = L.pathname + L.search;
    if (p === last) return;
    last = p;
    send(null, null, t === 1 ? d.title : null);
  }
  function hook(k) {
    var f = history[k];
    history[k] = function () { var r = f.apply(this, arguments); pv(); return r; };
  }
  hook("pushState");
  hook("replaceState");
  w.addEventListener("popstate", pv);
  d.addEventListener("astro:page-load", function () { pv(1); });
  // outbound links and file downloads (opt-in): their listener is links.js, loaded only for sites that ask
  if (A("outbound") != null || A("files") != null) {
    var e = d.createElement("script");
    e.src = new URL("links.js", s.src);
    d.head.appendChild(e);
  }
  w.humble = send;
  pv(1);
})(window, document);
