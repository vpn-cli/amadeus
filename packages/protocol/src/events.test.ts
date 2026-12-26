import { describe, expect, it } from "vitest";
import {
  ClientJsonEventSchema,
  CreateSessionBodySchema,
  CreateSessionResponseSchema,
  EndReasonSchema,
  GetSessionResponseSchema,
  ProtocolVersionSchema,
  ResumeEventSchema,
  ServerJsonEventSchema,
  SessionModeSchema,
  SessionReadyEventSchema,
  SessionStartEventSchema,
  SessionStateSchema,
  SessionTokenSchema,
  TranscriptItemSchema,
  TurnMetricsEventSchema,
  TurnOutcomeSchema,
  VoiceWsQuerySchema,
  type ClientJsonEvent,
  type CreateSessionResponse,
  type GetSessionResponse,
  type ResumeEvent,
  type ServerJsonEvent,
  type TranscriptItem,
  type TurnMetricsEvent,
  type VoiceWsQuery,
} from "./index.js";

function jsonRoundTrip(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

describe("protocol JSON event schemas", () => {
  const validClientEvents: readonly ClientJsonEvent[] = [
    {
      type: "session_start",
      timezone: "Asia/Kolkata",
      protocol_version: 1,
    },
    {
      type: "interrupt",
      turn_id: 1,
      played_ms: 420.5,
      detect_to_stop_ms: 45.2,
    },
    {
      type: "playback_done",
      turn_id: 2,
      played_ms: 1250,
    },
    {
      type: "client_turn_metrics",
      turn_id: 2,
      total_client_ms: 1280.4,
      client_latency_source: "outputLatency",
    },
    {
      type: "end_call",
    },
  ];

  const validServerEvents: readonly ServerJsonEvent[] = [
    {
      type: "session_ready",
      session_id: "sess-123",
      protocol_version: 1,
      timezone: "UTC",
    },
    {
      type: "state",
      state: "LISTENING",
    },
    {
      type: "transcript_partial",
      text: "hello wor",
      turn_id: 1,
    },
    {
      type: "transcript_final",
      text: "hello world",
      turn_id: 1,
    },
    {
      type: "agent_text",
      text: "Hi there!",
      turn_id: 1,
      sentence_idx: 0,
    },
    {
      type: "tool_status",
      turn_id: 1,
      name: "get_order_status",
      phase: "started",
    },
    {
      type: "audio_start",
      turn_id: 1,
      kind: "ack",
      seq: 0,
    },
    {
      type: "agent_audio_end",
      turn_id: 1,
      total_bytes: 9600,
    },
    {
      type: "turn_metrics",
      turn_id: 1,
      t0_seq: 42,
      vad_end_ms: 576,
      stt_final_ms: 80,
      llm_first_token_ms: 447,
      first_sentence_ms: 24,
      tool_ms: null,
      first_sentence_start_ms: null,
      tool_start_ms: null,
      ack_audio_ms: null,
      tts_first_audio_ms: 107,
      total_ms: 1234,
      total_client_ms: 1280,
      client_latency_source: "outputLatency",
      detect_to_stop_ms: null,
      llm_provider: "openai/gpt-oss-120b",
      outcome: "ok",
      interrupted: false,
    },
    {
      type: "error",
      code: "stt_timeout",
      stage: "stt",
      message: "STT finalize timed out",
      recoverable: true,
    },
    {
      type: "call_ended",
      reason: "user_end_call",
    },
  ];

  it.each(validClientEvents)(
    "round-trips client->$type through JSON",
    (event) => {
      const parsed = ClientJsonEventSchema.safeParse(jsonRoundTrip(event));
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data).toEqual(event);
      }
    },
  );

  it.each(validServerEvents)(
    "round-trips server->$type through JSON",
    (event) => {
      const parsed = ServerJsonEventSchema.safeParse(jsonRoundTrip(event));
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data).toEqual(event);
      }
    },
  );

  it.each(SessionStateSchema.options)(
    "accepts state enum variant %s",
    (state) => {
      expect(
        ServerJsonEventSchema.safeParse({ type: "state", state }).success,
      ).toBe(true);
    },
  );

  it.each(["ack", "reply", "clip"] as const)(
    "accepts audio_start.kind variant %s",
    (kind) => {
      expect(
        ServerJsonEventSchema.safeParse({
          type: "audio_start",
          turn_id: 3,
          kind,
          seq: 0,
        }).success,
      ).toBe(true);
    },
  );

  it.each(["started", "succeeded", "failed"] as const)(
    "accepts tool_status.phase variant %s",
    (phase) => {
      expect(
        ServerJsonEventSchema.safeParse({
          type: "tool_status",
          turn_id: 3,
          name: "get_current_time",
          phase,
        }).success,
      ).toBe(true);
    },
  );

  it.each(EndReasonSchema.options)(
    "accepts call_ended.reason variant %s",
    (reason) => {
      expect(
        ServerJsonEventSchema.safeParse({ type: "call_ended", reason }).success,
      ).toBe(true);
    },
  );

  it("accepts nullable stage fields on failed turn_metrics", () => {
    const failedTurnMetrics: ServerJsonEvent = {
      type: "turn_metrics",
      turn_id: 4,
      t0_seq: null,
      vad_end_ms: null,
      stt_final_ms: null,
      llm_first_token_ms: null,
      first_sentence_ms: null,
      tool_ms: null,
      first_sentence_start_ms: null,
      tool_start_ms: null,
      ack_audio_ms: null,
      tts_first_audio_ms: null,
      total_ms: null,
      total_client_ms: null,
      client_latency_source: null,
      detect_to_stop_ms: null,
      llm_provider: null,
      outcome: "failed",
      interrupted: false,
    };
    expect(ServerJsonEventSchema.safeParse(failedTurnMetrics).success).toBe(
      true,
    );
  });

  it("rejects invalid payloads (wrong type, missing field, bad timezone, protocol_version 2)", () => {
    // Wrong field types
    expect(
      ClientJsonEventSchema.safeParse({
        type: "interrupt",
        turn_id: "1",
        played_ms: 100,
        detect_to_stop_ms: 20,
      }).success,
    ).toBe(false);
    expect(
      ServerJsonEventSchema.safeParse({
        type: "error",
        code: "bad_sequence",
        stage: "protocol",
        message: "unexpected audio",
        recoverable: "false",
      }).success,
    ).toBe(false);

    // Missing required fields
    expect(
      ClientJsonEventSchema.safeParse({
        type: "session_start",
        protocol_version: 1,
      }).success,
    ).toBe(false);
    expect(
      ServerJsonEventSchema.safeParse({
        type: "agent_audio_end",
        turn_id: 1,
      }).success,
    ).toBe(false);
    expect(
      ServerJsonEventSchema.safeParse({
        type: "audio_start",
        turn_id: 1,
        kind: "reply",
      }).success,
    ).toBe(false);

    // Bad timezones
    expect(
      SessionStartEventSchema.safeParse({
        type: "session_start",
        timezone: "Mars/Olympus",
        protocol_version: 1,
      }).success,
    ).toBe(false);
    expect(
      SessionStartEventSchema.safeParse({
        type: "session_start",
        timezone: "",
        protocol_version: 1,
      }).success,
    ).toBe(false);

    // protocol_version 2: SessionReadyEventSchema / ProtocolVersionSchema reject it,
    // while SessionStartEventSchema accepts positive ints so server can emit protocol_mismatch.
    expect(ProtocolVersionSchema.safeParse(2).success).toBe(false);
    expect(
      SessionReadyEventSchema.safeParse({
        type: "session_ready",
        session_id: "sess-1",
        protocol_version: 2,
        timezone: "UTC",
      }).success,
    ).toBe(false);
    expect(
      ServerJsonEventSchema.safeParse({
        type: "session_ready",
        session_id: "sess-1",
        protocol_version: 2,
        timezone: "UTC",
      }).success,
    ).toBe(false);
    expect(
      SessionStartEventSchema.safeParse({
        type: "session_start",
        timezone: "UTC",
        protocol_version: 2,
      }).success,
    ).toBe(true);
    expect(
      SessionStartEventSchema.safeParse({
        type: "session_start",
        timezone: "UTC",
        protocol_version: 0,
      }).success,
    ).toBe(false);

    // Invalid numeric bounds / unknown enums
    expect(
      ClientJsonEventSchema.safeParse({
        type: "playback_done",
        turn_id: 0,
        played_ms: 10,
      }).success,
    ).toBe(false);
    expect(
      ServerJsonEventSchema.safeParse({
        type: "agent_audio_end",
        turn_id: 1,
        total_bytes: -1,
      }).success,
    ).toBe(false);
    expect(
      ServerJsonEventSchema.safeParse({
        type: "state",
        state: "PAUSED",
      }).success,
    ).toBe(false);
  });

  it.each(validServerEvents)(
    "rejects server-only event $type in ClientJsonEventSchema",
    (serverEvent) => {
      expect(ClientJsonEventSchema.safeParse(serverEvent).success).toBe(false);
    },
  );

  it.each(validClientEvents)(
    "rejects client-only event $type in ServerJsonEventSchema",
    (clientEvent) => {
      expect(ServerJsonEventSchema.safeParse(clientEvent).success).toBe(false);
    },
  );

  it.each(TurnOutcomeSchema.options)(
    "accepts turn_metrics.outcome variant %s (including aborted)",
    (outcome) => {
      expect(
        ServerJsonEventSchema.safeParse({
          type: "turn_metrics",
          turn_id: 1,
          t0_seq: null,
          vad_end_ms: null,
          stt_final_ms: null,
          llm_first_token_ms: null,
          first_sentence_ms: null,
          tool_ms: null,
          ack_audio_ms: null,
          tts_first_audio_ms: null,
          total_ms: null,
          total_client_ms: null,
          client_latency_source: null,
          detect_to_stop_ms: 18.4,
          llm_provider: null,
          outcome,
          interrupted: false,
        }).success,
      ).toBe(true);
    },
  );

  it.each([
    {
      name: "valid transcript item with heard_estimated: false",
      item: {
        turn_id: 1,
        role: "agent",
        kind: "reply",
        text: "Your order 1042 has shipped.",
        spoken_text: "Your order 1 0 4 2 has shipped.",
        played_ms: 1200,
        interrupted: false,
        heard_estimated: false,
        tool_calls: [
          {
            name: "get_order_status",
            args: { order_id: "1042" },
            result: { status: "shipped" },
            ok: true,
            duration_ms: 2.5,
          },
        ],
        created_at: 1700000000000,
      } satisfies TranscriptItem,
      expected: true,
    },
    {
      name: "valid interrupted transcript item with heard_estimated: true",
      item: {
        turn_id: 2,
        role: "agent",
        kind: "reply",
        text: "Your...",
        spoken_text: "Your...",
        played_ms: 500,
        interrupted: true,
        heard_estimated: true,
        tool_calls: [],
        created_at: 1700000001000,
      } satisfies TranscriptItem,
      expected: true,
    },
    {
      name: "missing heard_estimated is rejected",
      item: {
        turn_id: 3,
        role: "user",
        kind: "reply",
        text: "Hello",
        spoken_text: null,
        played_ms: null,
        interrupted: false,
        tool_calls: [],
        created_at: 1700000002000,
      },
      expected: false,
    },
    {
      name: "non-boolean heard_estimated is rejected",
      item: {
        turn_id: 4,
        role: "agent",
        kind: "clip",
        text: "Goodbye.",
        spoken_text: null,
        played_ms: null,
        interrupted: false,
        heard_estimated: 0,
        tool_calls: [],
        created_at: 1700000003000,
      },
      expected: false,
    },
  ])("TranscriptItemSchema: $name", ({ item, expected }) => {
    expect(TranscriptItemSchema.safeParse(item).success).toBe(expected);
  });

  it("round-trips GetSessionResponseSchema with aborted metric and transcript", () => {
    const response: GetSessionResponse = {
      session: {
        id: "sess-123",
        started_at: 1700000000000,
        ended_at: 1700000010000,
        end_reason: "user_end_call",
        timezone: "Asia/Kolkata",
        config: { sttFinalMs: 1000 },
      },
      transcript: [
        {
          turn_id: 1,
          role: "user",
          kind: "reply",
          text: "Where is my order?",
          spoken_text: null,
          played_ms: null,
          interrupted: false,
          heard_estimated: false,
          tool_calls: [],
          created_at: 1700000001000,
        },
      ],
      metrics: [
        {
          turn_id: 1,
          t0_seq: 10,
          vad_end_ms: 576,
          stt_final_ms: 80,
          llm_first_token_ms: null,
          first_sentence_ms: null,
          tool_ms: null,
          first_sentence_start_ms: null,
          tool_start_ms: null,
          ack_audio_ms: null,
          tts_first_audio_ms: null,
          total_ms: null,
          total_client_ms: null,
          client_latency_source: null,
          detect_to_stop_ms: null,
          llm_provider: null,
          outcome: "aborted",
        },
      ],
      errors: [
        {
          turn_id: null,
          stage: "protocol",
          code: "mic_stall",
          message: "gap",
          recoverable: true,
          at: 1700000005000,
        },
      ],
    };
    const parsed = GetSessionResponseSchema.safeParse(jsonRoundTrip(response));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual(response);
    }
  });

  it("rejects invalid GetSessionResponse payloads", () => {
    const base: GetSessionResponse = {
      session: {
        id: "11111111-1111-4111-8111-111111111111",
        started_at: 1000,
        ended_at: null,
        end_reason: null,
        timezone: "UTC",
        config: {},
      },
      transcript: [],
      metrics: [],
      errors: [],
    };

    expect(
      GetSessionResponseSchema.safeParse({
        ...base,
        session: { ...base.session, id: "" },
      }).success,
    ).toBe(false);

    expect(
      GetSessionResponseSchema.safeParse({
        ...base,
        session: { ...base.session, started_at: -1 },
      }).success,
    ).toBe(false);

    expect(
      GetSessionResponseSchema.safeParse({
        ...base,
        metrics: [
          {
            turn_id: 1,
            t0_seq: null,
            vad_end_ms: null,
            stt_final_ms: null,
            llm_first_token_ms: null,
            first_sentence_ms: null,
            tool_ms: null,
            ack_audio_ms: null,
            tts_first_audio_ms: null,
            total_ms: null,
            total_client_ms: null,
            client_latency_source: null,
            detect_to_stop_ms: null,
            llm_provider: null,
            outcome: "invalid_outcome",
          },
        ],
      }).success,
    ).toBe(false);

    expect(
      GetSessionResponseSchema.safeParse({
        ...base,
        errors: [
          {
            turn_id: 0,
            stage: "llm",
            code: "err",
            message: "bad",
            recoverable: true,
            at: 100,
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("validates SessionModeSchema and CreateSessionBodySchema", () => {
    expect(SessionModeSchema.parse("echo")).toBe("echo");
    expect(SessionModeSchema.parse("agent")).toBe("agent");
    expect(SessionModeSchema.safeParse("invalid").success).toBe(false);

    expect(CreateSessionBodySchema.parse({})).toEqual({});
    expect(CreateSessionBodySchema.parse({ mode: "echo" })).toEqual({
      mode: "echo",
    });
    expect(CreateSessionBodySchema.parse({ mode: "agent" })).toEqual({
      mode: "agent",
    });
    expect(
      CreateSessionBodySchema.safeParse({ mode: "unknown" }).success,
    ).toBe(false);
    expect(
      CreateSessionBodySchema.safeParse({ mode: "agent", extra: 1 }).success,
    ).toBe(false);
  });
});

describe("GetSessionResponseSchema: the field summary", () => {
  type SessionSummary = NonNullable<GetSessionResponse["summary"]>;

  const base: GetSessionResponse = {
    session: {
      id: "22222222-2222-4222-8222-222222222222",
      started_at: 1700000000000,
      ended_at: 1700000010000,
      end_reason: "user_end_call",
      timezone: "UTC",
      config: {},
    },
    transcript: [],
    metrics: [],
    errors: [],
  };

  const okSummary: SessionSummary = {
    status: "ok",
    intent: "Check two orders",
    orders: [
      { order_id: "1042", status: "shipped" },
      { order_id: "2077", status: null },
    ],
    result: "The agent gave the status of order 1042.",
    follow_up: "Send the tracking link of order 2077.",
    model: "openai/gpt-oss-20b",
    prompt_version: "summary-v1",
    reason: null,
    created_at: 1700000011000,
  };

  function notOk(
    status: "failed" | "skipped",
    reason: NonNullable<SessionSummary["reason"]>,
  ): SessionSummary {
    return {
      status,
      intent: null,
      orders: null,
      result: null,
      follow_up: null,
      model: "openai/gpt-oss-20b",
      prompt_version: "summary-v1",
      reason,
      created_at: 1700000011000,
    };
  }

  it.each([
    { name: "null", summary: null },
    { name: "an ok summary with 2 orders", summary: okSummary },
    { name: "failed / invalid_reply", summary: notOk("failed", "invalid_reply") },
    { name: "failed / llm_error", summary: notOk("failed", "llm_error") },
    { name: "failed / timeout", summary: notOk("failed", "timeout") },
    { name: "failed / shutdown", summary: notOk("failed", "shutdown") },
    { name: "skipped / no_user_turn", summary: notOk("skipped", "no_user_turn") },
  ])("round-trips the summary value: $name", ({ summary }) => {
    const response: GetSessionResponse = { ...base, summary };
    const parsed = GetSessionResponseSchema.safeParse(jsonRoundTrip(response));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual(response);
      expect("summary" in parsed.data).toBe(true);
      expect(parsed.data.summary).toEqual(summary);
    }
  });

  it("rejects a summary with a wrong status", () => {
    const parsed = GetSessionResponseSchema.safeParse({
      ...base,
      summary: { ...okSummary, status: "done" },
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a summary with a wrong reason", () => {
    const parsed = GetSessionResponseSchema.safeParse({
      ...base,
      summary: { ...notOk("failed", "llm_error"), reason: "rate_limited" },
    });
    expect(parsed.success).toBe(false);
  });

  it("accepts an object with no key summary, because the field is optional", () => {
    const parsed = GetSessionResponseSchema.safeParse(jsonRoundTrip(base));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual(base);
      expect("summary" in parsed.data).toBe(false);
    }
  });
});

describe("session token schemas", () => {
  const token = "a".repeat(64);

  it("SessionTokenSchema accepts 1 and 512 characters and rejects 0 and 513 characters", () => {
    expect(SessionTokenSchema.parse("a")).toBe("a");
    expect(SessionTokenSchema.parse("a".repeat(512))).toBe("a".repeat(512));
    expect(SessionTokenSchema.safeParse("").success).toBe(false);
    expect(SessionTokenSchema.safeParse("a".repeat(513)).success).toBe(false);
  });

  it("round-trips CreateSessionResponseSchema with a token and with no token", () => {
    const withToken: CreateSessionResponse = {
      session_id: "s-1",
      token,
      token_expires_at: 1700000060000,
    };
    const withNoToken: CreateSessionResponse = { session_id: "s-1" };
    expect(CreateSessionResponseSchema.parse(jsonRoundTrip(withToken))).toEqual(
      withToken,
    );
    expect(
      CreateSessionResponseSchema.parse(jsonRoundTrip(withNoToken)),
    ).toEqual(withNoToken);
  });

  it("rejects CreateSessionResponseSchema with an empty token, a token of 513 characters and a negative token_expires_at", () => {
    expect(
      CreateSessionResponseSchema.safeParse({
        session_id: "s-1",
        token: "",
        token_expires_at: 1700000060000,
      }).success,
    ).toBe(false);
    expect(
      CreateSessionResponseSchema.safeParse({
        session_id: "s-1",
        token: "a".repeat(513),
        token_expires_at: 1700000060000,
      }).success,
    ).toBe(false);
    expect(
      CreateSessionResponseSchema.safeParse({
        session_id: "s-1",
        token,
        token_expires_at: -1,
      }).success,
    ).toBe(false);
  });

  it("round-trips VoiceWsQuerySchema with a token and with no token", () => {
    const withToken: VoiceWsQuery = { session_id: "s-1", token };
    const withNoToken: VoiceWsQuery = { session_id: "s-1" };
    expect(VoiceWsQuerySchema.parse(jsonRoundTrip(withToken))).toEqual(
      withToken,
    );
    expect(VoiceWsQuerySchema.parse(jsonRoundTrip(withNoToken))).toEqual(
      withNoToken,
    );
  });

  it("rejects VoiceWsQuerySchema with an empty token and a token of 513 characters", () => {
    expect(
      VoiceWsQuerySchema.safeParse({ session_id: "s-1", token: "" }).success,
    ).toBe(false);
    expect(
      VoiceWsQuerySchema.safeParse({ session_id: "s-1", token: "a".repeat(513) })
        .success,
    ).toBe(false);
  });
});

describe("resume event (contract proposal 3)", () => {
  const validResume: ResumeEvent = {
    type: "resume",
    turn_id: 3,
    played_ms: 420.5,
    paused_ms: 180,
  };

  function expectBothSchemasReject(value: unknown): void {
    expect(ResumeEventSchema.safeParse(value).success).toBe(false);
    expect(ClientJsonEventSchema.safeParse(value).success).toBe(false);
  }

  it("round-trips ResumeEventSchema through JSON", () => {
    const event: ResumeEvent = { ...validResume };
    expect(ResumeEventSchema.parse(JSON.parse(JSON.stringify(event)))).toEqual(
      event,
    );
  });

  it("ClientJsonEventSchema accepts resume", () => {
    const result = ClientJsonEventSchema.safeParse(validResume);
    expect(result.success).toBe(true);
    expect(result.data).toEqual(validResume);
  });

  it("accepts resume with played_ms 0 and paused_ms 0", () => {
    const zero: ResumeEvent = { ...validResume, played_ms: 0, paused_ms: 0 };
    expect(ResumeEventSchema.safeParse(zero).success).toBe(true);
    expect(ClientJsonEventSchema.safeParse(zero).success).toBe(true);
  });

  it("rejects resume with a negative paused_ms", () => {
    expectBothSchemasReject({ ...validResume, paused_ms: -1 });
  });

  it("rejects resume with turn_id 0", () => {
    expectBothSchemasReject({ ...validResume, turn_id: 0 });
  });

  it("rejects resume with an absent field", () => {
    const fields = ["turn_id", "played_ms", "paused_ms"] as const;
    for (const field of fields) {
      const withoutField = Object.fromEntries(
        Object.entries(validResume).filter(([key]) => key !== field),
      );
      expect(Object.keys(withoutField)).toHaveLength(3);
      expect(field in withoutField).toBe(false);
      expectBothSchemasReject(withoutField);
    }
  });

  it("rejects resume with a negative played_ms and with a turn_id that is not an integer", () => {
    expectBothSchemasReject({ ...validResume, played_ms: -1 });
    expectBothSchemasReject({ ...validResume, turn_id: 1.5 });
  });

  it("ServerJsonEventSchema rejects resume", () => {
    expect(ServerJsonEventSchema.safeParse(validResume).success).toBe(false);
  });
});

describe("turn_metrics start offsets (wfall-4)", () => {
  // The 17 keys of the event before the 2 start offsets were added.
  const oldEvent = {
    type: "turn_metrics",
    turn_id: 3,
    t0_seq: 40,
    vad_end_ms: 576,
    stt_final_ms: 82.5,
    llm_first_token_ms: 640,
    first_sentence_ms: 12,
    tool_ms: 262,
    ack_audio_ms: 60,
    tts_first_audio_ms: 95,
    total_ms: 1250,
    total_client_ms: 1310,
    client_latency_source: "outputLatency",
    detect_to_stop_ms: null,
    llm_provider: "fake:locked",
    outcome: "ok",
    interrupted: false,
  } as const;

  const OFFSET_FIELDS = ["first_sentence_start_ms", "tool_start_ms"] as const;

  it("parses a turn_metrics event with no start offset field, and both fields are null", () => {
    expect(Object.keys(oldEvent)).toHaveLength(17);
    const expected = { ...oldEvent, first_sentence_start_ms: null, tool_start_ms: null };

    const direct = TurnMetricsEventSchema.parse(jsonRoundTrip(oldEvent));
    expect(direct.first_sentence_start_ms).toBeNull();
    expect(direct.tool_start_ms).toBeNull();
    expect(Object.keys(direct)).toHaveLength(19);
    expect(direct).toEqual(expected);

    const viaUnion = ServerJsonEventSchema.parse(jsonRoundTrip(oldEvent));
    expect(viaUnion.type).toBe("turn_metrics");
    if (viaUnion.type === "turn_metrics") {
      expect(viaUnion.first_sentence_start_ms).toBeNull();
      expect(viaUnion.tool_start_ms).toBeNull();
    }
    expect(Object.keys(viaUnion)).toHaveLength(19);
    expect(viaUnion).toEqual(expected);
  });

  it("round-trips a turn_metrics event with both start offsets set through JSON", () => {
    const event: TurnMetricsEvent = {
      ...oldEvent,
      first_sentence_start_ms: 876.5,
      tool_start_ms: 776.25,
    };
    const parsed = ServerJsonEventSchema.parse(JSON.parse(JSON.stringify(event)));
    expect(parsed).toEqual(event);
    expect(TurnMetricsEventSchema.parse(JSON.parse(JSON.stringify(event)))).toEqual(event);

    const zeros: TurnMetricsEvent = { ...oldEvent, first_sentence_start_ms: 0, tool_start_ms: 0 };
    expect(ServerJsonEventSchema.parse(JSON.parse(JSON.stringify(zeros)))).toEqual(zeros);

    for (const field of OFFSET_FIELDS) {
      const one = { ...oldEvent, [field]: 0 };
      const parsedOne = TurnMetricsEventSchema.parse(jsonRoundTrip(one));
      expect(parsedOne[field]).toBe(0);
      const other = field === "tool_start_ms" ? "first_sentence_start_ms" : "tool_start_ms";
      expect(parsedOne[other]).toBeNull();
    }
  });

  it("rejects a negative start offset and a start offset that is not a number", () => {
    for (const field of OFFSET_FIELDS) {
      for (const bad of [-1, "12"]) {
        const input = { ...oldEvent, [field]: bad };
        expect(TurnMetricsEventSchema.safeParse(input).success).toBe(false);
        expect(ServerJsonEventSchema.safeParse(input).success).toBe(false);
      }
    }
  });

  it("GetSessionResponseSchema: a metrics item with no start offset field parses with null, and set values round-trip", () => {
    // A metrics item of GET /sessions/:id has no type and no interrupted key.
    const oldItem = Object.fromEntries(
      Object.entries(oldEvent).filter(([key]) => key !== "type" && key !== "interrupted"),
    );
    expect(Object.keys(oldItem)).toHaveLength(15);
    const body = (metrics: readonly object[]) => ({
      session: {
        id: "11111111-1111-4111-8111-111111111111",
        started_at: 1000,
        ended_at: 2000,
        end_reason: "user_end_call",
        timezone: "UTC",
        config: {},
      },
      transcript: [],
      metrics,
      errors: [],
    });

    const oldParsed = GetSessionResponseSchema.parse(jsonRoundTrip(body([oldItem])));
    const oldMetric = oldParsed.metrics[0]!;
    expect(oldMetric.first_sentence_start_ms).toBeNull();
    expect(oldMetric.tool_start_ms).toBeNull();
    expect(Object.keys(oldMetric)).toHaveLength(17);
    expect(oldMetric).toEqual({ ...oldItem, first_sentence_start_ms: null, tool_start_ms: null });

    const setItem = { ...oldItem, first_sentence_start_ms: 876.5, tool_start_ms: 776.25 };
    const setParsed = GetSessionResponseSchema.parse(jsonRoundTrip(body([setItem])));
    expect(setParsed.metrics).toEqual([setItem]);
  });
});
