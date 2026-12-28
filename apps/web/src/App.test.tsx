import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";
import { Captions } from "./components/Captions.js";
import { TelemetryPanel } from "./components/TelemetryPanel.js";
import { TranscriptView } from "./components/TranscriptView.js";

describe("App and TelemetryPanel", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders agent mode by default with captions aria-live=polite and mode toggle", () => {
    render(<App initialView="call" />);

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

  it("opens the landing page in agent mode, with one start button and the mute toggle", () => {
    render(<App />);

    expect(screen.getByTestId("landing-hero")).toBeTruthy();
    expect(screen.getAllByTestId("start-call-btn")).toHaveLength(1);
    expect(screen.getByTestId("start-call-btn").textContent).toBe("Start a call");
    expect(screen.getByTestId("mute-toggle-btn").textContent).toBe("Mute Output");
    expect(screen.getByTestId("landing-pipeline")).toBeTruthy();
    expect(screen.getByTestId("landing-tech")).toBeTruthy();
    expect(screen.getByTestId("start-call-cta")).toBeTruthy();
    expect(screen.queryByTestId("call-screen")).toBeNull();
  });

  it("opens the call screen in echo mode, with telemetry in closed developer details", () => {
    render(<App echoMode={true} />);

    expect(screen.getByTestId("call-screen")).toBeTruthy();
    expect(screen.queryByTestId("landing-hero")).toBeNull();
    const details = screen.getByTestId("developer-details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.contains(screen.getByTestId("frames-sent"))).toBe(true);
    expect(screen.getAllByTestId("start-call-btn")).toHaveLength(1);
  });

  it("clips the horizontal overflow of the orb on the landing hero and the call screen", () => {
    render(<App />);
    const hero = screen.getByTestId("landing-hero");
    expect(hero.classList.contains("overflow-x-clip")).toBe(true);
    expect(screen.getByTestId("orb").closest(".overflow-x-clip")).not.toBeNull();
    expect(screen.getByTestId("orb").closest(".overflow-x-clip")).toBe(hero);
    cleanup();

    render(<App echoMode={true} />);
    const callScreen = screen.getByTestId("call-screen");
    expect(callScreen.classList.contains("overflow-x-clip")).toBe(true);
    expect(screen.getByTestId("orb").closest(".overflow-x-clip")).not.toBeNull();
    expect(screen.getByTestId("orb").closest(".overflow-x-clip")).toBe(callScreen);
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
          clientVadTriggersDuringPlayback: 1,
          clientVadMisfiresDuringPlayback: 0,
          bargeInCount: 1,
          lastDetectToStopMs: 2.5,
          echoOnsetCount: 3,
          lastEchoDelayMs: 628.4,
          outputDeviceType: "bluetooth",
        }}
      />,
    );

    expect(screen.getByTestId("frames-sent").textContent).toBe("150");
    expect(screen.getByTestId("pre-ready-dropped").textContent).toBe("2");
    expect(screen.getByTestId("start-delay-ms").textContent).toBe("14.2 ms");
    expect(screen.getByTestId("drift-frames").textContent).toBe("-1 frames (-2 / 0)");
    expect(screen.getByTestId("playback-underruns-overflows").textContent).toBe("0 / 3");
    expect(screen.getByTestId("ws-buffered-amount").textContent).toBe("640 B / 1920 B");
    expect(screen.getByTestId("echo-telemetry").textContent).toBe("3 / 628 ms");
    expect(screen.getByTestId("output-device-telemetry").textContent).toBe("bluetooth");
    expect(screen.getByTestId("ws-rtt").textContent).toBe("n/a (no protocol ping)");
  });

  it("renders per-turn client latencies in TelemetryPanel and DESIGN §5.2 table in TranscriptView", () => {
    const onLoad = vi.fn();
    render(
      <>
        <TelemetryPanel
          telemetry={{
            captureSampleRate: 48000,
            inputChannels: 1,
            framesSent: 50,
            captureSeqGaps: 0,
            preReadyDropped: 0,
            startDelayMs: 10,
            driftFrames: 0,
            minDriftFrames: 0,
            maxDriftFrames: 0,
            playbackFramesReceived: 10,
            playbackSeqGaps: 0,
            playbackDuplicates: 0,
            playbackTurnId: 1,
            playbackBufferedMs: 0,
            playbackPlayedMs: 160,
            playbackUnderruns: 0,
            playbackOverflows: 0,
            playbackWindowRmsDb: -20,
            playbackMaxWindowRmsDb: -15,
            wsBufferedAmount: 0,
            maxWsBufferedAmount: 640,
            clientVadTriggersDuringPlayback: 0,
            clientVadMisfiresDuringPlayback: 0,
            bargeInCount: 0,
            lastDetectToStopMs: null,
            echoOnsetCount: 0,
            lastEchoDelayMs: null,
            outputDeviceType: null,
          }}
          turnLatencies={[
            {
              turnId: 1,
              t0Seq: 12,
              totalServerMs: 210.5,
              totalClientMs: 245.2,
              clientLatencySource: "baseLatency",
              outcome: "ok",
            },
          ]}
        />
        <TranscriptView
          sessionId="11111111-1111-4111-8111-111111111111"
          endReason="user_end_call"
          status="loaded"
          error={null}
          onLoadTranscript={onLoad}
          data={{
            session: {
              id: "11111111-1111-4111-8111-111111111111",
              started_at: 1000,
              ended_at: 2000,
              end_reason: "user_end_call",
              timezone: "UTC",
              config: {},
            },
            transcript: [
              {
                turn_id: 1,
                role: "user",
                kind: "reply",
                text: "Hello.",
                spoken_text: null,
                played_ms: null,
                interrupted: false,
                heard_estimated: false,
                tool_calls: [],
                created_at: 1200,
              },
            ],
            metrics: [
              {
                turn_id: 1,
                t0_seq: 12,
                vad_end_ms: 576,
                stt_final_ms: 80,
                llm_first_token_ms: 20,
                first_sentence_ms: 5,
                tool_ms: null,
                first_sentence_start_ms: null,
                tool_start_ms: null,
                ack_audio_ms: null,
                tts_first_audio_ms: 20,
                total_ms: 210.5,
                total_client_ms: null,
                client_latency_source: null,
                detect_to_stop_ms: null,
                llm_provider: "fake-qwen",
                outcome: "ok",
              },
            ],
            errors: [],
          }}
        />
      </>,
    );

    expect(screen.getByTestId("client-latency-row").textContent).toContain("245.2 ms");
    expect(screen.getByTestId("client-latency-row").textContent).toContain("baseLatency");
    fireEvent.click(screen.getByTestId("view-transcript-btn"));
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("session-transcript-item").textContent).toContain("Hello.");
    expect(screen.getByTestId("session-metrics-row").textContent).toContain("576.0 ms");
    expect(screen.getByTestId("session-metrics-row").textContent).toContain("210.5 ms");
  });

  it("renders the transcript and the metrics as before when the session response has the key summary", () => {
    render(
      <TranscriptView
        sessionId="11111111-1111-4111-8111-111111111111"
        endReason="user_end_call"
        status="loaded"
        error={null}
        onLoadTranscript={vi.fn()}
        data={{
          session: {
            id: "11111111-1111-4111-8111-111111111111",
            started_at: 1000,
            ended_at: 2000,
            end_reason: "user_end_call",
            timezone: "UTC",
            config: {},
          },
          transcript: [
            {
              turn_id: 1,
              role: "user",
              kind: "reply",
              text: "Where is order 1042?",
              spoken_text: null,
              played_ms: null,
              interrupted: false,
              heard_estimated: false,
              tool_calls: [],
              created_at: 1200,
            },
          ],
          metrics: [
            {
              turn_id: 1,
              t0_seq: 12,
              vad_end_ms: 576,
              stt_final_ms: 80,
              llm_first_token_ms: 20,
              first_sentence_ms: 5,
              tool_ms: null,
              first_sentence_start_ms: null,
              tool_start_ms: null,
              ack_audio_ms: null,
              tts_first_audio_ms: 20,
              total_ms: 210.5,
              total_client_ms: null,
              client_latency_source: null,
              detect_to_stop_ms: null,
              llm_provider: "fake-qwen",
              outcome: "ok",
            },
          ],
          errors: [],
          summary: {
            status: "ok",
            intent: "Check an order",
            orders: [{ order_id: "1042", status: "shipped" }],
            result: "The agent gave the status.",
            follow_up: null,
            model: "openai/gpt-oss-20b",
            prompt_version: "summary-v1",
            reason: null,
            created_at: 2100,
          },
        }}
      />,
    );

    expect(screen.getByTestId("session-transcript-item").textContent).toContain(
      "Where is order 1042?",
    );
    expect(screen.getByTestId("session-metrics-row").textContent).toContain("576.0 ms");
    expect(screen.getByTestId("session-metrics-row").textContent).toContain("210.5 ms");
  });

  it("renders interrupted label on interrupted agent turns in live Captions", () => {
    render(
      <Captions
        activeTool={null}
        captions={[
          {
            kind: "agent",
            id: "agent-1",
            turnId: 1,
            sentences: [{ idx: 0, text: "First sentence." }],
            text: "First sentence.",
            interrupted: true,
          },
          {
            kind: "agent",
            id: "agent-2",
            turnId: 2,
            sentences: [{ idx: 0, text: "Second sentence." }],
            text: "Second sentence.",
            interrupted: false,
          },
        ]}
      />,
    );

    const badges = screen.getAllByTestId("caption-agent-interrupted");
    expect(badges).toHaveLength(1);
    expect(badges[0]!.textContent).toBe("interrupted");
  });
});
