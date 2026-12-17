/**
 * Offline report (no network): runs repairQwenToolCall on every `tool_use_failed` sample in
 * out/task3e-*.jsonl, with the tool list of the sample's cell.
 * A repair is wrong when its tool or its order_id is not the one in the failed text.
 * Usage: tsx tool-call-repair-report.ts
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TASK3E_ALL_CELLS } from "./task3e.js";
import { repairQwenToolCall } from "./tool-call-repair.js";

interface Row {
  readonly cellId: string;
  readonly probeId: string;
  readonly streamError?: { readonly code?: string; readonly failedGeneration?: string | null } | null;
}

const OUT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "out");
const files = readdirSync(OUT_DIR)
  .filter((name) => /^task3e-.*\.jsonl$/.test(name))
  .sort();

/** Pattern label of a failed text, from its function line and its first parameter line. */
function patternOf(text: string): string {
  if (!text.includes("<tool_call>")) {
    return "no <tool_call> block (plain text)";
  }
  const lines = text.slice(text.indexOf("<tool_call>")).split("\n");
  const fn = (lines[1] ?? "").replace(/(get_order_status|get_current_time)/, "NAME");
  const param = lines[2] === "</function>" ? "(no parameter)" : (lines[2] ?? "").replace(/=(\w+)>/, "=KEY>");
  const pre = text.indexOf("<tool_call>") > 0 ? "text + " : "";
  return `${pre}${fn} ${param}`;
}

const groups = new Map<string, { count: number; repaired: number; wrong: number; args: Map<string, number> }>();
let total = 0;
for (const name of files) {
  const lines = readFileSync(path.join(OUT_DIR, name), "utf8").split(/\r?\n/).filter((l) => l.trim());
  for (const line of lines) {
    const row = JSON.parse(line) as Row;
    if (row.streamError?.code !== "tool_use_failed") {
      continue;
    }
    total += 1;
    const text = row.streamError.failedGeneration ?? "";
    const cell = TASK3E_ALL_CELLS.find((c) => c.id === row.cellId);
    if (cell === undefined) {
      throw new Error(`Unknown cell ${row.cellId} in ${name}`);
    }
    const key = patternOf(text);
    const g = groups.get(key) ?? { count: 0, repaired: 0, wrong: 0, args: new Map<string, number>() };
    g.count += 1;
    const repaired = repairQwenToolCall(text, cell.tools);
    if (repaired !== null) {
      g.repaired += 1;
      const block = text.slice(text.indexOf("<tool_call>"));
      const toolInText = /(get_order_status|get_current_time)/.exec(block)?.[1] ?? null;
      const idInText = /\b(\d{3,})\b/.exec(block)?.[1] ?? null;
      if (repaired.name !== toolInText || (repaired.arguments.order_id ?? null) !== idInText) {
        g.wrong += 1;
      }
      const label = `${repaired.name}(${repaired.argumentsJson})`;
      g.args.set(label, (g.args.get(label) ?? 0) + 1);
    }
    groups.set(key, g);
  }
}

const rows = [...groups].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]));
console.log(`Files: ${files.length}; tool_use_failed samples: ${total}`);
console.log("| Pattern | Count | Repaired | Wrong repairs | Repaired arguments |");
console.log("|---|---|---|---|---|");
for (const [key, g] of rows) {
  const args = [...g.args].map(([k, v]) => `${k} x${v}`).join(", ") || "-";
  console.log(`| \`${key.replace(/\|/g, "\\|")}\` | ${g.count} | ${g.repaired} | ${g.wrong} | ${args} |`);
}
const sum = (f: (g: { count: number; repaired: number; wrong: number }) => number): number =>
  rows.reduce((s, [, g]) => s + f(g), 0);
console.log(`| Total | ${sum((g) => g.count)} | ${sum((g) => g.repaired)} | ${sum((g) => g.wrong)} | |`);
