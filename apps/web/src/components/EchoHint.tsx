import { useState } from "react";
import { buttonQuiet } from "./ui.js";

/** One echo can be a chance match. The second one shows that the speaker echoes. */
export const ECHO_HINT_COUNT = 2;

export interface EchoHintProps {
  /** The speech starts of this call that were an echo of the agent (CallTelemetry.echoOnsetCount). */
  readonly echoCount: number;
}

/**
 * One quiet line that tells the caller to use a different speaker. The call goes on.
 * Give the session ID as the key: a dismissed hint stays away until the next call.
 * Design pass: frontend-design (2026-12-29)
 */
export function EchoHint({ echoCount }: EchoHintProps) {
  const [isDismissed, setIsDismissed] = useState(false);
  if (isDismissed || echoCount < ECHO_HINT_COUNT) {
    return null;
  }
  return (
    <div
      role="status"
      data-testid="echo-hint"
      className="flex w-full max-w-xl items-center justify-between gap-3 rounded-md border border-line bg-surface py-2 pr-2 pl-4 text-sm text-text"
    >
      <span>Your speaker is echoing. Headphones or the built-in speaker work better.</span>
      <button
        type="button"
        data-testid="dismiss-echo-hint-btn"
        onClick={() => setIsDismissed(true)}
        className={buttonQuiet}
      >
        Dismiss
      </button>
    </div>
  );
}
