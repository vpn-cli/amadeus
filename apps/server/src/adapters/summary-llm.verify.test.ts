import { describe, expect, it } from "vitest";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { loadSummaryConfig } from "../summary/config.js";
import { parseSummaryReply } from "../summary/parse.js";
import { createSummaryLlmAdapter, FAKE_SUMMARY_REPLY } from "./factory.js";
import { FakeLlmAdapter } from "./fakes/fake-llm.js";
import type { LlmAdapter, LlmStreamEvent } from "./types.js";

async function collectText(adapter: LlmAdapter, scheduler: VirtualTimerScheduler): Promise<string> {
  const controller = new AbortController();
  const events: LlmStreamEvent[] = [];
  const reading = (async () => {
    for await (const event of adapter.stream(
      [
        { role: "system", content: "s" },
        { role: "user", content: "u" },
      ],
      [],
      controller.signal,
    )) {
      events.push(event);
    }
  })();
  for (let i = 0; i < 20; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    scheduler.advanceBy(1000);
  }
  await reading;
  expect(events.at(-1)?.type).toBe("done");
  return events.map((event) => (event.type === "token" ? event.text : "")).join("");
}

describe("verify S4: createSummaryLlmAdapter", () => {
  it("FAKE_SUMMARY_REPLY is a valid summary reply", () => {
    const parsed = parseSummaryReply(FAKE_SUMMARY_REPLY);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.fields.intent).toBe("Fake summary: the caller spoke with the agent.");
      expect(parsed.fields.orders).toEqual([]);
    }
  });

  it("fake: a FakeLlmAdapter (not a subclass) with the given model that replies FAKE_SUMMARY_REPLY", async () => {
    const scheduler = new VirtualTimerScheduler(new VirtualClock());
    const adapter = createSummaryLlmAdapter({ model: "fake-summary", scheduler, env: {} });
    expect(adapter.name).toBe("fake-llm");
    expect(adapter.model).toBe("fake-summary");
    expect(adapter).toBeInstanceOf(FakeLlmAdapter);
    expect(Object.getPrototypeOf(adapter)).toBe(FakeLlmAdapter.prototype);
    expect(await collectText(adapter, scheduler)).toBe(FAKE_SUMMARY_REPLY);
    expect(await collectText(adapter, scheduler)).toBe(FAKE_SUMMARY_REPLY);
  });

  it("fake: VOICE_ADAPTERS=fake with no LLM_PROVIDER gives the fake adapter and needs no key", () => {
    const scheduler = new VirtualTimerScheduler(new VirtualClock());
    const adapter = createSummaryLlmAdapter({
      model: "openai/gpt-oss-20b",
      scheduler,
      env: { VOICE_ADAPTERS: "fake" },
    });
    expect(adapter.name).toBe("fake-llm");
    expect(adapter.model).toBe("openai/gpt-oss-20b");
  });

  it("groq: LLM_PROVIDER=groq with a key gives the groq adapter with the model of the options", () => {
    const scheduler = new VirtualTimerScheduler(new VirtualClock());
    const adapter = createSummaryLlmAdapter({
      model: "openai/gpt-oss-20b",
      scheduler,
      env: { LLM_PROVIDER: "groq", GROQ_API_KEY: "test-key" },
    });
    expect(adapter.name).toBe("groq");
    expect(adapter.model).toBe("openai/gpt-oss-20b");
  });

  it("groq: a model with no entry in DEFAULT_LLM_MODELS does not throw", () => {
    const scheduler = new VirtualTimerScheduler(new VirtualClock());
    const adapter = createSummaryLlmAdapter({
      model: "my/unknown-model",
      scheduler,
      env: { LLM_PROVIDER: "groq", GROQ_API_KEY: "test-key" },
    });
    expect(adapter.name).toBe("groq");
    expect(adapter.model).toBe("my/unknown-model");
  });

  it("groq: the model of the adapter is the value of CALL_SUMMARY_MODEL (no request)", () => {
    const scheduler = new VirtualTimerScheduler(new VirtualClock());
    const env = {
      CALL_SUMMARY: "on",
      CALL_SUMMARY_MODEL: "my/test-summary-model",
      LLM_PROVIDER: "groq",
      GROQ_API_KEY: "test-key",
    };
    const config = loadSummaryConfig(env);
    const adapter = createSummaryLlmAdapter({ model: config.model, scheduler, env });
    expect(adapter.name).toBe("groq");
    expect(adapter.model).toBe("my/test-summary-model");
  });

  it("groq: VOICE_ADAPTERS=real gives the groq adapter", () => {
    const scheduler = new VirtualTimerScheduler(new VirtualClock());
    const adapter = createSummaryLlmAdapter({
      model: "openai/gpt-oss-20b",
      scheduler,
      env: { VOICE_ADAPTERS: "real", GROQ_API_KEY: "test-key" },
    });
    expect(adapter.name).toBe("groq");
  });

  it("groq with no GROQ_API_KEY throws an Error that names GROQ_API_KEY", () => {
    const scheduler = new VirtualTimerScheduler(new VirtualClock());
    expect(() =>
      createSummaryLlmAdapter({ model: "openai/gpt-oss-20b", scheduler, env: { LLM_PROVIDER: "groq" } }),
    ).toThrow(/GROQ_API_KEY/);
    expect(() =>
      createSummaryLlmAdapter({
        model: "openai/gpt-oss-20b",
        scheduler,
        env: { LLM_PROVIDER: "groq", GROQ_API_KEY: "  " },
      }),
    ).toThrow(/GROQ_API_KEY/);
  });
});
