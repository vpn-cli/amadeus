import type { TurnMetricsEvent } from "@amadeus/protocol";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALL_NULL_TURN,
  INTERRUPTED_TURN,
  NULL_STAGES_TURN,
  PLAIN_TURN,
  TOOL_TURN,
  TOOL_TURN_WITH_OFFSETS,
} from "../waterfall/fixtures.js";
import { LatencyWaterfall } from "./LatencyWaterfall.js";

const LABELS: Readonly<Record<string, string>> = {
  vad_end: "Wait for end of speech",
  stt_final: "Final transcript",
  llm_first_token: "LLM first token",
  ack_audio: "Ack clip",
  tool: "LLM after tool",
  first_sentence: "First sentence",
  tts_first_audio: "TTS first audio",
  total: "Total to first audio",
  detect_to_stop: "Barge-in stop",
};

const FIELDS: Readonly<Record<string, string>> = {
  vad_end: "vad_end_ms",
  stt_final: "stt_final_ms",
  llm_first_token: "llm_first_token_ms",
  ack_audio: "ack_audio_ms",
  tool: "tool_ms",
  first_sentence: "first_sentence_ms",
  tts_first_audio: "tts_first_audio_ms",
  total: "total_ms",
  detect_to_stop: "detect_to_stop_ms",
};

function renderWaterfall(turns: readonly TurnMetricsEvent[]): HTMLElement {
  return render(<LatencyWaterfall turns={turns} />).container;
}

function all(root: ParentNode, testId: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
}

function one(root: ParentNode, testId: string): HTMLElement {
  const found = all(root, testId);
  expect(found, `exactly 1 element with data-testid ${testId}`).toHaveLength(1);
  return found[0] as HTMLElement;
}

function textOf(root: ParentNode, testId: string): string {
  return (one(root, testId).textContent ?? "").trim();
}

function rowsOf(root: ParentNode): HTMLElement[] {
  return all(root, "waterfall-bar");
}

function rowByStage(root: ParentNode, stage: string): HTMLElement {
  const found = rowsOf(root).filter((row) => row.getAttribute("data-stage") === stage);
  expect(found, `exactly 1 row with data-stage ${stage}`).toHaveLength(1);
  return found[0] as HTMLElement;
}

function fillOf(row: HTMLElement): HTMLElement {
  return one(row, "waterfall-fill");
}

function classTokens(el: Element): string[] {
  return (el.getAttribute("class") ?? "").split(/\s+/).filter((t) => t !== "");
}

