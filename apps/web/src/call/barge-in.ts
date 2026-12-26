/**
 * Two-stage barge-in: the pure decision and the URL option.
 *
 * With the option on, the client pauses the playback at the speech onset. It commits the
 * interrupt only when the speech lasts for the commit limit or more. A shorter sound
 * continues the playback (the client then sends `resume`). See docs/barge-in-two-stage.md.
 *
 * This module has no I/O, no clock and no timer. The caller gives each time in ms.
 * The caller also gives the URL search string (for example the search part of the page URL),
 * so that this module does not read the page.
 */

/** URL parameter of the option: `?bargein=two-stage`. */
export const BARGE_IN_QUERY_PARAM = "bargein";
/** The value of BARGE_IN_QUERY_PARAM that turns the two-stage barge-in on. */
export const BARGE_IN_TWO_STAGE_VALUE = "two-stage";
/** URL parameter of the commit limit in ms: `?bargein_commit_ms=<integer>`. */
export const BARGE_IN_COMMIT_QUERY_PARAM = "bargein_commit_ms";
/** The lowest commit limit (ms) that the URL option accepts. */
export const BARGE_IN_COMMIT_MS_MIN = 1;
/**
 * The highest commit limit (ms) that the URL option accepts. It is equal to the upper bound of
 * paused_ms on the server, because a pause ends at the commit limit at the latest.
 */
export const BARGE_IN_COMMIT_MS_MAX = 5000;

export type BargeInConfig =
  | { readonly mode: "one-stage" }
  | { readonly mode: "two-stage"; readonly commitLimitMs: number };

const ONE_STAGE: BargeInConfig = { mode: "one-stage" };
const COMMIT_MS_PATTERN = /^[0-9]+$/;

/**
 * Reads the option and the commit limit from a URL search string.
 * The result is two-stage only when `bargein=two-stage` and `bargein_commit_ms` is an integer
 * from BARGE_IN_COMMIT_MS_MIN to BARGE_IN_COMMIT_MS_MAX. There is no default commit limit:
 * in all other cases (also a parse error) the result is one-stage.
 */
export function resolveBargeInConfig(search = ""): BargeInConfig {
  try {
    const params = new URLSearchParams(search);
    if (params.get(BARGE_IN_QUERY_PARAM) !== BARGE_IN_TWO_STAGE_VALUE) {
      return ONE_STAGE;
    }
    const raw = params.get(BARGE_IN_COMMIT_QUERY_PARAM);
    if (raw === null || !COMMIT_MS_PATTERN.test(raw)) {
      return ONE_STAGE;
    }
    const commitLimitMs = Number(raw);
    if (
      !Number.isSafeInteger(commitLimitMs) ||
      commitLimitMs < BARGE_IN_COMMIT_MS_MIN ||
      commitLimitMs > BARGE_IN_COMMIT_MS_MAX
    ) {
      return ONE_STAGE;
    }
    return { mode: "two-stage", commitLimitMs };
  } catch {
    return ONE_STAGE;
  }
}

/**
 * An input of the decision. `onset` and `speech_end` come from the client VAD.
 * `time` is a clock tick of the caller, so that a long speech commits at the limit.
 */
export type BargeInEvent =
  | { readonly kind: "onset"; readonly atMs: number }
  | { readonly kind: "speech_end"; readonly atMs: number }
  | { readonly kind: "time"; readonly atMs: number };

export type BargeInState =
  | { readonly phase: "playing" }
  | { readonly phase: "paused"; readonly onsetAtMs: number };

/**
 * - `pause`: stop the playback and keep the audio that was not played.
 * - `commit`: send interrupt and remove the kept audio.
 * - `continue`: start the playback again at the first sample that was not played, and send resume.
 * - `none`: do nothing.
 */
export type BargeInAction = "pause" | "commit" | "continue" | "none";

export interface BargeInDecision {
  readonly state: BargeInState;
  readonly action: BargeInAction;
}

export const INITIAL_BARGE_IN_STATE: BargeInState = Object.freeze({ phase: "playing" });

const PLAYING: BargeInState = INITIAL_BARGE_IN_STATE;

/**
 * Gives the next state and the action for one event. It does not change its inputs.
 * - playing + onset(t): paused at t, `pause`.
 * - playing + speech_end or time: `none`.
 * - paused + onset: the same state (the first onset stays), `none`.
 * - paused + speech_end(t): `commit` if t - onset >= limit, else `continue`. The state is playing.
 * - paused + time(t): `commit` (state playing) if t - onset >= limit, else `none` (same state).
 */
export function decideBargeIn(
  state: BargeInState,
  event: BargeInEvent,
  commitLimitMs: number,
): BargeInDecision {
  if (state.phase === "playing") {
    if (event.kind === "onset") {
      return { state: { phase: "paused", onsetAtMs: event.atMs }, action: "pause" };
    }
    return { state, action: "none" };
  }

  const reachedLimit = event.atMs - state.onsetAtMs >= commitLimitMs;
  switch (event.kind) {
    case "onset":
      return { state, action: "none" };
    case "speech_end":
      return { state: PLAYING, action: reachedLimit ? "commit" : "continue" };
    case "time":
      return reachedLimit ? { state: PLAYING, action: "commit" } : { state, action: "none" };
  }
}
