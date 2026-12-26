import { useCallback, useEffect, useState } from "react";
import type { CallRecordManifest } from "./call-record.js";
import type { SessionDataFetcher } from "../call/session-data.js";
import { loadCallRecord, loadSession, type SessionLoadResult } from "./load.js";

/** Makes and revokes object URLs. jsdom has no URL.createObjectURL, so tests give a fake port. */
export interface ObjectUrlPort {
  readonly create: (blob: Blob) => string;
  readonly revoke: (url: string) => void;
}

/** The port of the browser. It reads URL.createObjectURL and URL.revokeObjectURL at the time of each call. */
export const browserObjectUrls: ObjectUrlPort = Object.freeze({
  create: (blob: Blob) => URL.createObjectURL(blob),
  revoke: (url: string) => URL.revokeObjectURL(url),
});

export type InspectorSessionState = { readonly kind: "loading" } | SessionLoadResult;

export type InspectorRecordState =
  | { readonly kind: "pending" }
  | { readonly kind: "none" }
  | {
      readonly kind: "ready";
      readonly manifest: CallRecordManifest;
      readonly micUrl: string | null;
      readonly agentUrl: string | null;
    }
  | { readonly kind: "failed"; readonly message: string };

export interface InspectorData {
  readonly session: InspectorSessionState;
  readonly record: InspectorRecordState;
  readonly reload: () => void;
}

const LOADING: InspectorSessionState = Object.freeze({ kind: "loading" });
const PENDING: InspectorRecordState = Object.freeze({ kind: "pending" });
const NONE: InspectorRecordState = Object.freeze({ kind: "none" });

/** The state of one run, with the arguments of that run. A state of an older run is not shown. */
interface RunState {
  readonly sessionId: string;
  readonly fetcher: SessionDataFetcher;
  readonly objectUrls: ObjectUrlPort;
  readonly run: number;
  readonly session: InspectorSessionState;
  readonly record: InspectorRecordState;
}

/**
 * Loads the saved session and the audio record of one call for the inspector page.
 * Each set of arguments (and each reload) starts one run with its own AbortController.
 * The cleanup of a run aborts its requests and revokes each object URL that the run made.
 */
export function useInspectorData(
  sessionId: string,
  fetcher: SessionDataFetcher,
  objectUrls: ObjectUrlPort = browserObjectUrls,
): InspectorData {
  const [run, setRun] = useState(0);
  const [state, setState] = useState<RunState | null>(null);

  const reload = useCallback(() => {
    setRun((count) => count + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const madeUrls: string[] = [];
    const publish = (session: InspectorSessionState, record: InspectorRecordState): void => {
      setState({ sessionId, fetcher, objectUrls, run, session, record });
    };

    const start = async (): Promise<void> => {
      const loaded = await loadSession(sessionId, fetcher, signal);
      if (signal.aborted) {
        return;
      }
      if (loaded.kind !== "loaded") {
        publish(loaded, NONE);
        return;
      }
      publish(loaded, PENDING);
      const record = await loadCallRecord(sessionId, fetcher, signal);
      if (signal.aborted) {
        return;
      }
      if (record.kind !== "ready") {
        publish(loaded, record);
        return;
      }
      const makeUrl = (blob: Blob | null): string | null => {
        if (blob === null) {
          return null;
        }
        const url = objectUrls.create(blob);
        madeUrls.push(url);
        return url;
      };
      const micUrl = makeUrl(record.mic);
      const agentUrl = makeUrl(record.agent);
      publish(loaded, { kind: "ready", manifest: record.manifest, micUrl, agentUrl });
    };
    void start();

    return () => {
      controller.abort();
      for (const url of madeUrls.splice(0)) {
        objectUrls.revoke(url);
      }
    };
  }, [sessionId, fetcher, objectUrls, run]);

  const current =
    state !== null &&
    state.sessionId === sessionId &&
    state.fetcher === fetcher &&
    state.objectUrls === objectUrls &&
    state.run === run
      ? state
      : null;

  return {
    session: current === null ? LOADING : current.session,
    record: current === null ? PENDING : current.record,
    reload,
  };
}
