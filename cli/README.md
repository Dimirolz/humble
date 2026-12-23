# humble-analytics

I made humble to see which posts people read and who sent them. It counts detected AI agents separately and uses no cookies. It runs in your Cloudflare account. The free plan suits a small blog (100,000 Worker requests a day across the account).

## Install

Use Node 22.19 or newer. In your blog repo, **outside the published folder** (the installer saves keys in `.humble/`), run

```sh
npx humble-analytics init
```

Sign in to Cloudflare, let the installer add a script to your layout, then publish the blog and open a page. Claude Code connects automatically if installed. Use `--agent none` to skip it.

The dashboard is private. Keep the link from `npx humble-analytics link` to yourself. It contains your owner key.

Try `npx humble-analytics init --local` without an account. Don't publish the local script. Stop with `npx humble-analytics stop`. Going live with `npx humble-analytics init --deploy` starts the count at zero.

Update in the same folder with `npx humble-analytics@latest init`. Deleting the Worker erases your data. [Export and removal](https://github.com/Dimirolz/humble-analytics#remove-it-completely) · [Agent instructions](https://github.com/Dimirolz/humble-analytics/blob/main/agent/llms.txt) (the JSON contains keys, keep it private) · [All commands](https://github.com/Dimirolz/humble-analytics/blob/main/docs/INSTALL.md)

MIT. I don't offer support. Forks welcome.
