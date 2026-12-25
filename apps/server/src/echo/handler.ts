import {
  AGENT_AUDIO_KIND,
  MIC_FRAME_BYTES,
  PROTOCOL_VERSION,
  encodeAgentAudioFrame,
  type PipelineStage,
} from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { WebSocket, type RawData } from "ws";
import type { SessionStore } from "../session-store.js";
import { rawDataToUint8Array } from "../ws/raw-data.js";
import {
  claimVoiceWsSession,
  makeWsErrorEvent,
  parseClientWsJson,
  sendWsJson,
  sendWsJsonAndClose,
} from "../ws/validation.js";
import { EchoUpsampler16kTo24k } from "./upsampler.js";

/**
 * Handles a /ws/voice connection in echo mode with full protocol validation.
 */
export function handleEchoVoiceConnection(
  socket: WebSocket,
  sessionId: string | undefined,
  sessions: SessionStore,
  log: FastifyBaseLogger,
): void {
  if (!claimVoiceWsSession(socket, sessionId, sessions)) {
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
    sendWsJsonAndClose(
      socket,
      makeWsErrorEvent(code, stage, message),
      closeCode,
      code,
    );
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
        sendWsJson(socket, {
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

    const parsed = parseClientWsJson(data);
    if (!parsed.ok) {
      failFatal("bad_message", "protocol", parsed.message, 1002);
      return;
    }

    const event = parsed.event;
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
        sendWsJson(socket, {
          type: "session_ready",
          session_id: sessionId,
          protocol_version: PROTOCOL_VERSION,
          timezone: event.timezone,
        });
        sendWsJson(socket, {
          type: "state",
          state: "LISTENING",
        });
        return;
      }
      case "end_call": {
        closing = true;
        sendWsJsonAndClose(
          socket,
          { type: "call_ended", reason: "user_end_call" },
          1000,
          "user_end_call",
        );
        return;
      }
      case "interrupt":
      case "resume":
      case "playback_done": {
        return;
      }
    }
  });
}
