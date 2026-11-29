import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.js";

describe("CallControls (Spec section 6 row 1)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows permission banner and creates no session when getUserMedia rejects", async () => {
    const fetchMock = vi.fn();
    const closeSpy = vi.fn().mockResolvedValue(undefined);

    vi.stubGlobal(
      "AudioContext",
      class {
        sampleRate = 48000;
        state = "running";
        close = closeSpy;
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi
          .fn()
          .mockRejectedValue(new DOMException("Permission denied", "NotAllowedError")),
      },
    });

    render(<App echoMode={true} />);

    fireEvent.click(screen.getByTestId("start-call-btn"));

    const banner = await screen.findByTestId("error-banner");
    expect(banner.textContent).toMatch(/Microphone permission was denied/i);

    await waitFor(() => {
      expect(closeSpy).toHaveBeenCalledTimes(2);
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
