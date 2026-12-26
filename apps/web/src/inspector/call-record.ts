/**
 * The JSON file of the audio record of one call (see docs/call-record.md), and the audio
 * offsets of one turn. apps/web has no zod dependency, so the check of the JSON value is
 * written here by hand. These functions are pure and never throw for a JSON value.
 */

/** A time range in milliseconds from the start of one WAV file. */
export interface CallRecordRange {
  readonly start_ms: number;
  readonly end_ms: number;
}

/** The entry of one turn in the JSON file. */
export interface CallRecordTurn {
  readonly turn_id: number;
  readonly mic: CallRecordRange | null;
  readonly agent: CallRecordRange | null;
  readonly played_ms: number | null;
  readonly interrupted: boolean;
}

/** The data of one WAV file (the caller file or the agent file). */
export interface CallRecordStreamInfo {
  readonly file: string;
  readonly sample_rate: number;
  readonly channels: number;
  readonly bytes: number;
  readonly duration_ms: number;
}

/** The JSON file of the audio record of one call. */
export interface CallRecordManifest {
  readonly version: 1;
  readonly session_id: string;
  readonly status: "complete" | "truncated";
  readonly stop_reason: "queue_overflow" | "write_error" | null;
  readonly end_reason: string | null;
  readonly mic: CallRecordStreamInfo;
  readonly agent: CallRecordStreamInfo;
  readonly turns: readonly CallRecordTurn[];
}

/** A time range of a turn in one WAV file, in milliseconds. */
export interface TurnReplayRange {
  readonly startMs: number;
  readonly endMs: number;
}

/** The audio offsets of one turn. playedEndMs is the end of the agent audio that the caller heard. */
export interface TurnReplay {
  readonly turnId: number;
  readonly mic: TurnReplayRange | null;
  readonly agent: (TurnReplayRange & { readonly playedEndMs: number | null }) | null;
  readonly interrupted: boolean;
}

type JsonObject = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseStreamInfo(raw: unknown): CallRecordStreamInfo | null {
  if (!isObject(raw)) {
    return null;
  }
  const { file, sample_rate, channels, bytes, duration_ms } = raw;
  if (
    typeof file !== "string" ||
    !isNonNegativeNumber(sample_rate) ||
    !isNonNegativeNumber(channels) ||
    !isNonNegativeNumber(bytes) ||
    !isNonNegativeNumber(duration_ms)
  ) {
    return null;
  }
  return { file, sample_rate, channels, bytes, duration_ms };
}

/** Gives the range, null for a JSON null, or undefined if the value is not a valid range. */
function parseRange(raw: unknown): CallRecordRange | null | undefined {
  if (raw === null) {
    return null;
  }
  if (!isObject(raw)) {
    return undefined;
  }
  const { start_ms, end_ms } = raw;
  if (!isNonNegativeNumber(start_ms) || !isNonNegativeNumber(end_ms) || start_ms > end_ms) {
    return undefined;
  }
  return { start_ms, end_ms };
}

function parseTurn(raw: unknown): CallRecordTurn | null {
  if (!isObject(raw)) {
    return null;
  }
  const { turn_id, played_ms, interrupted } = raw;
  if (typeof turn_id !== "number" || !Number.isInteger(turn_id)) {
    return null;
  }
  const mic = parseRange(raw.mic);
  const agent = parseRange(raw.agent);
  if (mic === undefined || agent === undefined) {
    return null;
  }
  if (played_ms !== null && !isNonNegativeNumber(played_ms)) {
    return null;
  }
  if (typeof interrupted !== "boolean") {
    return null;
  }
  return { turn_id, mic, agent, played_ms, interrupted };
}

function isStatus(value: unknown): value is CallRecordManifest["status"] {
  return value === "complete" || value === "truncated";
}

function isStopReason(value: unknown): value is CallRecordManifest["stop_reason"] {
  return value === null || value === "queue_overflow" || value === "write_error";
}

/**
 * Reads the JSON file of the audio record. Gives null if the value does not have the form
 * of docs/call-record.md. If not, gives a new object with only the known keys.
 */
export function parseCallRecordManifest(raw: unknown): CallRecordManifest | null {
  if (!isObject(raw)) {
    return null;
  }
  const { version, session_id, status, stop_reason, end_reason } = raw;
  if (version !== 1 || typeof session_id !== "string" || !isStatus(status) || !isStopReason(stop_reason)) {
    return null;
  }
  if (end_reason !== null && typeof end_reason !== "string") {
    return null;
  }
  const mic = parseStreamInfo(raw.mic);
  const agent = parseStreamInfo(raw.agent);
  if (mic === null || agent === null || !Array.isArray(raw.turns)) {
    return null;
  }
  const turns: CallRecordTurn[] = [];
  for (const entry of raw.turns as readonly unknown[]) {
    const turn = parseTurn(entry);
    if (turn === null) {
      return null;
    }
    turns.push(turn);
  }
  return { version, session_id, status, stop_reason, end_reason, mic, agent, turns };
}

/**
 * Gives the audio offsets of one turn, or null if the record has no entry for the turn ID.
 * If the ID occurs 2 times, the first entry wins. playedEndMs is the start of the agent
 * range plus played_ms, and it is not more than the end of the agent range.
 */
export function buildTurnReplay(manifest: CallRecordManifest, turnId: number): TurnReplay | null {
  const entry = manifest.turns.find((turn) => turn.turn_id === turnId);
  if (entry === undefined) {
    return null;
  }
  const mic = entry.mic === null ? null : { startMs: entry.mic.start_ms, endMs: entry.mic.end_ms };
  const agent =
    entry.agent === null
      ? null
      : {
          startMs: entry.agent.start_ms,
          endMs: entry.agent.end_ms,
          playedEndMs:
            entry.played_ms === null
              ? null
              : entry.agent.start_ms + Math.min(entry.played_ms, entry.agent.end_ms - entry.agent.start_ms),
        };
  return { turnId: entry.turn_id, mic, agent, interrupted: entry.interrupted };
}
