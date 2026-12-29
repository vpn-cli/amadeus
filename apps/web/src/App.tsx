import type { SessionMode } from "@amadeus/protocol";
import { useEffect, useRef, useState } from "react";
import { createSessionDataFetcher, type SessionDataFetcher } from "./call/session-data.js";
import { useVoiceCall } from "./call/useVoiceCall.js";
import { CallControls } from "./components/CallControls.js";
import { Captions } from "./components/Captions.js";
import { EchoHint } from "./components/EchoHint.js";
import { Header } from "./components/Header.js";
import { LatencyWaterfall } from "./components/LatencyWaterfall.js";
import { SavedCallCost } from "./components/SavedCallCost.js";
import { StatusPill } from "./components/StatusPill.js";
import { TelemetryPanel } from "./components/TelemetryPanel.js";
import { TranscriptView } from "./components/TranscriptView.js";
import { buttonPrimary, buttonSecondary } from "./components/ui.js";
import { InspectorPage } from "./inspector/InspectorPage.js";
import { SESSION_QUERY_PARAM, readSessionParam } from "./inspector/session-id.js";
import { LandingSections } from "./landing/LandingSections.js";
import { useLandingMotion } from "./landing/useLandingMotion.js";
import { Orb } from "./orb/Orb.js";

export type AppView = "landing" | "call" | "inspector";

export interface AppProps {
  readonly mode?: SessionMode;
  readonly echoMode?: boolean;
  /** First view. Default: "call" in echo mode, else "landing". */
  readonly initialView?: AppView;
}

/** The open call inspector. App keeps it in state, so the fetcher keeps its identity between renders. */
interface OpenInspector {
  readonly sessionId: string;
  readonly fetcher: SessionDataFetcher;
  readonly closeLabel: string;
  /** The view after the close. "landing" also removes the key session from the query. */
  readonly closeTo: "landing" | "call";
}

/**
 * ENTRY A, the page link: `/?session=<id>`. The fetcher has no token, because the token
 * must not be in the page URL (docs/abuse-protection.md). An empty or malformed value also
 * opens the inspector, which then shows its malformed state.
 */
function inspectorFromPageLink(): OpenInspector | null {
  if (typeof window === "undefined") {
    return null;
  }
  const value = readSessionParam(window.location.search);
  if (value === null) {
    return null;
  }
  return {
    sessionId: value,
    fetcher: createSessionDataFetcher(value, null),
    closeLabel: "Back to the start page",
    closeTo: "landing",
  };
}

/** Removes only the key session from the query of the page URL. The other keys and the hash stay. */
function removeSessionParam(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete(SESSION_QUERY_PARAM);
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
}

