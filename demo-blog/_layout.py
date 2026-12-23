# Generates the fake blog (run once; output committed): 3 pages + a "news" page that links in with UTMs.
import pathlib
root = pathlib.Path(__file__).parent
TAG = '<script defer src="http://127.0.0.1:8787/_a/script.js" data-site="dimailin.com" data-allow-local data-outbound data-files></script>'
ROUTER = r"""<script>
// a tiny Astro-ClientRouter look-alike: swap <main>, pushState, then fire astro:page-load
document.addEventListener("click", async (e) => {
  const a = e.target.closest("a[href^='/']");
  if (!a || /\.(?!html$)\w+$/.test(a.pathname)) return; // files load normally, like Astro's router
  e.preventDefault();
  const html = await (await fetch(a.href)).text();
  const doc = new DOMParser().parseFromString(html, "text/html");
  document.querySelector("main").replaceWith(doc.querySelector("main"));
  document.title = doc.title;
  history.pushState({}, "", a.href);
  document.dispatchEvent(new Event("astro:page-load"));
});
addEventListener("popstate", async () => {
  const doc = new DOMParser().parseFromString(await (await fetch(location.href)).text(), "text/html");
  document.querySelector("main").replaceWith(doc.querySelector("main"));
});
</script>"""
pages = {
  "index.html": ("Dima's blog", "<h1>Hello</h1><p>Posts:</p><ul><li><a id=p1 href='/posts/first.html'>First post</a></li><li><a id=p2 href='/posts/second.html'>Second post</a></li></ul>"),
  "posts/first.html": ("First post", "<h1>First post</h1><p>Words.</p><button id=sub onclick=\"humble('subscribe', {via: 'rss'})\">Subscribe</button><p><a id=home href='/'>Home</a> <a id=p2 href='/posts/second.html'>Next</a></p><p><a id=out href='http://other.test:4321/news.html'>a friend's blog</a> <a id=pdf href='/files/guide.pdf#page=2'>the guide (PDF)</a></p>"),
  "posts/second.html": ("Second post", "<h1>Second post</h1><p>More words.</p><p><a id=home href='/'>Home</a> <a id=p1 href='/posts/first.html'>Previous</a></p>"),
}
for name, (title, body) in pages.items():
    (root / name).write_text(f"<!doctype html><html><head><meta charset=utf-8><meta name=viewport content='width=device-width'><title>{title}</title>{TAG}</head><body><main>{body}</main>{ROUTER}</body></html>\n")
(root / "news.html").write_text("<!doctype html><title>news</title><a id=plain href='http://blog.test:4321/posts/first.html'>a link</a> <a id=utm href='http://blog.test:4321/?utm_source=newsletter&utm_medium=email&utm_campaign=nov'>newsletter</a>\n")
