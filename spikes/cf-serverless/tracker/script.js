// humble tracker: cookieless, no storage, no fingerprinting beyond what the server hashes per day.
//   <script defer src="https://dimailin.com/_a/script.js" data-site="dimailin.com"></script>
// Options: data-api (endpoint; default: next to the script), data-dnt (respect Do Not Track and Global
// Privacy Control), data-allow-local (count localhost). SPA and Astro view transitions: history.pushState,
// replaceState with a new path, popstate and astro:page-load are all covered; each path counts once.
// Custom events: humble("signup", {plan: "free"}).
(function (w, d) {
  var s = d.currentScript, n = w.navigator, last;
  if (!s || w.humble) return; // loaded twice (e.g. a re-run script after a view transition)
  var api = s.getAttribute("data-api") || new URL("api/event", s.src).href;
  var site = s.getAttribute("data-site") || location.hostname;
  function off() {
    return (s.hasAttribute("data-dnt") && (n.doNotTrack == "1" || n.globalPrivacyControl)) ||
      (/^(localhost|127\.|\[::1\])/.test(location.hostname) && !s.hasAttribute("data-allow-local")) ||
      n.webdriver && !s.hasAttribute("data-allow-local");
  }
  function send(name, props) {
    if (off()) return;
    var x = w.innerWidth;
    var b = JSON.stringify({ d: site, u: location.href, r: d.referrer || null, s: x < 576 ? "mobile" : x < 992 ? "tablet" : "desktop", n: name, p: props });
    try {
      if (n.sendBeacon && n.sendBeacon(api, b)) return; // a string body is text/plain: no CORS preflight
      fetch(api, { method: "POST", body: b, keepalive: true, credentials: "omit" });
    } catch (e) {}
  }
  function pv() {
    var p = location.pathname + location.search;
    if (p === last) return;
    last = p;
    send();
  }
  function hook(k) {
    var f = history[k];
    history[k] = function () { var r = f.apply(this, arguments); pv(); return r; };
  }
  hook("pushState");
  hook("replaceState");
  w.addEventListener("popstate", pv);
  d.addEventListener("astro:page-load", pv);
  w.humble = send;
  pv();
})(window, document);
