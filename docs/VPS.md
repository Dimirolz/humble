# humble on your own server

One Linux program with the tracker, the dashboard, the API and the storage. It needs no database, Node or Docker. It
shows the same dashboard as the Cloudflare version. You need a Linux server with a web server that already serves
your blog over HTTPS, and root on it.

## 1. Get the program

On the server, as root:

```sh
url=https://github.com/Dimirolz/humble/releases/latest/download file=humble-linux-$(uname -m)
curl -fLO $url/$file && curl -fLO $url/SHA256SUMS
sha256sum -c --ignore-missing SHA256SUMS && mv $file humble && chmod +x humble
```

It must say `OK`. That is one static file of about 5 MB, for Intel and AMD (`x86_64`) or ARM (`aarch64`). GitHub builds
it from the source of its version ([how](../.github/workflows/release.yml)).

**Or build it yourself**, on any computer with Node 22.19+ and [Rust](https://rustup.rs):

```sh
git clone https://github.com/Dimirolz/humble && cd humble
npm ci && npm run build && node targets/vps/gen.mjs
cd targets/vps && cargo build --release --target x86_64-unknown-linux-musl
```

For an ARM server write `aarch64` instead of `x86_64`. Copy the result to the server:
`scp target/x86_64-unknown-linux-musl/release/humble root@blog.example.com:`.

## 2. Set it up

In the same folder, still as root:

```sh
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

Your web server's access log may hold your readers' IP addresses. The lines above leave `/_a/` out of it.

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
| Update | `sudo humble backup /root/humble-before-update.tar`, get the new file as in step 1, then `sudo ./humble setup --site blog.example.com --systemd` |
| The log | `journalctl -u humble` |

**An older version may not read what a newer one wrote.** 0.7.0 refuses the data once 0.8.0 has opened it. The way back is the
backup from before the update: [restore it](#backup), but run `./humble setup --site blog.example.com --systemd` with the older
file in place of the last line. Views counted since the backup are lost.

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
- After that the day's visitor hashes are deleted too. In raw files a visitor of such a day has a number made up from the
  position in the day instead: it still tells visitors and days apart, but it is not the value from an earlier download.
- Days stored by version 0.7.0 or older lose their hashes by themselves in the first minutes after the update. For 15
  minutes the old files stay beside the new ones, so the data needs up to 60% more space. The older version cannot read the
  data after the update: make a [backup](#backup) first.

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
