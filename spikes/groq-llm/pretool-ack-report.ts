/**
 * Offline report (no network): runs isBadPreToolAck on every pre-tool text in out/task3e-*.jsonl.
 * Usage: tsx pretool-ack-report.ts
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectPreToolAcks } from "./pretool-ack.js";

const OUT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "out");
const files = readdirSync(OUT_DIR)
  .filter((name) => /^task3e-.*\.jsonl$/.test(name))
  .sort();

const samples: Array<{ content?: unknown; toolCalls?: unknown }> = [];
for (const name of files) {
  const lines = readFileSync(path.join(OUT_DIR, name), "utf8").split(/\r?\n/).filter((l) => l.trim());
  for (const line of lines) {
    samples.push(JSON.parse(line) as { content?: unknown; toolCalls?: unknown });
  }
}

const rows = collectPreToolAcks(samples);
const total = rows.reduce((sum, r) => sum + r.count, 0);
const bad = rows.filter((r) => r.bad).reduce((sum, r) => sum + r.count, 0);
console.log(`Files: ${files.length} (${files.join(", ")})`);
console.log(`Samples: ${samples.length}; with a tool call: ${total}; isBadPreToolAck=true: ${bad}`);
console.log("| Pre-tool text | Count | isBadPreToolAck |");
console.log("|---|---|---|");
for (const r of rows) {
  const text = r.text === "" ? "(empty)" : `"${r.text.replace(/\|/g, "\\|")}"`;
  console.log(`| ${text} | ${r.count} | ${r.bad} |`);
}
