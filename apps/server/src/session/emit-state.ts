import { reduce } from "./reducer.js";
import type {
  Effect,
  ReduceResult,
  ReducerEvent,
  SessionConfig,
  SessionContext,
} from "./types.js";

/**
 * Pure wrapper around `reduce` that emits `send_state` once on state-name change,
 * obeying [DECIDED R12, N7].
 */
export function reduceWithState(
  prevState: SessionContext,
  event: ReducerEvent,
  config: SessionConfig,
): ReduceResult {
  const result = reduce(prevState, event, config);
  if (result.state.state === prevState.state || result.silentEnd) {
    return result;
  }

  const stateEffect: Effect = {
    type: "send_state",
    state: result.state.state,
  };

  if (result.state.state === "ENDED") {
    const insertIdx = result.effects.findIndex(
      (e) => e.type === "send_call_ended" || e.type === "close_ws",
    );
    const idx = insertIdx === -1 ? result.effects.length : insertIdx;
    return {
      ...result,
      effects: [
        ...result.effects.slice(0, idx),
        stateEffect,
        ...result.effects.slice(idx),
      ],
    };
  }

  return {
    ...result,
    effects: [...result.effects, stateEffect],
  };
}
