import { describe, expect, it } from "vitest";
import { buildRoundTripInput, type ClipTranscriber, resample24kTo16k, type TextSynthesizer } from "./round-trip.js";

/**
 * Counts the sign changes of the samples with an absolute value of more than `threshold`.
 * The threshold ignores the small ringing of the low-pass filter at the start of the output.
 */
function countZeroCrossings(samples: Int16Array, threshold = 1000): number {
  let crossings = 0;
  let sign = 0;
  for (const sample of samples) {
    if (Math.abs(sample) <= threshold) {
      continue;
    }
    const current = sample > 0 ? 1 : -1;
    if (sign !== 0 && current !== sign) {
      crossings += 1;
    }
    sign = current;
  }
  return crossings;
}

function abortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

class FakeTranscriber implements ClipTranscriber {
  readonly name = "fake-stt";

  async transcribe(samples16k: Int16Array, signal: AbortSignal): Promise<string> {
    if (signal.aborted) {
      throw abortError();
    }
    return `samples ${samples16k.length}`;
  }
}

class FakeSynthesizer implements TextSynthesizer {
  readonly name = "fake-tts";

  async synthesize(text: string, signal: AbortSignal): Promise<Int16Array> {
    if (signal.aborted) {
      throw abortError();
    }
    return new Int16Array(text.length * 240);
  }
}

describe("buildRoundTripInput", () => {
  it("speaks a 4-digit ID digit by digit", () => {
    expect(
      buildRoundTripInput({
        text: "Good news! Order 1042 is in transit with BlueDart and should arrive tomorrow by 6 PM.",
        knownIds: ["1042"],
      }),
    ).toBe("Good news! Order 1 0 4 2 is in transit with BlueDart and should arrive tomorrow by 6 PM.");
  });

  it("speaks a 6-digit ID in groups of 3 digits", () => {
    expect(
      buildRoundTripInput({
        text: "Order 451289, the Mechanical Keyboard, is still processing and should ship with BlueDart by Friday.",
        knownIds: ["451289"],
      }),
    ).toBe("Order 4 5 1, 2 8 9, the Mechanical Keyboard, is still processing and should ship with BlueDart by Friday.");
  });

  it("keeps a text with no ID", () => {
    const text = "Which order would you like me to check?";
    expect(buildRoundTripInput({ text, knownIds: [] })).toBe(text);
  });
});

describe("resample24kTo16k", () => {
  it("keeps a 1 kHz sine at 2/3 of the sample count", () => {
    const input = new Int16Array(2400);
    for (let i = 0; i < input.length; i++) {
      input[i] = Math.round(0.5 * 32767 * Math.sin((2 * Math.PI * 1000 * i) / 24000));
    }
    const output = resample24kTo16k(input);
    expect(output.length).toBeGreaterThanOrEqual(1590);
    expect(output.length).toBeLessThanOrEqual(1600);
    const crossings = countZeroCrossings(output);
    expect(crossings).toBeGreaterThanOrEqual(196);
    expect(crossings).toBeLessThanOrEqual(204);
  });

  it("gives empty output for empty input", () => {
    expect(resample24kTo16k(new Int16Array(0))).toEqual(new Int16Array(0));
  });
});

describe("live interfaces", () => {
  it("accept fakes that reject an aborted signal", async () => {
    const transcriber: ClipTranscriber = new FakeTranscriber();
    const synthesizer: TextSynthesizer = new FakeSynthesizer();
    const live = new AbortController();
    const audio = await synthesizer.synthesize("hi", live.signal);
    expect(audio.length).toBe(480);
    await expect(transcriber.transcribe(resample24kTo16k(audio), live.signal)).resolves.toMatch(/^samples \d+$/);

    const aborted = new AbortController();
    aborted.abort();
    await expect(synthesizer.synthesize("hi", aborted.signal)).rejects.toThrow("aborted");
    await expect(transcriber.transcribe(new Int16Array(16), aborted.signal)).rejects.toThrow("aborted");
  });
});
