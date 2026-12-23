# humble on your own server

One Linux program with the tracker, the dashboard, the API and the storage. It needs no database, Node or Docker. It
shows the same dashboard as the Cloudflare version. You need a Linux server with a web server that already serves
your blog over HTTPS, and root on it.

## 1. Build the program

There are no ready files to download yet. On any computer with Node 22.19+ and [Rust](https://rustup.rs), not
necessarily the server:

```sh
git clone https://github.com/Dimirolz/humble && cd humble
npm ci && npm run build && node targets/vps/gen.mjs
cd targets/vps && cargo build --release --target x86_64-unknown-linux-musl
```

For an ARM server write `aarch64` instead of `x86_64`. The result is one static file of about 4 MB:
`target/x86_64-unknown-linux-musl/release/humble`. Copy it to the server, for example
`scp target/x86_64-unknown-linux-musl/release/humble root@blog.example.com:`.

## 2. Set it up

On the server, as root, in the folder with the file:

```sh
chmod +x humble
./humble setup --site blog.example.com --tz Europe/Berlin --systemd
```

This copies the program to `/usr/local/bin/humble`, makes a system user `humble` and the data directory
`/var/lib/humble`, and starts a service that also starts at boot. Without `--tz` it takes the server's time zone.

It prints a link with **your key, once**. Save it. Whoever has it can read everything.

No systemd? Leave out `--systemd` and keep `humble serve` running with what you have.

## 3. Send `/_a/` to it

humble listens on `127.0.0.1:8787` only. Your web server passes the path `/_a/` on and keeps doing HTTPS.

**Caddy**, inside the blog's block:

```
handle /_a/* {
	log_skip
	reverse_proxy 127.0.0.1:8787
}
```

Caddy before 2.8, such as the one in Ubuntu 24.04, calls the second line `skip_log`.

**nginx**, inside the blog's `server { … }`:

```
location /_a/ {
    access_log off;
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

Reload it (`systemctl reload caddy` or `systemctl reload nginx`).

`log_skip` and `access_log off` keep `/_a/` out of the access log, which would hold every reader's IP address and user
agent (the browser's full name). [What your web server still logs](#what-your-web-server-logs) is below.

## 4. Add the script

In every page, before `</head>`:

```html
<script defer src="/_a/script.js" data-site="blog.example.com"></script>
```

Open a page of your blog, then the link from step 2. Your visit is there.

## Everyday things

| | |
|---|---|
| Another site | `sudo humble setup --site other.example.com`, then steps 3 and 4 for it. Same key, same service |
| Let everyone see the totals | `sudo humble setup --site blog.example.com --public`; private again: `"public": false` in `config.json` |
| Lost the key | `sudo humble key` makes a new one, the old one stops working |
| A key for an AI agent | `sudo humble token create --scope annotate --name claude` prints the command for Claude Code; `humble token list`, `humble token revoke <id>` |
| Update | build the new file, copy it to the server, `sudo ./humble setup --site blog.example.com --systemd` |
| The log | `journalctl -u humble` |

Settings are in `/var/lib/humble/config.json`. The running server reads a changed file within a second; only `listen`
needs `systemctl restart humble`.

- `url_params`: query parameters to keep in page addresses, for example `["id"]`. All but `utm_*` are cut otherwise.
- `bot_networks`: `"cloud"` leaves out hits from the big clouds, `"strict"` also those from hosting companies, `"off"` none.
- `trusted_proxies`: which direct peers may say who the visitor is. Change it only if your web server is on another
  machine or behind a CDN: add its networks, or every visitor will have the CDN's address.

## Backup

```sh
sudo humble backup /root/humble-backup.tar
```

One consistent copy of everything but the daily salts, also while the server runs. The file has your key's hash and
all the numbers: keep it private. To restore, on a server where humble is set up:

```sh
systemctl stop humble
rm -r /var/lib/humble && mkdir -m 700 /var/lib/humble
tar -xf /root/humble-backup.tar -C /var/lib/humble && chown -R humble:humble /var/lib/humble
systemctl start humble
```

The salts are not in the copy, so readers who already came that day count once more.

## What it stores, and where

[The same things as the Cloudflare version](DATA.md): no cookies, no IP addresses, a visitor's hash that changes every
day. Everything is plain files in `/var/lib/humble`.

- A view is confirmed only when it is safely on the disk, so a crash or a power cut loses no confirmed view. The
  counts of dropped bots are saved within a second.
- If the disk is full, new views are not counted until there is space. What is stored stays readable.
- If a stored file is damaged, humble says which one and does not start, instead of showing wrong numbers.
- The salt of a day is a file of its own. It is deleted about three days later and is never in a backup.

### What your web server logs

humble uses a reader's IP address and user agent to count them, and writes neither of them to its files or its log. It
keeps only what it works out from them: the day's hash, the country, "Chrome 142". The web server in front of it sees both, and may
write them down:

- **nginx** keeps an access log unless you turned it off: the address, the page and the user agent of every request.
  The lines above take only `/_a/` out of it. Requests for your blog's own pages stay in it.
- **Caddy** has no access log unless your configuration has a `log` line. With one, the same is true.
- **Errors:** when humble does not answer, for example during a restart, both write the failed request with the address
  into their error log, Caddy also the user agent. To stop it, and lose these messages: in nginx add
  `error_log /dev/null;` to the same `location`; in Caddy put this at the top of the Caddyfile, for all sites:

  ```
  {
  	log {
  		exclude http.log.error
  	}
  }
  ```

A CDN or a hosting company in front of your server may keep logs too.

**Countries** come from a list inside the program: IP to Country Lite by [DB-IP](https://db-ip.com), CC BY 4.0. No
address is sent anywhere. The list is as old as the program: update humble once in a while. **Cities** stay empty unless
you add a database in the MMDB format, such as [DB-IP City Lite](https://db-ip.com/db/download/ip-to-city-lite) (about
120 MB). Unpack it to `/var/lib/humble/geo.mmdb` and restart. It then gives the countries too.

## Remove it

Delete the script line and the web server's lines, then:

```sh
systemctl disable --now humble
rm -r /etc/systemd/system/humble.service /usr/local/bin/humble /var/lib/humble
userdel humble
```
