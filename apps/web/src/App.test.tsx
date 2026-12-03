import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";
import { TelemetryPanel } from "./components/TelemetryPanel.js";

describe("App and TelemetryPanel", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders agent mode by default with captions aria-live=polite and mode toggle", () => {
    render(<App />);

    expect(screen.queryByTestId("echo-safety-note")).toBeNull();
    expect(screen.getByTestId("mute-toggle-btn").textContent).toBe("Mute Output");
    expect(screen.getByTestId("mode-toggle-btn").textContent).toBe("Mode: agent");
    expect(
      screen.getByTestId("captions-region").getAttribute("aria-live"),
    ).toBe("polite");

    fireEvent.click(screen.getByTestId("mode-toggle-btn"));
    expect(screen.getByTestId("mode-toggle-btn").textContent).toBe("Mode: echo");
    expect(screen.getByTestId("echo-safety-note")).toBeTruthy();
    expect(screen.getByTestId("mute-toggle-btn").textContent).toBe(
      "Unmute Echo Output",
    );
  });

  it("renders echo safety notice and toggles mute label in echoMode", () => {
    render(<App echoMode={true} />);

    expect(screen.getByTestId("echo-safety-note")).toBeTruthy();
    const muteBtn = screen.getByTestId("mute-toggle-btn");
    expect(muteBtn.textContent).toBe("Unmute Echo Output");

    fireEvent.click(muteBtn);
    expect(muteBtn.textContent).toBe("Mute Echo Output");
  });

  it("displays telemetry values including overflows, drift min/max, ws bufferedAmount, and WS RTT n/a", () => {
    render(
      <TelemetryPanel
        telemetry={{
          captureSampleRate: 48000,
          inputChannels: 2,
          framesSent: 150,
          captureSeqGaps: 0,
          preReadyDropped: 2,
          startDelayMs: 14.2,
          driftFrames: -1,
          minDriftFrames: -2,
          maxDriftFrames: 0,
          playbackFramesReceived: 149,
          playbackSeqGaps: 0,
          playbackDuplicates: 1,
          playbackTurnId: 1,
          playbackBufferedMs: 60.0,
          playbackPlayedMs: 2800.0,
          playbackUnderruns: 0,
          playbackOverflows: 3,
          playbackWindowRmsDb: -18.5,
          playbackMaxWindowRmsDb: -12.3,
          wsBufferedAmount: 640,
          maxWsBufferedAmount: 1920,
        }}
      />,
    );

    expect(screen.getByTestId("frames-sent").textContent).toBe("150");
    expect(screen.getByTestId("pre-ready-dropped").textContent).toBe("2");
    expect(screen.getByTestId("start-delay-ms").textContent).toBe("14.2 ms");
    expect(screen.getByTestId("drift-frames").textContent).toBe("-1 frames (-2 / 0)");
    expect(screen.getByTestId("playback-underruns-overflows").textContent).toBe("0 / 3");
    expect(screen.getByTestId("ws-buffered-amount").textContent).toBe("640 B / 1920 B");
    expect(screen.getByTestId("ws-rtt").textContent).toBe("n/a (no protocol ping)");
  });
});
