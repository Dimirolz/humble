// Token scopes (v0.5). Platform-neutral.
// Every token reads: the v1 aggregates and the MCP read tools. On top of read, the owner key may grant:
//   annotate: write private annotations, change only its own (src/core/notes.ts);
//   raw:      the per-day raw event files (/api/v1/raw/...) and the MCP raw_export.
// A token's scope is one string, stored and shown as is: "read", "annotate", "raw" or "annotate,raw" (grants in
// this order). So `annotate` and `raw` both imply read; neither implies the other. Only the owner key manages
// tokens, publishes notes, changes others' notes, or reads /api/v1/export and the v0.3 raw endpoints.
export const GRANTS = ["annotate", "raw"] as const;
export type Grant = (typeof GRANTS)[number];
export type Scope = "read" | "annotate" | "raw" | "annotate,raw";
export const SCOPES: readonly Scope[] = ["read", "annotate", "raw", "annotate,raw"];
/** a key's role: the owner (every right) or a live token's scope */
export type Role = "owner" | Scope;

/** a requested scope ("annotate", "annotate,raw", "raw+annotate", ["read", "raw"]...) in its stored form; null if it names
 *  anything else. "read" next to a grant is allowed and adds nothing. */
export function parseScope(v: unknown): Scope | null {
  const parts = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\s,+]+/) : null;
  if (!parts || parts.some((p) => typeof p !== "string")) return null;
  const set = new Set((parts as string[]).map((p) => p.trim().toLowerCase()).filter(Boolean));
  if (!set.size) return null;
  for (const p of set) if (p !== "read" && !(GRANTS as readonly string[]).includes(p)) return null;
  const g = GRANTS.filter((x) => set.has(x));
  return (g.length ? g.join(",") : "read") as Scope;
}
/** a stored value as a scope; anything unknown reads as plain "read" (fails closed) */
export const storedScope = (v: unknown): Scope => ((SCOPES as readonly unknown[]).includes(v) ? (v as Scope) : "read");
/** does this role hold the grant? The owner holds all. */
export const can = (role: Role | null | undefined, g: Grant): boolean => role === "owner" || (!!role && role.split(",").includes(g));
/** the token prefix: hb_an_ when it may write (annotate), else hb_ro_. A hint for people only: the stored scope decides. */
export const tokenPrefix = (s: Scope) => (s.split(",").includes("annotate") ? "hb_an_" : "hb_ro_");
