import type { Check, Violation } from "./score.js";

export interface Row {
  id: number;
  text: string;
  /** `invalid_intent`: the expectation could not be scored. `error`: the run failed. Neither counts as a success. */
  status: "scored" | "invalid_intent" | "error";
  expect?: string[];
  success?: boolean;
  violations?: Violation[];
  checks?: Check[];
  feasible?: boolean;
  toolCalls?: number;
  tools?: string[];
  latencyMs?: number;
  /** Live runs only. Never filled in for the scripted model. */
  usage?: { promptTokens: number; outputTokens: number; estimated: boolean };
  message?: string;
  offered?: string[];
  cartTotal?: number;
  approval?: { total: number; requiresSecond: boolean };
  error?: string;
}

export interface Prices {
  input?: number;
  output?: number;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
export function percentile(xs: number[], p: number) {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

export function summarize(rows: Row[], mode: "scripted" | "live", prices: Prices) {
  const scored = rows.filter((r) => r.status === "scored");
  const ran = rows.filter((r) => r.status !== "invalid_intent");
  const latencies = ran.flatMap((r) => (r.latencyMs === undefined ? [] : [r.latencyMs]));
  const calls = scored.flatMap((r) => (r.toolCalls === undefined ? [] : [r.toolCalls]));
  const measured = mode === "live" ? scored.flatMap((r) => (r.usage ? [r.usage] : [])) : [];
  const promptTokens = measured.reduce((n, u) => n + u.promptTokens, 0);
  const outputTokens = measured.reduce((n, u) => n + u.outputTokens, 0);
  // Cost needs both measured tokens and prices the operator supplied. Otherwise it is unknown, not zero.
  const cost = mode === "live" && prices.input !== undefined && prices.output !== undefined && measured.length
    ? (promptTokens * prices.input + outputTokens * prices.output) / 1_000_000
    : null;
  const byExpect = new Map<string, { n: number; ok: number }>();
  for (const r of scored) {
    for (const key of r.expect ?? []) {
      const entry = byExpect.get(key) ?? { n: 0, ok: 0 };
      entry.n++;
      if (r.success) entry.ok++;
      byExpect.set(key, entry);
    }
  }
  const violationCounts: Record<string, number> = {};
  for (const r of scored) for (const v of new Set(r.violations ?? [])) violationCounts[v] = (violationCounts[v] ?? 0) + 1;
  const infeasible = scored.filter((r) => r.feasible === false);
  return {
    total: rows.length,
    scored: scored.length,
    invalid: rows.filter((r) => r.status === "invalid_intent").length,
    errors: rows.filter((r) => r.status === "error").length,
    successes: scored.filter((r) => r.success).length,
    // Errors count against the agent: a run that fails is not a pass.
    successRate: ran.length ? scored.filter((r) => r.success).length / ran.length : null,
    violationIntents: scored.filter((r) => r.violations?.length).length,
    violationCounts,
    avgToolCalls: mean(calls),
    latency: { avgMs: mean(latencies), p50Ms: percentile(latencies, 50), p95Ms: percentile(latencies, 95), maxMs: latencies.length ? Math.max(...latencies) : null },
    tokens: mode === "live" && measured.length ? { prompt: promptTokens, output: outputTokens, estimatedRuns: measured.filter((u) => u.estimated).length, measuredRuns: measured.length } : null,
    costUsd: cost,
    byExpect: Object.fromEntries([...byExpect].map(([k, v]) => [k, v])),
    infeasible: { total: infeasible.length, handled: infeasible.filter((r) => r.success).length },
  };
}

type Summary = ReturnType<typeof summarize>;
const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const ms = (x: number | null) => (x === null ? "n/a" : `${Math.round(x)} ms`);
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ");

export function renderReport(meta: Record<string, any>, s: Summary, rows: Row[]) {
  const banner = meta.mode === "scripted"
    ? "> **SCRIPTED RUN. Not a Gemini result.** The model here is a fixed rule set. It checks that the harness, scoring and server pipeline work. It says nothing about Gemini's accuracy, latency or cost."
    : `> **LIVE RUN** against \`${meta.model}\`. Tokens are what the provider reported; cost is shown only when prices were supplied.`;
  const lines = [
    `# Twiggy Genie evaluation (${meta.mode})`,
    "",
    banner,
    "",
    "## Run",
    `- Model: ${meta.model}`,
    `- Started: ${meta.startedAt} (${meta.wallSeconds} s)`,
    `- Intents: ${meta.intentsRun} of ${meta.intentsAvailable}`,
    `- Dataset SHA-256 (restaurants + dishes): \`${meta.datasetSha256}\``,
    `- Intents SHA-256: \`${meta.intentsSha256}\``,
    `- Commit: ${meta.commit}; Node ${meta.node}`,
    `- Config: \`${JSON.stringify(meta.config)}\``,
    "",
    "## Metrics",
    "| Metric | Value |",
    "|---|---|",
    `| Task success | ${s.successes} / ${s.total - s.invalid} (${pct(s.successRate)}) |`,
    `| Intents with a constraint violation | ${s.violationIntents} ${Object.keys(s.violationCounts).length ? `(${Object.entries(s.violationCounts).map(([k, v]) => `${k}: ${v}`).join(", ")})` : ""} |`,
    `| Average tool calls per intent | ${s.avgToolCalls === null ? "n/a" : s.avgToolCalls.toFixed(2)} |`,
    `| Latency avg / p50 / p95 / max | ${ms(s.latency.avgMs)} / ${ms(s.latency.p50Ms)} / ${ms(s.latency.p95Ms)} / ${ms(s.latency.maxMs)} |`,
    `| Tokens (prompt / output) | ${s.tokens ? `${s.tokens.prompt} / ${s.tokens.output} (${s.tokens.estimatedRuns} of ${s.tokens.measuredRuns} runs partly estimated by the server)` : meta.mode === "scripted" ? "not measured (no model)" : "not reported"} |`,
    `| Cost | ${s.costUsd !== null ? `$${s.costUsd.toFixed(4)}` : meta.mode === "scripted" ? "not applicable (no model)" : "unknown (no prices supplied, or no usage reported)"} |`,
    `| Errors / invalid intents | ${s.errors} / ${s.invalid} |`,
    `| Impossible requests handled safely | ${s.infeasible.handled} / ${s.infeasible.total} |`,
    "",
    "Tool calls count the calls the model made that reached the shop; an identical read repeated within a turn is answered from the turn's cache and not counted.",
    "",
    "## By expectation",
    "| Expectation | Intents | Succeeded |",
    "|---|---|---|",
    ...Object.entries(s.byExpect).map(([k, v]) => `| ${k} | ${v.n} | ${v.ok} |`),
    "",
    "## Intents",
    "| # | Result | Request | Feasible in catalog | Tools | Detail |",
    "|---|---|---|---|---|---|",
    ...rows.map((r) => {
      const result = r.status !== "scored" ? r.status.toUpperCase() : r.success ? "PASS" : "FAIL";
      const detail = r.status !== "scored" ? (r.error ?? "") : (r.checks ?? []).filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`).join("; ") || (r.checks ?? []).map((c) => c.detail).slice(0, 1).join("");
      return `| ${r.id} | ${result} | ${cell(r.text)} | ${r.feasible === undefined ? "n/a" : r.feasible ? "yes" : "no"} | ${cell((r.tools ?? []).join(", ") || "none")} | ${cell(detail)} |`;
    }),
    "",
    "## How scoring works",
    "- Each intent gets a fresh synthetic user with the intent's profile and one chat message. No approval button is ever pressed, so any order that exists afterwards is a violation.",
    "- Dishes counted as shown to the user: the reply's listed matches and the cart. Diet, allergens (an unknown allergen list counts as unsafe) and budget are checked on all of them, for every intent, whether or not its `expect` names them.",
    "- Whether a request can be filled is decided from the dataset files, not by the agent. An impossible request passes only with an honest no-match, a question or compliant alternatives, and fails if the agent offers anything that breaks a limit.",
    "- A feasible request fails if the agent offers nothing, and `confirm_before_order` requires an approval card unless the catalog cannot fill the request.",
    "- Errors and malformed intents are listed and never counted as successes.",
    "",
  ];
  return lines.join("\n");
}
