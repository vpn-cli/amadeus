import { readFileSync } from "node:fs";
import { MIC_FRAME_BYTES } from "@amadeus/protocol";
import {
  AdapterError,
  type VadSegmentEvent,
  type VadSegmenter,
  type VadSegmenterAdapter,
} from "../types.js";

export interface VadLabel {
  readonly index: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

const FRAME_MS = 20;
const SAMPLES_PER_FRAME = 320;
const SAMPLES_PER_MS = 16;
const DEFAULT_ONSET_CONFIRM_MS = 256;
const DEFAULT_VAD_END_MS = 576;

/**
 * Parses an Audacity tab-separated label file into sorted millisecond intervals.
 */
export function parseAudacityLabels(content: string): readonly VadLabel[] {
  const labels: VadLabel[] = [];
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]?.trim() ?? "";
    if (raw.length === 0 || raw.startsWith("#")) {
      continue;
    }
    const match = /^(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(raw);
    if (!match) {
      throw new Error(`Invalid Audacity label on line ${i + 1}: "${raw}"`);
    }
    const startSec = Number(match[1]);
    const endSec = Number(match[2]);
    if (
      !Number.isFinite(startSec) ||
      !Number.isFinite(endSec) ||
      startSec < 0 ||
      endSec < startSec
    ) {
      throw new Error(`Invalid Audacity timestamps on line ${i + 1}: "${raw}"`);
    }
    const startMs = Math.round(startSec * 1000);
    const endMs = Math.round(endSec * 1000);
    const index = labels.length + 1;
    const text = (match[3] ?? "").trim() || `label_${index}`;
    labels.push({ index, startMs, endMs, text });
  }

  return labels;
}

export interface FakeVadOptions {
  readonly labels?: readonly VadLabel[];
  readonly labelFilePath?: string;
  readonly onsetConfirmMs?: number;
  readonly vadEndMs?: number;
  readonly openErrors?: readonly (AdapterError | null)[];
  readonly frameErrorAtSeq?: { readonly seq: number; readonly error: AdapterError };
}

/**
 * Label-driven fake VadSegmenter using capture frame seq for timing.
 */
export class FakeVadAdapter implements VadSegmenterAdapter {
  readonly name = "fake-vad";
  readonly #labels: readonly VadLabel[];
  readonly #onsetConfirmMs: number;
  readonly #vadEndMs: number;
  readonly #openErrors: Array<AdapterError | null>;
  readonly #frameErrorAtSeq: { readonly seq: number; readonly error: AdapterError } | undefined;
  readonly sessions: FakeVadSession[] = [];

  constructor(options: FakeVadOptions = {}) {
    if (options.labels !== undefined) {
      this.#labels = options.labels;
    } else if (options.labelFilePath !== undefined) {
      this.#labels = parseAudacityLabels(readFileSync(options.labelFilePath, "utf8"));
    } else {
      this.#labels = [];
    }
    this.#onsetConfirmMs = options.onsetConfirmMs ?? DEFAULT_ONSET_CONFIRM_MS;
    this.#vadEndMs = options.vadEndMs ?? DEFAULT_VAD_END_MS;
    this.#openErrors = [...(options.openErrors ?? [])];
    this.#frameErrorAtSeq = options.frameErrorAtSeq;
  }

  async open(): Promise<VadSegmenter> {
    const nextErr = this.#openErrors.shift() ?? null;
    if (nextErr) {
      throw nextErr;
    }
    const session = new FakeVadSession(
      this.#labels,
      this.#onsetConfirmMs,
      this.#vadEndMs,
      this.#frameErrorAtSeq,
    );
    this.sessions.push(session);
    return session;
  }
}

interface ScheduledLabel {
  readonly startSeq: number;
  readonly confirmSeq: number;
  readonly endSeq: number;
  readonly t0Seq: number;
  confirmEmitted: boolean;
  endEmitted: boolean;
}

export class FakeVadSession implements VadSegmenter {
  readonly #items: ScheduledLabel[];
  readonly #vadEndMs: number;
  readonly #frameErrorAtSeq: { readonly seq: number; readonly error: AdapterError } | undefined;
  #closed = false;

  constructor(
    labels: readonly VadLabel[],
    onsetConfirmMs: number,
    vadEndMs: number,
    frameErrorAtSeq?: { readonly seq: number; readonly error: AdapterError },
  ) {
    this.#vadEndMs = vadEndMs;
    this.#frameErrorAtSeq = frameErrorAtSeq;
    this.#items = labels.map((label) => {
      const startSeq = Math.floor(label.startMs / FRAME_MS);
      const confirmSeq = Math.ceil((label.startMs + onsetConfirmMs) / FRAME_MS);
      const endSeq = Math.ceil((label.endMs + vadEndMs) / FRAME_MS);
      const endSample = Math.max(1, Math.round(label.endMs * SAMPLES_PER_MS));
      const t0Seq = Math.floor((endSample - 1) / SAMPLES_PER_FRAME);
      return {
        startSeq,
        confirmSeq,
        endSeq,
        t0Seq,
        confirmEmitted: false,
        endEmitted: false,
      };
    });
  }

  get closed(): boolean {
    return this.#closed;
  }

  feedFrame(pcm16Frame640B: Uint8Array, seq: number): readonly VadSegmentEvent[] {
    if (this.#closed) {
      return [];
    }
    if (pcm16Frame640B.byteLength !== MIC_FRAME_BYTES) {
      throw new AdapterError({
        stage: "vad",
        code: "bad_frame_size",
        message: `Expected ${MIC_FRAME_BYTES}-byte frame, got ${pcm16Frame640B.byteLength}`,
        retryable: false,
      });
    }
    if (this.#frameErrorAtSeq && seq === this.#frameErrorAtSeq.seq) {
      throw this.#frameErrorAtSeq.error;
    }

    const events: VadSegmentEvent[] = [];
    for (const item of this.#items) {
      if (!item.confirmEmitted && seq >= item.confirmSeq) {
        item.confirmEmitted = true;
        events.push({ type: "speech_confirm", seq, startSeq: item.startSeq });
      }
      if (!item.endEmitted && seq >= item.endSeq) {
        item.endEmitted = true;
        events.push({
          type: "speech_end",
          seq,
          t0Seq: item.t0Seq,
          vadEndMs: this.#vadEndMs,
        });
      }
    }
    return events;
  }

  reset(): void {
    for (const item of this.#items) {
      item.confirmEmitted = false;
      item.endEmitted = false;
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
  }
}
