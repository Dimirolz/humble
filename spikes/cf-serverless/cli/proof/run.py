#!/usr/bin/env python3
# The onboarding proof: a new user runs `npx humble-analytics init --local` in a fresh blog folder, with a
# fresh npm cache and a fresh HOME (so npx downloads everything and Claude Code starts unconfigured). The terminal
# is a real pty, recorded as an asciicast v2 file; prompts are answered after a 1.5 s "read" pause. When the CLI
# says it is waiting, cli/proof/browser.mjs opens the owner's dashboard and then the blog in Chrome.
#   python3 -I cli/proof/run.py TGZ WORKDIR CHROME OUTDIR
import json, os, pty, re, select, shutil, subprocess, sys, time

tgz, work, chrome, out = sys.argv[1:5]
here = os.path.dirname(os.path.abspath(__file__))
shutil.rmtree(work, ignore_errors=True)
blog, home = os.path.join(work, "blog"), os.path.join(work, "home")
os.makedirs(blog); os.makedirs(home); os.makedirs(out, exist_ok=True)
os.makedirs(os.path.join(blog, "src/layouts"))
open(os.path.join(blog, "index.html"), "w").write('<!doctype html>\n<html>\n  <head>\n    <meta charset="utf-8">\n    <title>My blog</title>\n  </head>\n  <body><h1>Hello</h1><p>First post.</p></body>\n</html>\n')
env = dict(os.environ, HOME=home, CLAUDE_CONFIG_DIR=os.path.join(home, ".claude"), npm_config_cache=os.path.join(work, "npm-cache"), TERM="xterm-256color", COLUMNS="110", LINES="34")
srv = subprocess.Popen([sys.executable, "-m", "http.server", "8090", "--bind", "127.0.0.1"], cwd=blog, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
cmd = ["npx", "--yes", "--package", tgz, "humble-analytics", "init", "--local"]
shown = "$ npx humble-analytics init --local\r\n"
events, human, marks = [[0.0, "o", shown]], [], {}
t0 = time.time()
pid, fd = pty.fork()
if pid == 0:
    os.chdir(blog)
    os.execvpe(cmd[0], cmd, env)
buf, answered, browser = "", set(), None
def answer(key, text):
    time.sleep(1.5)
    human.append({"at_s": round(time.time() - t0, 1), "prompt": key, "typed": text.strip() or "(Enter)"})
    os.write(fd, text.encode())
while True:
    r, _, _ = select.select([fd], [], [], 0.2)
    if r:
        try: data = os.read(fd, 4096).decode("utf-8", "replace")
        except OSError: break
        if not data: break
        events.append([round(time.time() - t0, 3), "o", data]); buf += data
    if "hostname" in buf and "host" not in answered: answered.add("host"); answer("site hostname", "myblog.test\r")
    if "Add the snippet to" in buf and "patch" not in answered: answered.add("patch"); answer("patch index.html?", "\r")
    if "waiting for the first view" in buf and browser is None:
        marks["ready_s"] = round(time.time() - t0, 1)
        link = re.search(r"(http://localhost:\d+/_a/\S*#token=\S+)", buf).group(1)
        browser = subprocess.Popen(["node", os.path.join(here, "browser.mjs"), chrome, link, "http://localhost:8090/", out], stdout=subprocess.PIPE, text=True)
    if "first view counted" in buf and "first_s" not in marks: marks["first_s"] = round(time.time() - t0, 1)
    try:
        p, st = os.waitpid(pid, os.WNOHANG)
        if p and not r: break
    except ChildProcessError: break
marks["exit_s"] = round(time.time() - t0, 1)
b = json.loads(browser.communicate(timeout=120)[0]) if browser else None
srv.terminate()
with open(os.path.join(out, "install.cast"), "w") as f:
    f.write(json.dumps({"version": 2, "width": 110, "height": 34, "timestamp": int(t0), "title": "npx humble-analytics init --local (fresh npm cache)"}) + "\n")
    for e in events: f.write(json.dumps(e) + "\n")
res = {"marks": marks, "human": human, "browser": b, "visit_to_counted_s": round(marks["first_s"] - (b["visit_at"] / 1000 - t0), 1) if b and "first_s" in marks else None}
json.dump(res, open(os.path.join(out, "timing.json"), "w"), indent=1)
print(json.dumps(res, indent=1))
