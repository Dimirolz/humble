# AgentCake lists (third-party data)

`src/core/agentlist.ts` is generated from the agent and bot name lists of **AgentCake**
(https://github.com/tartini-ai/agent-traffic-analytics), MIT licence, Copyright (c) 2026 Tartini AI: see
`LICENSE` here. AgentCake's lists merge three MIT-licensed sources, whose notices are kept next to it:
`botscent.LICENSE.txt`, `posthog.LICENSE.txt` (PostHog's bot list), `ai-robots-txt.LICENSE.txt` (ai.robots.txt).

- Source commit: `6dc5685eccf95279cc9c14e42af392344593ab83` (2026-11-30), files
  `agentcake/data/lists/names.json`, `kinds.json`, `signers.json`.
- What is used: the names, their kinds (agent / generic automation / http client / bot), their UA patterns with
  AgentCake's match modes, and the Web Bot Auth signer hosts. Nothing else (no code, no session replay).
- Refresh:

      git clone https://github.com/tartini-ai/agent-traffic-analytics /tmp/agentcake
      git -C /tmp/agentcake checkout <commit>
      node scripts/agent-lists.mjs /tmp/agentcake     # rewrites src/core/agentlist.ts and the notices here
      node scripts/traffic-test.ts && node --experimental-transform-types scripts/agents-test.ts

  then update the commit above, and say in the change how many names were added or dropped (the generator prints it).
