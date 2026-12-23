# humble

> Cookieless web analytics that runs on the site owner's own server: one program, plain files. This file is served
> next to the dashboard (`<base>/_a/llms.txt`). It tells an agent how to read the numbers.

## Install
humble is one Linux program (`humble`). On the server, as root: `humble setup --site <hostname> --systemd`, then send
`/_a/*` of the blog's web server to `127.0.0.1:8787`, then put the printed `<script>` line into every page before
`</head>`. The whole guide with the Caddy and nginx lines is docs/VPS.md of https://github.com/Dimirolz/humble.
- `humble token create --scope annotate --name <agent>` makes a key for an agent and prints the MCP command.
- Check it: open a page of the blog in a real browser and call `realtime`. curl, empty or non-browser user agents and
  hits without JavaScript are dropped as bots by design, and an automated browser (headless Chrome, Playwright, an
  agent's browser: `navigator.webdriver`, a `HeadlessChrome` UA, a rewritten UA) counts as an AI agent, not a view.

