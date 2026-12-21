import { describe, expect, it } from "vitest";
import {
  buildPooledBenchReport,
  computeQuantile,
  renderBenchRunMarkdown,
  renderPooledBenchMarkdown,
  summarizeBenchRun,
} from "./bench-report.js";
import { makeArtifact, makeSession } from "./__test__/bench-artifact.js";

describe("bench-report", () => {
  it("computes linear-interpolated median and p90 quantiles", () => {
    expect(computeQuantile([], 0.5)).toBeNull();
    expect(computeQuantile([42], 0.9)).toBe(42);
    expect(computeQuantile([10, 20, 30, 40], 0.5)).toBe(25);
    expect(computeQuantile([10, 20, 30, 40, 50], 0.9)).toBe(46);
  });

  it("classifies turns by actual tool_calls, flags mismatches, and counts failovers without failing the run", () => {
    const session = makeSession({
      overrideTurns: {
        // Turn 2 was labeled plain, but model called get_order_status
        2: {
          toolCalls: [
            {
              name: "get_order_status",
              args: { order_id: "1042" },
              result: { found: true },
              ok: true,
              duration_ms: 1.1,
            },
          ],
          totalMs: 1300,
          totalClientMs: 1360,
        },
        // Turn 4 expected 1089, model called with wrong order id 9999
        4: {
          toolCalls: [
            {
              name: "get_order_status",
              args: { order_id: "9999" },
              result: { found: false },
              ok: true,
              duration_ms: 1.0,
            },
          ],
          llmProvider: "groq:openai/gpt-oss-120b",
        },
      },
      errors: [
        {
          turn_id: 4,
          stage: "llm",
          code: "llm_timeout",
          message: "failover to openai/gpt-oss-120b",
          recoverable: true,
          at: 2000,
        },
      ],
    });

    const summary = summarizeBenchRun(makeArtifact("run-1", session));
    expect(summary.status).toBe("PASS");
    expect(summary.plain.count).toBe(15);
    expect(summary.tool.count).toBe(5);
    expect(summary.classMismatches.map((t) => t.turnId)).toEqual([2]);
    expect(summary.orderIdMismatches.map((t) => t.turnId)).toEqual([2, 4]);
    expect(summary.errors.failovers).toBe(1);
    expect(summary.llmProviderCounts).toEqual({
      "groq:qwen/qwen3.8-27b": 19,
      "groq:openai/gpt-oss-120b": 1,
    });

    const md = renderBenchRunMarkdown(summary);
    expect(md).toContain("`tool_ms` (tool exec + follow-up LLM TTFT)");
    expect(md).toContain("ack_audio_ms");
    expect(md).toContain("class_mismatch");
    expect(md).toContain("order_id_mismatch");
  });

  it("marks runs FAILED on fewer than 20 turns, barge-in, or non-ok outcome without dropping turns", () => {
    const shortRun = summarizeBenchRun(
      makeArtifact("short", makeSession({ turnCount: 19 })),
    );
    expect(shortRun.status).toBe("FAILED");
    expect(shortRun.turnCount).toBe(19);
    expect(shortRun.failureReasons[0]).toContain("Expected 20 turns, got 19");

    const bargeInRun = summarizeBenchRun(
      makeArtifact(
        "barge",
        makeSession({
          overrideTurns: {
            7: { outcome: "interrupted", interrupted: true },
          },
        }),
        1,
      ),
    );
    expect(bargeInRun.status).toBe("FAILED");
    expect(bargeInRun.nonOkTurns).toHaveLength(1);
    expect(bargeInRun.turns).toHaveLength(20);

    const fallbackRun = summarizeBenchRun(
      makeArtifact(
        "fb",
        makeSession({
          overrideTurns: { 10: { outcome: "fallback", totalMs: 3600 } },
        }),
      ),
    );
    expect(fallbackRun.status).toBe("FAILED");
    expect(fallbackRun.nonOkTurns.map((t) => t.turnId)).toEqual([10]);

    const pooled = buildPooledBenchReport([
      makeArtifact("run-1", makeSession()),
      makeArtifact(
        "run-2",
        makeSession({
          overrideTurns: { 10: { outcome: "fallback", totalMs: 3600 } },
        }),
      ),
      makeArtifact("run-3", makeSession()),
    ]);
    expect(pooled.totalTurns).toBe(60);
    expect(pooled.passedRuns).toBe(2);
    expect(pooled.failedRuns).toBe(1);
    const pooledMd = renderPooledBenchMarkdown(pooled);
    expect(pooledMd).toContain("Pooled Results (n=60 turns across 3 runs)");
    expect(pooledMd).toContain("outcome=fallback");
  });
});
