/**
 * The JSON file of the audio record of one call (see docs/call-record.md), and the audio
 * offsets of one turn. The check of the JSON value uses CallRecordManifestSchema, the zod
 * schema that apps/server and apps/web share through @amadeus/protocol. These functions are
 * pure and never throw for a JSON value.
 */
import { CallRecordManifestSchema, type CallRecordManifest } from "@amadeus/protocol";

export type { CallRecordManifest };

/** The entry of one turn in the JSON file. */
export type CallRecordTurn = CallRecordManifest["turns"][number];

/** A time range in milliseconds from the start of one WAV file. */
export type CallRecordRange = NonNullable<CallRecordTurn["mic"]>;

/** The data of one WAV file (the caller file or the agent file). */
export type CallRecordStreamInfo = CallRecordManifest["mic"];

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

/**
 * Reads the JSON file of the audio record. Gives null if the value does not have the form
 * of docs/call-record.md. If not, gives a new object with only the known keys. It never throws.
 */
export function parseCallRecordManifest(raw: unknown): CallRecordManifest | null {
  const result = CallRecordManifestSchema.safeParse(raw);
  return result.success ? result.data : null;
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
