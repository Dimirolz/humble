# humble

Simple visitor analytics for a small blog. No cookies, free, and it runs in your own Cloudflare account.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/dashboard-dark.png">
  <source media="(max-width: 600px)" srcset="docs/dashboard-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="docs/dashboard-wide-dark.png">
  <img src="docs/dashboard-wide-light.png" alt="Bread Notes had 2,561 visitors in 30 days. Two notes mark busy days on the chart.">
</picture>

*Invented numbers.*

## Install

There is no npm package yet, so from a clone. You need Node 22.19+ and a Cloudflare account.

```sh
git clone https://github.com/Dimirolz/humble-analytics ~/humble-analytics
cd ~/humble-analytics && npm ci && npm run build
cd ~/my-blog    # your blog's folder
node ~/humble-analytics/cli/humble.mjs init
```

To look around first without Cloudflare, add `--local` to the last line.

**If your web server publishes the blog's folder as it is, run the last line in the folder above it.** Otherwise the keys
in `.humble/` would be public.

## More

- [Installing, updating and removing](docs/INSTALL.md)
- [What is stored, and the limits](docs/DATA.md). There is no backup outside Cloudflare.
- [API](docs/API.md), [guide for agents](agent/llms.txt), [map of the code](AGENTS.md)

I made this for my own blog. No support; forks welcome. [MIT](LICENSE), with [parts by others](THIRD_PARTY_NOTICES.md).
