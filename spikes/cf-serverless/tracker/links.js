// humble tracker add-on: outbound links and file downloads, loaded by script.js only when its tag has
// data-outbound or data-files (so sites that do not ask pay no bytes). Clicks (and middle clicks) on links
// send custom events through window.humble with the URL (without #fragment) as the prop "url":
//   "Outbound Link: Click" for links to another host (data-outbound),
//   "File Download" for links whose path ends in a listed extension (data-files="pdf,zip"; empty: a default list).
// The dashboard API lists the URLs: POST /api/v1/list {dim: "outbound" | "download"}.
(function (w, d) {
  var s = d.querySelector("script[data-outbound],script[data-files]"), L = location;
  if (!s || !w.humble || w.humbleLinks) return;
  w.humbleLinks = 1;
  var ob = s.hasAttribute("data-outbound"), fl = s.getAttribute("data-files");
  var ext = new RegExp("\\.(" + (fl || "pdf,zip,dmg,exe,apk,csv,xlsx?,docx?,pptx?,epub,mp3,mp4,7z,rar").replace(/,/g, "|") + ")$", "i");
  ["click", "auxclick"].forEach(function (k) {
    d.addEventListener(k, function (e) {
      var a = e.target.closest && e.target.closest("a[href]"), u = a && a.href.split("#")[0];
      if (!a || e.button > 1 || !/^http/.test(u)) return;
      if (fl != null && ext.test(a.pathname)) w.humble("File Download", { url: u });
      else if (ob && a.host != L.host) w.humble("Outbound Link: Click", { url: u });
    }, true);
  });
})(window, document);