function stubReducedMotion(matches: boolean): void {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: matches && query === "(prefers-reduced-motion: reduce)",
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

describe("LatencyWaterfall", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders nothing before the first turn", () => {
    const container = renderWaterfall([]);
    expect(container.innerHTML).toBe("");
  });

  it("shows the rows, texts and fills of a plain turn", () => {
    const container = renderWaterfall([PLAIN_TURN]);

    const root = one(container, "latency-waterfall");
    expect(root.tagName).toBe("SECTION");
    expect(root.getAttribute("aria-labelledby")).toBe("latency-waterfall-heading");
    const heading = container.querySelector("#latency-waterfall-heading");
    expect(heading?.tagName).toBe("H2");
    expect((heading?.textContent ?? "").trim()).toBe("Latency waterfall");

    const turns = all(container, "waterfall-turn");
    expect(turns).toHaveLength(1);
    const turn = turns[0] as HTMLElement;
    expect(turn.getAttribute("data-turn-id")).toBe("1");
    expect(turn.getAttribute("data-outcome")).toBe("ok");
    expect(turn.getAttribute("data-interrupted")).toBe("false");
    expect(textOf(turn, "waterfall-turn-title")).toBe("Turn 1");
    expect(textOf(turn, "waterfall-outcome")).toBe("ok");
    expect(textOf(turn, "waterfall-total")).toBe("1191.0 ms");
    expect(textOf(turn, "waterfall-provider")).toBe("fake:plain-model");

    const rows = rowsOf(turn);
    expect(rows.map((r) => r.tagName)).toEqual(["TR", "TR", "TR", "TR", "TR", "TR"]);
    expect(rows.map((r) => r.getAttribute("data-stage"))).toEqual([
      "vad_end",
      "stt_final",
      "llm_first_token",
      "first_sentence",
      "tts_first_audio",
      "total",
    ]);
    expect(rows.map((r) => textOf(r, "waterfall-value"))).toEqual([
      "590.0 ms",
      "106.5 ms",
      "392.5 ms",
      "0.0 ms",
      "102.0 ms",
      "1191.0 ms",
    ]);
    for (const stage of ["tool", "ack_audio", "detect_to_stop"]) {
      expect(rowsOf(container).some((r) => r.getAttribute("data-stage") === stage)).toBe(false);
    }
    expect(all(container, "waterfall-earlier")).toHaveLength(0);

    for (const row of rows) {
      const stage = row.getAttribute("data-stage") ?? "";
      expect(textOf(row, "waterfall-label")).toBe(LABELS[stage]);
      expect(textOf(row, "waterfall-field")).toBe(FIELDS[stage]);
    }

    const expectedFills: ReadonlyArray<readonly [string, string, string]> = [
      ["stt_final", "49.54%", "8.94%"],
      ["tts_first_audio", "91.44%", "8.56%"],
      ["total", "0%", "100%"],
      ["first_sentence", "0%", "0%"],
    ];
    for (const [stage, left, width] of expectedFills) {
      const fill = fillOf(rowByStage(turn, stage));
      expect(fill.style.left, `left of ${stage}`).toBe(left);
      expect(fill.style.width, `width of ${stage}`).toBe(width);
      expect(fill.style.length, `count of inline style properties of ${stage}`).toBe(2);
    }

    const firstSentence = rowByStage(turn, "first_sentence");
    expect(firstSentence.getAttribute("data-placed")).toBe("false");
    expect(textOf(firstSentence, "waterfall-start")).toBe("not in the event");
    expect(textOf(firstSentence, "waterfall-value")).toBe("0.0 ms");

    const sttFinal = rowByStage(turn, "stt_final");
    expect(sttFinal.getAttribute("data-placed")).toBe("true");
    expect(sttFinal.getAttribute("data-kind")).toBe("duration");
    expect(textOf(sttFinal, "waterfall-start")).toBe("590.0 ms");

    const vadEnd = rowByStage(turn, "vad_end");
    expect(vadEnd.getAttribute("data-kind")).toBe("offset");
    expect(textOf(vadEnd, "waterfall-start")).toBe("0.0 ms");
  });

  it("draws a placed bar solid and a bar with no start outlined (plain turn)", () => {
    const container = renderWaterfall([PLAIN_TURN]);
    for (const row of rowsOf(container)) {
      const tokens = classTokens(fillOf(row));
      const backgrounds = tokens.filter((t) => t.startsWith("bg-") && t !== "bg-transparent");
      if (row.getAttribute("data-placed") === "true") {
        expect(backgrounds.length, `background of ${row.getAttribute("data-stage")}`).toBeGreaterThan(0);
      } else {
        expect(backgrounds, `background of ${row.getAttribute("data-stage")}`).toEqual([]);
        expect(
          tokens.some((t) => t === "border" || t.startsWith("border-")),
          `border of ${row.getAttribute("data-stage")}`,
        ).toBe(true);
      }
    }
  });

  it("shows the ack clip and the tool bar of a tool turn", () => {
    const container = renderWaterfall([TOOL_TURN]);
    const rows = rowsOf(container);
    expect(rows.map((r) => r.getAttribute("data-stage"))).toEqual([
      "vad_end",
      "stt_final",
      "llm_first_token",
      "ack_audio",
      "tool",
      "first_sentence",
      "tts_first_audio",
      "total",
    ]);

    const ack = rowByStage(container, "ack_audio");
    expect(textOf(ack, "waterfall-start")).toBe("0.0 ms");
    expect(textOf(ack, "waterfall-value")).toBe("1104.5 ms");
    expect(fillOf(ack).style.left).toBe("0%");
    expect(fillOf(ack).style.width).toBe("74.96%");

    const tool = rowByStage(container, "tool");
    expect(tool.getAttribute("data-placed")).toBe("false");
    expect(textOf(tool, "waterfall-start")).toBe("not in the event");
    expect(textOf(tool, "waterfall-value")).toBe("262.0 ms");
    expect(fillOf(tool).style.left).toBe("0%");
    expect(fillOf(tool).style.width).toBe("17.78%");
    expect(textOf(container, "waterfall-provider")).toBe("fake:tool-model");
  });

  it("shows the outcome and the barge-in stop of an interrupted turn", () => {
    const container = renderWaterfall([INTERRUPTED_TURN]);
    const turn = one(container, "waterfall-turn");
    expect(turn.getAttribute("data-turn-id")).toBe("3");
    expect(turn.getAttribute("data-outcome")).toBe("interrupted");
    expect(turn.getAttribute("data-interrupted")).toBe("true");
    expect(textOf(turn, "waterfall-outcome")).toBe("interrupted");

    const stop = rowByStage(turn, "detect_to_stop");
    expect(textOf(stop, "waterfall-value")).toBe("8.5 ms");
    expect(stop.getAttribute("data-placed")).toBe("false");
    expect(rowsOf(turn).at(-1)?.getAttribute("data-stage")).toBe("detect_to_stop");
  });

  it("shows no row for null stages, and an empty note when all stages are null", () => {
    const container = renderWaterfall([NULL_STAGES_TURN]);
    const turn = one(container, "waterfall-turn");
    const rows = rowsOf(turn);
    expect(rows.map((r) => r.getAttribute("data-stage"))).toEqual(["vad_end", "stt_final"]);
    expect(rows.map((r) => textOf(r, "waterfall-value"))).toEqual(["576.0 ms", "84.0 ms"]);
    expect(all(turn, "waterfall-total")).toHaveLength(0);
    expect(all(turn, "waterfall-provider")).toHaveLength(0);
    expect(all(turn, "waterfall-empty")).toHaveLength(0);
    const text = turn.textContent ?? "";
    for (const label of [
      "LLM first token",
      "Ack clip",
      "LLM after tool",
      "First sentence",
      "TTS first audio",
      "Total to first audio",
      "Barge-in stop",
    ]) {
      expect(text.includes(label), `turn 4 has the text ${label}`).toBe(false);
    }
    cleanup();

    const empty = renderWaterfall([ALL_NULL_TURN]);
    const emptyTurn = one(empty, "waterfall-turn");
    expect(emptyTurn.getAttribute("data-turn-id")).toBe("5");
    expect(emptyTurn.getAttribute("data-outcome")).toBe("aborted");
    expect(textOf(emptyTurn, "waterfall-empty")).toBe("No stage times");
    expect(emptyTurn.querySelector("table")).toBeNull();
    expect(all(empty, "waterfall-bar")).toHaveLength(0);
    expect(all(empty, "waterfall-total")).toHaveLength(0);
    expect(all(empty, "waterfall-provider")).toHaveLength(0);
  });

  it("shows the latest turn first and the earlier turns in a closed details element", () => {
    const container = renderWaterfall([PLAIN_TURN, TOOL_TURN, INTERRUPTED_TURN]);
    const turns = all(container, "waterfall-turn");
    expect(turns.map((t) => t.getAttribute("data-turn-id"))).toEqual(["3", "2", "1"]);

    const earlier = one(container, "waterfall-earlier");
    expect(earlier.tagName).toBe("DETAILS");
    expect((earlier as HTMLDetailsElement).open).toBe(false);
    const summary = earlier.querySelector("summary");
    expect(summary?.textContent ?? "").toContain("Earlier turns (2)");
    const [latest, second, first] = turns as [HTMLElement, HTMLElement, HTMLElement];
    expect(earlier.contains(latest)).toBe(false);
    expect(earlier.contains(second)).toBe(true);
    expect(earlier.contains(first)).toBe(true);
    expect(latest.closest("details")).toBeNull();
  });

  it("has no grow animation with reduced motion", () => {
    stubReducedMotion(true);
    const container = renderWaterfall([PLAIN_TURN, TOOL_TURN]);
    expect(one(container, "latency-waterfall").getAttribute("data-reduced-motion")).toBe("true");
    expect(all(container, "waterfall-fill").length).toBeGreaterThan(0);
    expect(container.querySelectorAll(".waterfall-grow")).toHaveLength(0);
  });

  it("grows each fill when reduced motion is off", () => {
    stubReducedMotion(false);
    const container = renderWaterfall([PLAIN_TURN, TOOL_TURN]);
    expect(one(container, "latency-waterfall").getAttribute("data-reduced-motion")).toBe("false");
    const fills = all(container, "waterfall-fill");
    expect(fills).toHaveLength(14);
    for (const fill of fills) {
      expect(fill.classList.contains("waterfall-grow")).toBe(true);
    }
  });

  it("gives each value as text in a table, and hides only the bar graphics (earlier turns included)", () => {
    const events = [PLAIN_TURN, TOOL_TURN, INTERRUPTED_TURN, NULL_STAGES_TURN, ALL_NULL_TURN];
    const container = renderWaterfall(events);
    const root = one(container, "latency-waterfall");
    expect(root.hasAttribute("aria-live")).toBe(false);
    const legend = textOf(container, "waterfall-legend");
    expect(legend).toContain("server clock");
    expect(legend).toContain("solid");
    expect(legend).toContain("outlined");

    for (const fill of all(container, "waterfall-fill")) {
      expect(fill.closest('[aria-hidden="true"]')).not.toBeNull();
    }
    for (const label of all(container, "waterfall-label")) {
      const th = label.closest("th");
      expect(th).not.toBeNull();
      expect(th?.getAttribute("scope")).toBe("row");
    }
    for (const turn of all(container, "waterfall-turn")) {
      const id = turn.getAttribute("data-turn-id") ?? "";
      if (rowsOf(turn).length === 0) {
        continue;
      }
      const table = turn.querySelector("table");
      expect(table, `table of turn ${id}`).not.toBeNull();
      const caption = table?.querySelector("caption");
      expect(caption, `caption of turn ${id}`).not.toBeNull();
      expect((caption?.textContent ?? "").toLowerCase()).toContain(`turn ${id}`);
      for (const row of rowsOf(turn)) {
        expect(row.closest("table")).toBe(table);
      }
    }
  });

  it("marks each turn and each bar for the time axis, and a null stage has no bar mark", () => {
    const events = [PLAIN_TURN, TOOL_TURN, INTERRUPTED_TURN, NULL_STAGES_TURN, ALL_NULL_TURN];
    const container = renderWaterfall(events);
    const turns = all(container, "waterfall-turn");
    expect(turns.map((t) => t.getAttribute("data-waterfall-turn"))).toEqual(["5", "4", "3", "2", "1"]);

    const barMarks = Array.from(container.querySelectorAll<HTMLElement>("[data-waterfall-bar]"));
    expect(barMarks).toHaveLength(all(container, "waterfall-fill").length);
    for (const row of rowsOf(container)) {
      const fill = fillOf(row);
      const stage = row.getAttribute("data-stage") ?? "";
      expect(fill.getAttribute("data-waterfall-bar")).toBe(FIELDS[stage]);
    }
    for (const mark of barMarks) {
      expect(mark.closest("[data-waterfall-turn]")).not.toBeNull();
    }

    const marksOf = (turnId: string): Array<string | null> => {
      const turn = turns.find((t) => t.getAttribute("data-waterfall-turn") === turnId);
      return Array.from(turn?.querySelectorAll("[data-waterfall-bar]") ?? []).map((el) =>
        el.getAttribute("data-waterfall-bar"),
      );
    };
    expect(marksOf("1")).toEqual([
      "vad_end_ms",
      "stt_final_ms",
      "llm_first_token_ms",
      "first_sentence_ms",
      "tts_first_audio_ms",
      "total_ms",
    ]);
    expect(marksOf("3")).toContain("detect_to_stop_ms");
    expect(marksOf("4")).toEqual(["vad_end_ms", "stt_final_ms"]);
    expect(marksOf("5")).toEqual([]);
  });

  it("draws the tool bar and the first_sentence bar solid at their start offsets", () => {
    const container = renderWaterfall([TOOL_TURN_WITH_OFFSETS]);
    const tool = rowByStage(container, "tool");
    expect(tool.getAttribute("data-placed")).toBe("true");
    expect(textOf(tool, "waterfall-start")).toBe("1106.5 ms");
    expect(fillOf(tool).style.left).toBe("75.09%");
    expect(fillOf(tool).style.width).toBe("17.78%");

    const firstSentence = rowByStage(container, "first_sentence");
    expect(firstSentence.getAttribute("data-placed")).toBe("true");
    expect(textOf(firstSentence, "waterfall-start")).toBe("1368.5 ms");
    expect(fillOf(firstSentence).style.left).toBe("92.87%");
    expect(fillOf(firstSentence).style.width).toBe("0.03%");
  });

  it("keeps the tool bar and the first_sentence bar outlined when the start fields are null", () => {
    const container = renderWaterfall([TOOL_TURN]);
    for (const stage of ["tool", "first_sentence"]) {
      const row = rowByStage(container, stage);
      expect(row.getAttribute("data-placed"), `data-placed of ${stage}`).toBe("false");
      expect(textOf(row, "waterfall-start"), `start text of ${stage}`).toBe("not in the event");
    }
  });
});
