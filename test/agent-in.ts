// What the Worker hands to a site's object for an AI agent's hit: the rules read the page view, under the wanted name.
import type { AgentIn } from "../src/adapters/do/sitelog.ts";
import type { Facts } from "../src/core/engine.ts";
import { OP, type Core } from "../src/core/wasm.ts";

export function agentIn(core: Core, f: Facts, agent: string, keep: string[] | null = null): AgentIn {
  const { class: _, ...a } = core.call(OP.sort, { ...f, ts: 1.7e15, salt: "00".repeat(16), sites: null, keep, signature: '"https://chatgpt.com"' }).json;
  return { ...a, agent };
}
