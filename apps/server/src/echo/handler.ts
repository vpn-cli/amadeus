import {
  AGENT_AUDIO_KIND,
  ClientJsonEventSchema,
  MIC_FRAME_BYTES,
  PROTOCOL_VERSION,
  encodeAgentAudioFrame,
  type PipelineStage,
  type ServerJsonEvent,
} from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { WebSocket, type RawData } from "ws";
import type { SessionStore } from "../session-store.js";
import { rawDataToUint8Array, rawDataToUtf8 } from "./raw-data.js";
import { EchoUpsampler16kTo24k } from "./upsampler.js";

function sendJson(socket: WebSocket, event: ServerJsonEvent): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(event));
  }
}

function sendJsonAndClose(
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

function makeErrorEvent(
  code: string,
  stage: PipelineStage,
  message: string,
): ServerJsonEvent {
  return {
    type: "error",
    code,
    stage,
    message,
    recoverable: false,
  };
}

/**
 * Handles a /ws/voice connection in echo mode with full protocol validation.
 */
export function handleEchoVoiceConnection(
  socket: WebSocket,
  sessionId: string | undefined,
  sessions: SessionStore,
  log: FastifyBaseLogger,
): void {
  if (!sessionId) {
    sendJsonAndClose(
      socket,
      makeErrorEvent("unknown_session", "ws", "Missing session_id query parameter"),
      1008,
      "unknown_session",
    );
    return;
  }

  const claimResult = sessions.claim(sessionId);
  if (claimResult === "unknown") {
    sendJsonAndClose(
      socket,
      makeErrorEvent("unknown_session", "ws", "Unknown or expired session_id"),
      1008,
      "unknown_session",
    );
    return;
  }

  if (claimResult === "in_use") {
    sendJsonAndClose(
      socket,
      makeErrorEvent("session_in_use", "ws", "Session already has an active WebSocket"),
      1008,
      "session_in_use",
    );
    return;
  }

  let ready = false;
  let closing = false;
  let audioStarted = false;
  let nextSeq = 0;
  const upsampler = new EchoUpsampler16kTo24k();

  const failFatal = (
    code: string,
    stage: PipelineStage,
    message: string,
    closeCode: number,
  ): void => {
    if (closing) {
      return;
    }
    closing = true;
    sendJsonAndClose(socket, makeErrorEvent(code, stage, message), closeCode, code);
  };

  socket.on("close", () => {
    sessions.release(sessionId);
  });

  socket.on("error", (err) => {
    log.warn({ err, sessionId }, "WebSocket error on /ws/voice");
  });

  socket.on("message", (data: RawData, isBinary: boolean) => {
    if (closing) {
      return;
    }

    if (isBinary) {
      if (!ready) {
        failFatal(
          "bad_sequence",
          "protocol",
          "Binary audio frame received before session_ready",
          1002,
        );
        return;
      }

      const bytes = rawDataToUint8Array(data);
      if (bytes.byteLength !== MIC_FRAME_BYTES) {
        failFatal(
          "bad_frame_size",
          "protocol",
          `Expected ${MIC_FRAME_BYTES}-byte frame, got ${bytes.byteLength}`,
          1002,
        );
        return;
      }

      if (!audioStarted) {
        audioStarted = true;
        sendJson(socket, {
          type: "audio_start",
          turn_id: 1,
          kind: "clip",
          seq: 0,
        });
      }

      const pcm24k = upsampler.upsample(bytes);
      const encoded = encodeAgentAudioFrame(
        {
          kind: AGENT_AUDIO_KIND,
          version: PROTOCOL_VERSION,
          turn_id: 1,
          seq: nextSeq,
        },
        pcm24k,
      );
      nextSeq += 1;

      if (socket.readyState === WebSocket.OPEN) {
        socket.send(encoded, { binary: true });
      }
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawDataToUtf8(data));
    } catch {
      failFatal("bad_message", "protocol", "Malformed JSON message", 1002);
      return;
    }

    const parsedEvent = ClientJsonEventSchema.safeParse(parsedJson);
    if (!parsedEvent.success) {
      failFatal(
        "bad_message",
        "protocol",
        "Message failed ClientJsonEventSchema validation",
        1002,
      );
      return;
    }

    const event = parsedEvent.data;
    switch (event.type) {
      case "session_start": {
        if (ready) {
          return;
        }
        if (event.protocol_version !== PROTOCOL_VERSION) {
          failFatal(
            "protocol_mismatch",
            "protocol",
            `Unsupported protocol_version: ${event.protocol_version}`,
            1002,
          );
          return;
        }
        ready = true;
        sendJson(socket, {
          type: "session_ready",
          session_id: sessionId,
          protocol_version: PROTOCOL_VERSION,
          timezone: event.timezone,
        });
        sendJson(socket, {
          type: "state",
          state: "LISTENING",
        });
        return;
      }
      case "end_call": {
        closing = true;
        sendJsonAndClose(
          socket,
          { type: "call_ended", reason: "user_end_call" },
          1000,
          "user_end_call",
        );
        return;
      }
      case "interrupt":
      case "playback_done": {
        return;
      }
    }
  });
}
