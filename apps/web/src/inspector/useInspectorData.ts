import { useCallback, useEffect, useState } from "react";
import type { CallRecordManifest } from "./call-record.js";
import { SUMMARY_REFETCH_DELAY_MS, type SessionDataFetcher } from "../call/session-data.js";
import { loadCallCost, loadCallRecord, loadSession, type CallCostLoadResult, type SessionLoadResult } from "./load.js";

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

/** The state of the cost (GET /sessions/:id/cost). 'pending' until the load of the cost gives its result. */
export type InspectorCostState = { readonly kind: "pending" } | CallCostLoadResult;

export interface InspectorData {
  readonly session: InspectorSessionState;
  readonly record: InspectorRecordState;
  readonly cost: InspectorCostState;
  readonly reload: () => void;
}

const LOADING: InspectorSessionState = Object.freeze({ kind: "loading" });
const PENDING: InspectorRecordState = Object.freeze({ kind: "pending" });
const NONE: InspectorRecordState = Object.freeze({ kind: "none" });
const COST_PENDING: InspectorCostState = Object.freeze({ kind: "pending" });
const COST_NONE: InspectorCostState = Object.freeze({ kind: "none" });

/** The state of one run, with the arguments of that run. A state of an older run is not shown. */
interface RunState {
  readonly sessionId: string;
  readonly fetcher: SessionDataFetcher;
  readonly objectUrls: ObjectUrlPort;
  readonly run: number;
  readonly session: InspectorSessionState;
  readonly record: InspectorRecordState;
  readonly cost: InspectorCostState;
}

/**
 * Loads the saved session, the cost and the audio record of one call for the inspector page.
 * Each set of arguments (and each reload) starts one run with its own AbortController.
 * The cleanup of a run aborts its requests and revokes each object URL that the run made.
 * For a loaded session, the cost request starts before the record requests. The cost and the
 * record are published separately, each one when its result comes.
 *
 * The server can store the call summary after the first load. If the summary of the loaded session
 * is null, the run sends one second session request after SUMMARY_REFETCH_DELAY_MS. Only a result
 * with a summary object changes the session state. Then the run also loads the cost again one time,
 * because the cost of the summary request comes with the summary. If that load gives no cost, the
 * earlier cost stays. The run sends no third session request and no second record request, and its
 * cleanup clears the timer.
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
    let summaryTimer: ReturnType<typeof setTimeout> | undefined;
    let session: InspectorSessionState = LOADING;
    let record: InspectorRecordState = PENDING;
    let cost: InspectorCostState = COST_PENDING;
    const publish = (): void => {
      if (signal.aborted) {
        return;
      }
      setState({ sessionId, fetcher, objectUrls, run, session, record, cost });
    };

    let isCostReloaded = false;
    const loadCost = async (): Promise<void> => {
      const result = await loadCallCost(sessionId, fetcher, signal);
      // The first request can answer after the second one. Its cost is older, so it is not shown.
      if (signal.aborted || isCostReloaded) {
        return;
      }
      cost = result;
      publish();
    };

    /** The one second cost request, after a late summary. A result with no cost changes nothing. */
    const reloadCost = async (): Promise<void> => {
      const result = await loadCallCost(sessionId, fetcher, signal);
      if (signal.aborted || result.kind !== "ready") {
        return;
      }
      isCostReloaded = true;
      cost = result;
      publish();
    };

    /** The one second session request. A result with no summary object changes nothing. */
    const refetchSummary = async (): Promise<void> => {
      const result = await loadSession(sessionId, fetcher, signal);
      if (signal.aborted || result.kind !== "loaded") {
        return;
      }
      const { summary } = result.data;
      if (summary === null || summary === undefined) {
        return;
      }
      session = result;
      publish();
      void reloadCost();
    };

    const start = async (): Promise<void> => {
      const loaded = await loadSession(sessionId, fetcher, signal);
      if (signal.aborted) {
        return;
      }
      session = loaded;
      if (loaded.kind !== "loaded") {
        record = NONE;
        cost = COST_NONE;
        publish();
        return;
      }
      publish();
      // The cost request starts here, before the record request, with no await between the 2 calls.
      void loadCost();
      // Strict null, as in the controller: a body with no key summary starts no second request.
      if (loaded.data.summary === null) {
        summaryTimer = setTimeout(() => void refetchSummary(), SUMMARY_REFETCH_DELAY_MS);
      }
      const loadedRecord = await loadCallRecord(sessionId, fetcher, signal);
      if (signal.aborted) {
        return;
      }
      if (loadedRecord.kind !== "ready") {
        record = loadedRecord;
        publish();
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
      const micUrl = makeUrl(loadedRecord.mic);
      const agentUrl = makeUrl(loadedRecord.agent);
      record = { kind: "ready", manifest: loadedRecord.manifest, micUrl, agentUrl };
      publish();
    };
    void start();

    return () => {
      controller.abort();
      clearTimeout(summaryTimer);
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
    cost: current === null ? COST_PENDING : current.cost,
    reload,
  };
}
