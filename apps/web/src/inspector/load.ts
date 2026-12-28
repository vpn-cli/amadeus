import { GetSessionResponseSchema, type GetSessionResponse } from "@amadeus/protocol";
import type { SessionDataFetcher, SessionDataPath, SessionDataResponse } from "../call/session-data.js";
import { parseCallCostBody, type CallCostBody } from "../components/call-cost.js";
import { parseCallRecordManifest, type CallRecordManifest } from "./call-record.js";
import { isSessionIdWellFormed } from "./session-id.js";

/**
 * The 3 load functions of the call inspector. Each one changes the HTTP results of the data
 * routes into one state. They read only status, json() and blob() of a response, and they
 * never reject. The fetcher adds the session token; these functions do not see it.
 */

/** The state of the saved session after the load. */
export type SessionLoadResult =
  | { readonly kind: "loaded"; readonly data: GetSessionResponse }
  | { readonly kind: "not_found" }
  | { readonly kind: "malformed_id" }
  | { readonly kind: "error"; readonly status: number | null; readonly message: string };

/** The state of the audio record after the load. A 404 of the record route is 'none', not an error. */
export type CallRecordLoadResult =
  | { readonly kind: "none" }
  | {
      readonly kind: "ready";
      readonly manifest: CallRecordManifest;
      readonly mic: Blob | null;
      readonly agent: Blob | null;
    }
  | { readonly kind: "failed"; readonly message: string };

/** The state of the cost after the load. A 404 of the cost route is 'none', not an error. */
export type CallCostLoadResult =
  | { readonly kind: "ready"; readonly cost: CallCostBody }
  | { readonly kind: "none" }
  | { readonly kind: "failed"; readonly message: string };

const SESSION_UNREADABLE = "The page cannot read the saved session.";
const SESSION_UNAUTHORIZED =
  "The server needs the session token of this call. Open the inspector from the call screen.";
const SESSION_NO_ANSWER = "The server did not answer.";
const RECORD_UNREADABLE = "The page cannot read the audio record.";
const RECORD_NO_ANSWER = "The audio record did not load.";
const COST_UNREADABLE = "The page cannot read the cost.";
const COST_NO_ANSWER = "The cost did not load.";

/** Sends one request. Gives null if the fetcher rejects. */
async function request(
  fetcher: SessionDataFetcher,
  path: SessionDataPath,
  signal: AbortSignal,
): Promise<SessionDataResponse | null> {
  try {
    return await fetcher(path, signal);
  } catch {
    return null;
  }
}

/** Reads the JSON body. Gives undefined if json() rejects. */
async function readJson(response: SessionDataResponse): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    return undefined;
  }
}

/** Loads GET /sessions/:id and gives its state. */
export async function loadSession(
  sessionId: string,
  fetcher: SessionDataFetcher,
  signal: AbortSignal,
): Promise<SessionLoadResult> {
  if (!isSessionIdWellFormed(sessionId)) {
    return { kind: "malformed_id" };
  }
  const response = await request(fetcher, "", signal);
  if (response === null) {
    return { kind: "error", status: null, message: SESSION_NO_ANSWER };
  }
  const { status } = response;
  if (status === 200) {
    const parsed = GetSessionResponseSchema.safeParse(await readJson(response));
    return parsed.success
      ? { kind: "loaded", data: parsed.data }
      : { kind: "error", status: 200, message: SESSION_UNREADABLE };
  }
  if (status === 404) {
    return { kind: "not_found" };
  }
  if (status === 400) {
    return { kind: "malformed_id" };
  }
  if (status === 401) {
    return { kind: "error", status: 401, message: SESSION_UNAUTHORIZED };
  }
  return { kind: "error", status, message: `The server gave an error (HTTP ${status}).` };
}

type WavResult = { readonly ok: true; readonly blob: Blob | null } | { readonly ok: false; readonly message: string };

/** Loads one WAV file. 200 gives the blob, 404 gives null, each other result is a failure. */
async function loadWav(
  fetcher: SessionDataFetcher,
  path: "/record/mic.wav" | "/record/agent.wav",
  signal: AbortSignal,
): Promise<WavResult> {
  const response = await request(fetcher, path, signal);
  if (response === null) {
    return { ok: false, message: RECORD_NO_ANSWER };
  }
  if (response.status === 404) {
    return { ok: true, blob: null };
  }
  if (response.status !== 200) {
    return { ok: false, message: `The audio record did not load (HTTP ${response.status}).` };
  }
  try {
    return { ok: true, blob: await response.blob() };
  } catch {
    return { ok: false, message: RECORD_NO_ANSWER };
  }
}

/** Loads the JSON file of the audio record and the 2 WAV files, and gives the state of the record. */
export async function loadCallRecord(
  sessionId: string,
  fetcher: SessionDataFetcher,
  signal: AbortSignal,
): Promise<CallRecordLoadResult> {
  const response = await request(fetcher, "/record", signal);
  if (response === null) {
    return { kind: "failed", message: RECORD_NO_ANSWER };
  }
  if (response.status === 404) {
    return { kind: "none" };
  }
  if (response.status !== 200) {
    return { kind: "failed", message: `The audio record did not load (HTTP ${response.status}).` };
  }
  const manifest = parseCallRecordManifest(await readJson(response));
  if (manifest === null || manifest.session_id.toLowerCase() !== sessionId.toLowerCase()) {
    return { kind: "failed", message: RECORD_UNREADABLE };
  }
  const mic = await loadWav(fetcher, "/record/mic.wav", signal);
  const agent = await loadWav(fetcher, "/record/agent.wav", signal);
  if (!mic.ok) {
    return { kind: "failed", message: mic.message };
  }
  if (!agent.ok) {
    return { kind: "failed", message: agent.message };
  }
  if (mic.blob === null && agent.blob === null) {
    return { kind: "none" };
  }
  return { kind: "ready", manifest, mic: mic.blob, agent: agent.blob };
}

/** Loads GET /sessions/:id/cost and gives the state of the cost. */
export async function loadCallCost(
  sessionId: string,
  fetcher: SessionDataFetcher,
  signal: AbortSignal,
): Promise<CallCostLoadResult> {
  if (!isSessionIdWellFormed(sessionId)) {
    return { kind: "none" };
  }
  const response = await request(fetcher, "/cost", signal);
  if (response === null) {
    return { kind: "failed", message: COST_NO_ANSWER };
  }
  if (response.status === 404) {
    return { kind: "none" };
  }
  if (response.status !== 200) {
    return { kind: "failed", message: `The cost did not load (HTTP ${response.status}).` };
  }
  const cost = parseCallCostBody(await readJson(response));
  if (cost === null || cost.session_id.toLowerCase() !== sessionId.toLowerCase()) {
    return { kind: "failed", message: COST_UNREADABLE };
  }
  return { kind: "ready", cost };
}
