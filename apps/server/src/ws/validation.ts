import {
  ClientJsonEventSchema,
  type ClientJsonEvent,
  type PipelineStage,
  type ServerJsonEvent,
} from "@amadeus/protocol";
import { WebSocket, type RawData } from "ws";
import type { SessionStore } from "../session-store.js";
import { rawDataToUtf8 } from "./raw-data.js";

/**
 * Sends a typed JSON event over an open WebSocket.
 */
export function sendWsJson(socket: WebSocket, event: ServerJsonEvent): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(event));
  }
}

/**
 * Sends a typed JSON event and closes the WebSocket once the send flushes.
 */
export function sendWsJsonAndClose(
  socket: WebSocket,
  event: ServerJsonEvent,
  closeCode: number,
  closeReason: string,
): void {
  if (socket.readyState !== WebSocket.OPEN) {
    return;
  }
  socket.send(JSON.stringify(event), () => {
    if (
      socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING
    ) {
      socket.close(closeCode, closeReason);
    }
  });
}

/**
 * Closes a WebSocket immediately if open or connecting.
 */
export function closeWs(
  socket: WebSocket,
  closeCode: number,
  closeReason: string,
): void {
  if (
    socket.readyState === WebSocket.OPEN ||
    socket.readyState === WebSocket.CONNECTING
  ) {
    socket.close(closeCode, closeReason);
  }
}

/**
 * Constructs a fatal or recoverable ServerJsonEvent error payload.
 */
export function makeWsErrorEvent(
  code: string,
  stage: PipelineStage,
  message: string,
  recoverable = false,
): ServerJsonEvent {
  return {
    type: "error",
    code,
    stage,
    message,
    recoverable,
  };
}

/**
 * Validates and claims a /ws/voice session ID, rejecting missing, unknown,
 * expired, or active sessions with close code 1008.
 */
export function claimVoiceWsSession(
  socket: WebSocket,
  sessionId: string | undefined,
  sessions: SessionStore,
): sessionId is string {
  if (!sessionId) {
    sendWsJsonAndClose(
      socket,
      makeWsErrorEvent(
        "unknown_session",
        "ws",
        "Missing session_id query parameter",
      ),
      1008,
      "unknown_session",
    );
    return false;
  }

  const claimResult = sessions.claim(sessionId);
  if (claimResult === "unknown") {
    sendWsJsonAndClose(
      socket,
      makeWsErrorEvent("unknown_session", "ws", "Unknown or expired session_id"),
      1008,
      "unknown_session",
    );
    return false;
  }

  if (claimResult === "in_use") {
    sendWsJsonAndClose(
      socket,
      makeWsErrorEvent(
        "session_in_use",
        "ws",
        "Session already has an active WebSocket",
      ),
      1008,
      "session_in_use",
    );
    return false;
  }

  return true;
}

export type ParseClientJsonResult =
  | { readonly ok: true; readonly event: ClientJsonEvent }
  | { readonly ok: false; readonly message: string };

/**
 * Parses and schema-validates an inbound client text WebSocket frame.
 */
export function parseClientWsJson(data: RawData): ParseClientJsonResult {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawDataToUtf8(data));
  } catch {
    return { ok: false, message: "Malformed JSON message" };
  }

  const parsedEvent = ClientJsonEventSchema.safeParse(parsedJson);
  if (!parsedEvent.success) {
    return {
      ok: false,
      message: "Message failed ClientJsonEventSchema validation",
    };
  }

  return { ok: true, event: parsedEvent.data };
}
