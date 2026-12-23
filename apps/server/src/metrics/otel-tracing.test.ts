import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualClock } from "../runtime/clock.js";
import { createOtelTracing, TRACER_NAME } from "./otel-tracing.js";
import { TurnTimer } from "./turn-timer.js";

function recordingProcessor(
  opts: { readonly throwOnEnd?: boolean; readonly rejectShutdown?: boolean } = {},
) {
  const ended: ReadableSpan[] = [];
  const state = { shutdowns: 0 };
  const processor: SpanProcessor = {
    onStart() {},
    onEnd(span) {
      if (opts.throwOnEnd) {
        throw new Error("onEnd failed");
      }
      ended.push(span);
    },
    forceFlush: () => Promise.resolve(),
    shutdown: () => {
      state.shutdowns += 1;
      return opts.rejectShutdown
        ? Promise.reject(new Error("shutdown failed"))
        : Promise.resolve();
    },
  };
  return { processor, ended, state };
}

/** Local OTLP receiver on 127.0.0.1 (loopback only). */
async function startReceiver(): Promise<{
  readonly server: Server;
  readonly url: string;
  readonly requests: Array<{ method: string; url: string; body: string }>;
}> {
  const requests: Array<{ method: string; url: string; body: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        body: Buffer.concat(chunks).toString("latin1"),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}/v1/traces`, requests };
}

describe("createOtelTracing", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("createCallTrace makes spans with service.name from the config and the tracer name", async () => {
    const exporter = new InMemorySpanExporter();
    const tracing = createOtelTracing(
      { exporter: "console", serviceName: "trace-test" },
      { spanProcessor: new SimpleSpanProcessor({ exporter }) },
    );
    const clock = new VirtualClock(0, 1_700_000_000_000);
    const sink = tracing.createCallTrace({ sessionId: "s-1", clock });
    sink.startCall();
    const timer = new TurnTimer();
    timer.recordMicFrame(1, 10);
    timer.recordVadEnd(1, 1, 600, 576);
    clock.setNow(700);
    sink.recordTurn(timer.buildMetrics(1, "ok", false), timer.getMarks(1), {
      excludeFromHistory: false,
    });
    sink.endCall("user_end_call");

    const spans = exporter.getFinishedSpans();
    expect(spans.map((s) => s.name).sort()).toEqual(["call", "turn", "vad_end"]);
    for (const span of spans) {
      expect(span.resource.attributes["service.name"]).toBe("trace-test");
      expect(span.instrumentationScope.name).toBe(TRACER_NAME);
    }
    await expect(tracing.shutdown()).resolves.toBeUndefined();
  });

  it("shutdown() ends each open call with server_shutdown and does not end a call twice", async () => {
    const rec = recordingProcessor();
    const tracing = createOtelTracing(
      { exporter: "otlp", serviceName: "amadeus-server" },
      { spanProcessor: rec.processor },
    );
    const clock = new VirtualClock(0, 1_700_000_000_000);
    const a = tracing.createCallTrace({ sessionId: "a", clock });
    const b = tracing.createCallTrace({ sessionId: "b", clock });
    tracing.createCallTrace({ sessionId: "never-started", clock });
    a.startCall();
    b.startCall();
    a.endCall("user_end_call");

    const first = tracing.shutdown();
    expect(tracing.shutdown()).toBe(first);
    await first;

    expect(
      rec.ended.map((s) => [
        s.attributes["amadeus.session_id"],
        s.attributes["amadeus.end_reason"],
      ]),
    ).toEqual([
      ["a", "user_end_call"],
      ["b", "server_shutdown"],
    ]);
    expect(rec.state.shutdowns).toBe(1);
  });

  it("throws for exporter none", () => {
    expect(() =>
      createOtelTracing({ exporter: "none", serviceName: "amadeus-server" }),
    ).toThrow(/none/);
  });

  it("otlp: no span means no request; shutdown() resolves", async () => {
    const receiver = await startReceiver();
    servers.push(receiver.server);
    vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", receiver.url);

    const tracing = createOtelTracing({ exporter: "otlp", serviceName: "amadeus-server" });
    await expect(tracing.shutdown()).resolves.toBeUndefined();
    expect(receiver.requests).toEqual([]);
  });

  it("otlp: shutdown() flushes a call span to the endpoint of the environment (loopback)", async () => {
    const receiver = await startReceiver();
    servers.push(receiver.server);
    vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", receiver.url);

    const tracing = createOtelTracing({ exporter: "otlp", serviceName: "otlp-test" });
    const sink = tracing.createCallTrace({
      sessionId: "s-otlp",
      clock: new VirtualClock(0, 1_700_000_000_000),
    });
    sink.startCall();
    await tracing.shutdown();

    expect(receiver.requests).toHaveLength(1);
    expect(receiver.requests[0]).toMatchObject({ method: "POST", url: "/v1/traces" });
    expect(receiver.requests[0]!.body).toContain("amadeus.session_id");
    expect(receiver.requests[0]!.body).toContain("s-otlp");
    expect(receiver.requests[0]!.body).toContain("server_shutdown");
    expect(receiver.requests[0]!.body).toContain("otlp-test");
  });

  it("console: a span goes to console.dir; shutdown() resolves", async () => {
    const dir = vi.spyOn(console, "dir").mockImplementation(() => {});
    const tracing = createOtelTracing({ exporter: "console", serviceName: "amadeus-server" });
    const sink = tracing.createCallTrace({
      sessionId: "s-console",
      clock: new VirtualClock(0, 1_700_000_000_000),
    });
    sink.startCall();
    sink.endCall("user_end_call");
    await tracing.shutdown();
    expect(dir).toHaveBeenCalledWith(
      expect.objectContaining({ name: "call" }),
      expect.anything(),
    );
  });

  it("shutdown() never rejects when the processor throws, and logs the errors", async () => {
    const rec = recordingProcessor({ throwOnEnd: true, rejectShutdown: true });
    const log = { warn: vi.fn() };
    const tracing = createOtelTracing(
      { exporter: "otlp", serviceName: "amadeus-server" },
      { spanProcessor: rec.processor, log },
    );
    tracing
      .createCallTrace({ sessionId: "x", clock: new VirtualClock() })
      .startCall();

    await expect(tracing.shutdown()).resolves.toBeUndefined();
    expect(log.warn.mock.calls.map((c) => c[1])).toEqual([
      "trace_end_call_failed",
      "trace_shutdown_failed",
    ]);
  });
});
