import { useEffect, useState } from "react";
import type { RefusalView } from "../call/refusal.js";
import { buttonPrimary, panel } from "./ui.js";

export interface RefusalNoticeProps {
  readonly view: RefusalView;
  readonly onRetry: () => void;
}

const TICK_MS = 1000;

/** The button shows the time that is left, so its text keeps the full contrast of muted on raised. */
const buttonWaiting =
  "inline-flex cursor-not-allowed items-center justify-center rounded-pill border border-line bg-raised px-7 py-3.5 text-base font-semibold text-muted tabular-nums";

/** The text of the button for the time that is left. */
export function retryLabel(waitMs: number): string {
  if (waitMs <= 0) {
    return "Try again";
  }
  const seconds = Math.ceil(waitMs / 1000);
  if (seconds < 60) {
    return `Try again in ${seconds} s`;
  }
  const minutes = Math.ceil(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const parts = [hours > 0 ? `${hours} h` : "", minutes % 60 > 0 ? `${minutes % 60} min` : ""];
  return `Try again in ${parts.filter((part) => part !== "").join(" ")}`;
}

/**
 * Why a call did not start and when to try again. It takes the place of the start button.
 * It sends no request and opens no microphone: only a click on the button starts a call.
 * Design pass: frontend-design (2026-12-29)
 */
export function RefusalNotice({ view, onRetry }: RefusalNoticeProps) {
  const { retryAtMs } = view;
  const [nowMs, setNowMs] = useState(() => Date.now());
  const waitMs = retryAtMs === null ? 0 : retryAtMs - nowMs;
  const isWaiting = waitMs > 0;

  useEffect(() => {
    if (!isWaiting) {
      return;
    }
    const timer = setInterval(() => setNowMs(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [isWaiting]);

  return (
    <div
      data-testid="refusal-notice"
      data-kind={view.kind}
      className={`${panel} flex w-full max-w-md flex-col items-center gap-6 p-6 text-center`}
    >
      <div role="alert">
        <h2 className="text-lg font-semibold text-balance text-text">{view.title}</h2>
        <p className="mt-2 text-base text-balance text-muted">{view.sentence}</p>
      </div>
      <button
        type="button"
        data-testid="refusal-retry-btn"
        disabled={isWaiting}
        onClick={onRetry}
        className={isWaiting ? buttonWaiting : buttonPrimary}
      >
        {retryLabel(waitMs)}
      </button>
    </div>
  );
}
