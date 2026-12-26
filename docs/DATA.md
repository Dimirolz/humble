# What humble stores, and its limits

## What it counts and stores

For each page view: the time, the page address (without its query, except `utm_*`), the page title, the referring
address, country and city, browser and system with their versions, and whether the screen is a phone, a tablet or a
desktop. Your pages can also send events of their own, such as `humble("signup", { plan: "free" })`, which are stored
with the properties you give them.

- **No cookies.** The script saves nothing in your readers' browsers.
- **No IP addresses in the numbers.** The IP and the browser's full name are hashed with a random salt, and only the hash
  is stored. The salt changes every day at midnight UTC and is deleted about three days later. The same reader has a new
  hash every day, so someone who comes on three days counts as three visitors in a weekly total. The hashes stay in the
  stored data. [On your own server](VPS.md#what-it-stores-and-where) they are deleted together with the salt.
- **Cloudflare** sees your readers' IP addresses, as any host does, because page views go through it. humble turns off
  Cloudflare's request logs for its Worker.
- **Bots** are left out of the numbers. The dashboard does not show them; an agent or the API can tell you how many were
  dropped.
- **AI agents** (ChatGPT's browser, automated Chrome and so on) are counted in a list of their own, never as readers.
- The data is stored in your Cloudflare account. This project has no server and receives nothing.

Your own visits: click "Don't count this browser" at the bottom of the dashboard. If the dashboard is on `workers.dev`,
"Skip my own visits" there shows a line to run in the browser's console on your blog instead.

I can't tell you whether your country's law asks for a notice on your site. The list above is what you would describe.

## Limits

- **There is no backup outside Cloudflare.** If you delete the Worker, the numbers are gone. You can export: the
  dashboard saves its lists as CSV or JSON (up to 1,000 rows each), and `/_a/api/v1/export?day=2026-01-31` with your
  owner key returns one day's events.
- **Cloudflare's free plan allows 100,000 Worker requests a day** for your whole account. A page view takes one. By my
  estimate that is about 2.4 million page views a month if they come evenly, but I have not seen such a site: my own blog
  is small. Above the limit, views are not counted until midnight UTC. Your blog itself keeps working, because only
  `/_a/` goes through the Worker.
- **Storage:** the free plan gives 1 GB per site and 5 GB in total.
- **The counter of dropped bots is late on quiet sites.** It is saved together with the next real visit, so it can lag,
  and a few may be lost.
