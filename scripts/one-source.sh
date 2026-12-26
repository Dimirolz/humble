#!/bin/sh
# The lists of names (agents, bots, referrers, networks) live in core/rules only, the words that make a User-Agent a bot's
# in core/hbcore. Looks for one name of each list in the
# source of every program and fails when it is anywhere but in its one file: somebody has copied a list.
cd "$(dirname "$0")/.." || exit 1
code=0
only() { # NAME FILE
  found=$(git grep -l --untracked -F -e "$1" -- 'core/*/src/*' core/app/data src 'targets/*/src/*' 'targets/*/geo/*.mjs' dashboard tracker scripts 'cli/*.mjs' ':!scripts/one-source.sh')
  [ "$found" = "$2" ] || { echo "\"$1\" should be in $2 only, it is in:" $found; code=1; }
}
only Agent-NovaAct core/rules/src/agents.rs
only news.ycombinator.com core/rules/src/channels.rs
only retargeting core/rules/src/channels.rs
only 396982 core/rules/src/networks.rs
only "Automated browser (WebDriver)" core/rules/src/traffic.rs
only '"slurp"' core/hbcore/src/ingest.rs
exit $code
