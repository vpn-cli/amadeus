// Ends a call in an e2e script.
//
// Rule G32 (docs/DESIGN.md): after a goodbye of the user, the server ends the call 1.5 s
// (closeGraceMs) after the reply. Turn 4 of fixtures/audio/speech-normal ("Thanks, that's all.") is
// such a goodbye. Then the end-call button is gone, and a click on it waits for its full timeout.
// The end reason is user_end_call in both cases: a click (END_CALL) and the end by the server.
// Today the fake STT of agent.e2e.ts gives "Hello." for each turn, so this end does not occur
// there. A scripted or real STT gets to it.
import type { Page } from "playwright";

/** The time for one try of the end-call click. A miss is not an error. */
export const END_CALL_CLICK_TIMEOUT_MS = 3_000;

/**
 * If the call is still connected, clicks end-call-btn one time with a short timeout, and ignores
 * a miss. Then waits until connection-status has data-status="disconnected".
 *
 * The click is a dispatched DOM event, as in clickWhenEnabled of agent.e2e.ts: locator.click
 * waits for animation frames, and a busy renderer can delay them for a long time.
 */
export async function endCallSafely(page: Page, disconnectTimeoutMs: number): Promise<void> {
  const status = await page.evaluate(
    () =>
      document.querySelector('[data-testid="connection-status"]')?.getAttribute("data-status") ?? null,
  );
  if (status === "connected") {
    try {
      await page.waitForSelector('[data-testid="end-call-btn"]:not([disabled])', {
        state: "visible",
        timeout: END_CALL_CLICK_TIMEOUT_MS,
      });
      await page
        .getByTestId("end-call-btn")
        .dispatchEvent("click", undefined, { timeout: END_CALL_CLICK_TIMEOUT_MS });
    } catch {
      // The server ended the call first, so the button is gone. The wait below decides.
    }
  }
  await page.waitForSelector('[data-testid="connection-status"][data-status="disconnected"]', {
    timeout: disconnectTimeoutMs,
  });
}
