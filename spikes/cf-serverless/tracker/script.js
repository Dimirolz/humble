// humble tracker (cookieless). <script defer data-site="my-blog" src="https://YOUR-WORKER/script.js"></script>
// Sends {d: site, u: url, r: referrer, s: screen class} as text/plain (no CORS preflight), plus
// window.humble("event_name", {props}) for custom events. Based on humble's script.js.
(function () {
  var s = document.currentScript;
  if (!s) return;
  var endpoint = s.getAttribute("data-api") || new URL(s.src).origin + "/api/event";
  var site = s.getAttribute("data-site") || location.hostname;
  function screen() {
    var w = window.innerWidth;
    return w <= 480 ? "mobile" : w <= 1024 ? "tablet" : "desktop";
  }
  function send(name, props) {
    if (/^localhost$|^127\./.test(location.hostname) && !s.hasAttribute("data-allow-local")) return;
    var d = { d: site, u: location.href, r: document.referrer || undefined, s: screen() };
    if (name) { d.n = name; if (props) d.p = props; }
    var body = JSON.stringify(d);
    if (navigator.sendBeacon && navigator.sendBeacon(endpoint, new Blob([body], { type: "text/plain" }))) return;
    var x = new XMLHttpRequest();
    x.open("POST", endpoint, true);
    x.setRequestHeader("Content-Type", "text/plain");
    x.send(body);
  }
  var last;
  function pageview() {
    if (last === location.pathname + location.search) return;
    last = location.pathname + location.search;
    send();
  }
  var push = history.pushState;
  if (push) {
    history.pushState = function () { push.apply(this, arguments); pageview(); };
    addEventListener("popstate", pageview);
  }
  window.humble = function (name, props) { send(name, props); };
  pageview();
})();
