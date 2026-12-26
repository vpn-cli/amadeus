import type { FallbackCause } from "../session/types.js";

/**
 * Text of the agent error clip. It plays after a failure of the LLM, tool or
 * TTS stage, so it does not say that the caller was not heard.
 */
export const AGENT_ERROR_CLIP_TEXT =
  "Sorry, I am having trouble on my side. Please try again in a moment.";

/**
 * The fallback clip that plays:
 * - "not_heard": the present fallback clip (FALLBACK_CLIP_TEXT).
 * - "agent_error": the agent error clip (AGENT_ERROR_CLIP_TEXT).
 */
export type FallbackClipVariant = "not_heard" | "agent_error";

/**
 * Selects the fallback clip from the cause of the clip and the audio of the
 * agent error clip. The runtime (audio) and the store executor (text) both call
 * this function with the same inputs, so the stored text agrees with the audio.
 * The present clip is the default: it plays for the cause not_heard, for no
 * cause, and when the agent error audio is not set or is empty.
 */
export function selectFallbackClipVariant(
  cause: FallbackCause | undefined,
  agentErrorClip: Uint8Array | undefined,
): FallbackClipVariant {
  if (
    cause === "agent_error" &&
    agentErrorClip !== undefined &&
    agentErrorClip.byteLength > 0
  ) {
    return "agent_error";
  }
  return "not_heard";
}
