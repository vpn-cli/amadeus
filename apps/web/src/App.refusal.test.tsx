import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";

describe("App with a refused call", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows the refusal view on the call screen in place of the raw status text", async () => {
    vi.stubGlobal(
      "AudioContext",
      class {
        sampleRate = 48000;
        state = "running";
        audioWorklet = { addModule: vi.fn(async () => {}) };
        resume = vi.fn(async () => {});
        close = vi.fn(async () => {});
      },
    );
    const fetchMock = vi.fn(async () =>
      Response.json({ error: "too_many_sessions", message: "x" }, { status: 503 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] }));
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    render(<App />);
    fireEvent.click(screen.getAllByTestId("start-call-btn")[0]!);

    const notice = await screen.findByTestId("refusal-notice");
    expect(notice.getAttribute("data-kind")).toBe("too_many_sessions");
    expect(screen.getByTestId("call-screen").textContent).not.toContain("POST /sessions failed");
    expect(screen.getByTestId("status-headline").textContent).toBe("Call not started");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("refusal-retry-btn"));
    expect(screen.queryByTestId("refusal-notice")).toBeNull();
    expect((await screen.findByTestId("refusal-notice")).getAttribute("data-kind")).toBe(
      "too_many_sessions",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });
});