export function App({ mode, echoMode, initialView }: AppProps) {
  const call = useVoiceCall({
    ...(mode !== undefined ? { mode } : {}),
    ...(echoMode !== undefined ? { echoMode } : {}),
  });
  const [inspector, setInspector] = useState<OpenInspector | null>(inspectorFromPageLink);
  const [view, setView] = useState<AppView>(() =>
    inspector !== null ? "inspector" : (initialView ?? (call.echoMode ? "call" : "landing")),
  );
  const rootRef = useRef<HTMLDivElement | null>(null);
  useLandingMotion(rootRef, view === "landing");

  const isBusy =
    call.connectionStatus === "requesting_mic" ||
    call.connectionStatus === "connecting" ||
    call.connectionStatus === "connected";

  // F6: startCall() creates and resumes the AudioContexts. It must run first and
  // synchronously in the click handler. The view change comes after it.
  const startCallFromLanding = (): void => {
    void call.startCall();
    setView("call");
  };

  // The call screen and the inspector start at the top of the page.
  useEffect(() => {
    if (view !== "landing" && typeof window.scrollTo === "function" && window.scrollY > 0) {
      window.scrollTo({ top: 0, behavior: "instant" });
    }
  }, [view]);

  const backToLanding = (): void => {
    setView("landing");
  };

  // ENTRY B, the call screen: the fetcher of the controller sends the session token.
  const openInspectorFromCall = (): void => {
    const sessionId = call.sessionId;
    if (sessionId === null) {
      return;
    }
    const fetcher = call.getSessionDataFetcher();
    if (fetcher === null) {
      return;
    }
    setInspector({ sessionId, fetcher, closeLabel: "Back to the call", closeTo: "call" });
    setView("inspector");
  };

  const closeInspector = (): void => {
    const closeTo = inspector?.closeTo ?? "landing";
    if (closeTo === "landing") {
      removeSessionParam();
    }
    setInspector(null);
    setView(closeTo);
  };

  if (view === "inspector" && inspector !== null) {
    return (
      <div ref={rootRef} className="min-h-dvh bg-bg text-text">
        <Header echoMode={call.echoMode} outputMuted={call.outputMuted} onToggleMute={call.toggleMute} />
        <main>
          <InspectorPage
            sessionId={inspector.sessionId}
            fetcher={inspector.fetcher}
            onClose={closeInspector}
            closeLabel={inspector.closeLabel}
          />
        </main>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="min-h-dvh bg-bg text-text">
      <Header
        echoMode={call.echoMode}
        outputMuted={call.outputMuted}
        onToggleMute={call.toggleMute}
        {...(view === "call" && !isBusy ? { onHome: backToLanding } : {})}
      />

      <main>
        <section
          aria-label={view === "landing" ? "Amadeus" : "Call"}
          data-testid={view === "landing" ? "landing-hero" : "call-screen"}
          data-view={view}
          className={
            view === "landing"
              ? "relative flex min-h-dvh flex-col items-center justify-center overflow-x-clip px-gutter pt-20 pb-12"
              : "mx-auto flex min-h-dvh max-w-3xl flex-col items-center overflow-x-clip px-gutter pt-24 pb-16"
          }
        >
          <Orb
            state={call.serverState}
            readLevels={call.readLevels}
            className={
              view === "landing"
                ? "aspect-square w-[min(82vw,48vh,540px)]"
                : "aspect-square w-[min(82vw,46vh,500px)]"
            }
          />

          {view === "landing" ? (
            <div data-hero-copy className="relative z-10 mt-2 flex flex-col items-center text-center">
              <h1 className="text-display font-semibold tracking-tighter text-text">Amadeus</h1>
              <p className="mt-6 max-w-xl text-lg text-balance text-muted md:text-xl">
                A real-time voice agent. Talk to it, and interrupt it when you like.
              </p>
              <button
                type="button"
                data-testid="start-call-btn"
                data-orb-excite
                disabled={isBusy}
                onClick={startCallFromLanding}
                className={`${buttonPrimary} mt-10`}
              >
                Start a call
              </button>
              <p className="mt-4 text-sm text-muted">Uses your microphone. Headphones help.</p>
            </div>
          ) : (
            <div className="relative z-10 flex w-full flex-col items-center gap-8">
              <StatusPill
                connectionStatus={call.connectionStatus}
                serverState={call.serverState}
                sessionId={call.sessionId}
                endReason={call.endReason}
                refused={call.refusal !== null}
              />

              <CallControls
                echoMode={call.echoMode}
                connectionStatus={call.connectionStatus}
                errorMessage={call.errorMessage}
                errorRecoverable={call.errorRecoverable}
                refusal={call.refusal}
                onStartCall={() => void call.startCall()}
                onEndCall={call.endCall}
                onDismissError={call.dismissError}
              />

              {!call.echoMode && call.connectionStatus === "connected" && (
                <EchoHint key={call.sessionId} echoCount={call.telemetry.echoOnsetCount} />
              )}

              {!call.echoMode && (
                <Captions captions={call.captions} activeTool={call.activeTool} />
              )}

              {!call.echoMode && call.endReason !== null && call.sessionId !== null && (
                <TranscriptView
                  sessionId={call.sessionId}
                  endReason={call.endReason}
                  status={call.transcriptStatus}
                  data={call.transcriptData}
                  error={call.transcriptError}
                  onLoadTranscript={() => void call.loadTranscript()}
                />
              )}

              {!call.echoMode && call.endReason !== null && call.sessionId !== null && (
                <SavedCallCost state={call.callCost} />
              )}

              {!call.echoMode && call.endReason !== null && call.sessionId !== null && (
                <button
                  type="button"
                  data-testid="open-inspector-btn"
                  onClick={openInspectorFromCall}
                  className={buttonSecondary}
                >
                  Open call inspector
                </button>
              )}

              {!call.echoMode && <LatencyWaterfall turns={call.turnMetrics} />}

              <details
                data-testid="developer-details"
                className="group w-full rounded-lg border border-line bg-surface"
              >
                <summary className="flex items-center justify-between rounded-lg px-5 py-4 text-sm font-medium text-muted transition-colors duration-(--duration-base) hover:text-text">
                  Developer details
                  <span aria-hidden="true" className="font-mono text-xs transition-transform duration-(--duration-base) group-open:rotate-90">
                    &gt;
                  </span>
                </summary>
                <div className="space-y-5 border-t border-line px-5 py-5">
                  <div className="flex flex-wrap items-center gap-3 text-sm text-muted">
                    <span>Session mode</span>
                    <button
                      type="button"
                      data-testid="mode-toggle-btn"
                      data-mode={call.mode}
                      disabled={isBusy}
                      onClick={() => call.setMode(call.mode === "agent" ? "echo" : "agent")}
                      className={buttonSecondary}
                    >
                      Mode: {call.mode}
                    </button>
                  </div>
                  <TelemetryPanel
                    telemetry={call.telemetry}
                    turnLatencies={call.turnLatencies}
                  />
                </div>
              </details>

              {!isBusy && (
                <button type="button" onClick={backToLanding} className={buttonSecondary}>
                  Back to overview
                </button>
              )}
            </div>
          )}
        </section>

        {view === "landing" && (
          <LandingSections onStartCall={startCallFromLanding} startDisabled={isBusy} />
        )}
      </main>
    </div>
  );
}
