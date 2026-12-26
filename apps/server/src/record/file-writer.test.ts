import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseWav } from "@amadeus/audio";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CallRecorder,
  type CallRecordManifest,
} from "./call-recorder.js";
import { FileRecordWriter } from "./file-writer.js";

const SESSION_ID = "5f3c2b1a-9d8e-4f7a-8b6c-1e2d3c4b5a69";

const dirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "callrec-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  // On Windows, rm fails while a file handle in the folder is open (F5).
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true });
  }
});

/** PCM16LE bytes of `count` samples; each sample value depends on `seed` and its index. */
function pcmFrame(count: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(count * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < count; i += 1) {
    view.setInt16(i * 2, ((seed * 977 + i * 31) % 60000) - 30000, true);
  }
  return bytes;
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function toSamples(pcm: Uint8Array): number[] {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const out: number[] = [];
  for (let i = 0; i + 1 < pcm.byteLength; i += 2) {
    out.push(view.getInt16(i, true));
  }
  return out;
}

function u32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);
}

function u16(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(offset, true);
}

/** The rules of a complete PCM16 mono WAV file with one fmt chunk and one data chunk. */
function expectCompleteWav(file: Uint8Array, sampleRate: number, dataBytes: number): void {
  expect(file.byteLength).toBe(44 + dataBytes);
  expect(new TextDecoder().decode(file.subarray(0, 4))).toBe("RIFF");
  expect(u32(file, 4)).toBe(file.byteLength - 8);
  expect(new TextDecoder().decode(file.subarray(8, 16))).toBe("WAVEfmt ");
  expect(u32(file, 16)).toBe(16);
  expect(u16(file, 20)).toBe(1);
  expect(u16(file, 22)).toBe(1);
  expect(u32(file, 24)).toBe(sampleRate);
  expect(u32(file, 28)).toBe(sampleRate * 2);
  expect(u16(file, 32)).toBe(2);
  expect(u16(file, 34)).toBe(16);
  expect(new TextDecoder().decode(file.subarray(36, 40))).toBe("data");
  expect(u32(file, 40)).toBe(dataBytes);
}

function makeManifest(micBytes: number, agentBytes: number): CallRecordManifest {
  return {
    version: 1,
    session_id: SESSION_ID,
    status: "complete",
    stop_reason: null,
    end_reason: "user_end_call",
    mic: {
      file: `${SESSION_ID}.mic.wav`,
      sample_rate: 16000,
      channels: 1,
      bytes: micBytes,
      duration_ms: micBytes / 32,
    },
    agent: {
      file: `${SESSION_ID}.agent.wav`,
      sample_rate: 24000,
      channels: 1,
      bytes: agentBytes,
      duration_ms: agentBytes / 48,
    },
    turns: [
      {
        turn_id: 1,
        mic: { start_ms: 20, end_ms: 60 },
        agent: { start_ms: 0, end_ms: agentBytes / 48 },
        played_ms: 10,
        interrupted: true,
      },
    ],
  };
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

describe("FileRecordWriter", () => {
  it("writes two valid WAV files and the JSON file with the session ID in each name", async () => {
    const dir = await makeTempDir();
    const writer = new FileRecordWriter({ dir, sessionId: SESSION_ID });

    const mic = [pcmFrame(320, 1), pcmFrame(320, 2), pcmFrame(320, 3)];
    const agent = [pcmFrame(480, 4), pcmFrame(41, 5), pcmFrame(480, 6)];
    await writer.append("mic", mic[0]!);
    await writer.append("agent", agent[0]!);
    await writer.append("mic", mic[1]!);
    await writer.append("agent", agent[1]!);
    await writer.append("agent", agent[2]!);
    await writer.append("mic", mic[2]!);

    const micPcm = concat(mic);
    const agentPcm = concat(agent);
    const manifest = makeManifest(micPcm.byteLength, agentPcm.byteLength);
    await writer.finalize(manifest);

    expect((await readdir(dir)).sort()).toEqual(
      [`${SESSION_ID}.agent.wav`, `${SESSION_ID}.json`, `${SESSION_ID}.mic.wav`].sort(),
    );

    const micFile = new Uint8Array(await readFile(path.join(dir, `${SESSION_ID}.mic.wav`)));
    expectCompleteWav(micFile, 16000, micPcm.byteLength);
    const micWav = parseWav(micFile);
    expect(micWav.format).toBe("pcm16");
    expect(micWav.sampleRate).toBe(16000);
    expect(micWav.channels).toBe(1);
    expect(Array.from(micWav.samples)).toEqual(toSamples(micPcm));

    const agentFile = new Uint8Array(await readFile(path.join(dir, `${SESSION_ID}.agent.wav`)));
    expectCompleteWav(agentFile, 24000, agentPcm.byteLength);
    const agentWav = parseWav(agentFile);
    expect(agentWav.format).toBe("pcm16");
    expect(agentWav.sampleRate).toBe(24000);
    expect(agentWav.channels).toBe(1);
    expect(Array.from(agentWav.samples)).toEqual(toSamples(agentPcm));

    const jsonText = await readFile(path.join(dir, `${SESSION_ID}.json`), "utf8");
    expect(jsonText).toBe(JSON.stringify(manifest, null, 2) + "\n");
    expect(JSON.parse(jsonText)).toEqual(manifest);
  });

  it("makes complete WAV files with 0 samples when a call has no audio", async () => {
    const dir = await makeTempDir();
    const writer = new FileRecordWriter({ dir, sessionId: SESSION_ID });
    const manifest = makeManifest(0, 0);
    await writer.finalize(manifest);

    expect((await readdir(dir)).sort()).toEqual(
      [`${SESSION_ID}.agent.wav`, `${SESSION_ID}.json`, `${SESSION_ID}.mic.wav`].sort(),
    );
    for (const [name, rate] of [
      [`${SESSION_ID}.mic.wav`, 16000],
      [`${SESSION_ID}.agent.wav`, 24000],
    ] as const) {
      const file = new Uint8Array(await readFile(path.join(dir, name)));
      expect(file.byteLength).toBe(44);
      expectCompleteWav(file, rate, 0);
      const wav = parseWav(file);
      expect(wav.sampleCount).toBe(0);
      expect(wav.sampleRate).toBe(rate);
      expect(wav.channels).toBe(1);
    }
    expect(JSON.parse(await readFile(path.join(dir, `${SESSION_ID}.json`), "utf8"))).toEqual(
      manifest,
    );

    // A call with mic audio only: the agent file has a header only.
    const dir2 = await makeTempDir();
    const micOnly = new FileRecordWriter({ dir: dir2, sessionId: SESSION_ID });
    await micOnly.append("mic", pcmFrame(320, 9));
    await micOnly.finalize(makeManifest(640, 0));
    const agentFile = new Uint8Array(await readFile(path.join(dir2, `${SESSION_ID}.agent.wav`)));
    expectCompleteWav(agentFile, 24000, 0);
    const micFile = new Uint8Array(await readFile(path.join(dir2, `${SESSION_ID}.mic.wav`)));
    expectCompleteWav(micFile, 16000, 640);
  });

  it("makes the folder when it does not exist", async () => {
    const base = await makeTempDir();
    const dir = path.join(base, "a", "b", "call-records");
    const writer = new FileRecordWriter({ dir, sessionId: SESSION_ID });
    // The constructor does no I/O.
    expect(await exists(path.join(base, "a"))).toBe(false);

    await writer.append("agent", pcmFrame(480, 1));
    expect(await exists(dir)).toBe(true);
    await writer.append("mic", pcmFrame(320, 2));
    await writer.finalize(makeManifest(640, 960));
    expect((await readdir(dir)).sort()).toEqual(
      [`${SESSION_ID}.agent.wav`, `${SESSION_ID}.json`, `${SESSION_ID}.mic.wav`].sort(),
    );

    // finalize with no append also makes the folder and its parents.
    const dir2 = path.join(base, "c", "d");
    const empty = new FileRecordWriter({ dir: dir2, sessionId: SESSION_ID });
    await empty.finalize(makeManifest(0, 0));
    expect((await readdir(dir2)).sort()).toEqual(
      [`${SESSION_ID}.agent.wav`, `${SESSION_ID}.json`, `${SESSION_ID}.mic.wav`].sort(),
    );
  });

  it("writes the JSON file last, at finalize", async () => {
    const dir = await makeTempDir();
    const writer = new FileRecordWriter({ dir, sessionId: SESSION_ID });
    const mic = [pcmFrame(320, 1), pcmFrame(320, 2)];
    await writer.append("mic", mic[0]!);
    await writer.append("mic", mic[1]!);
    await writer.append("agent", pcmFrame(480, 3));

    const jsonPath = path.join(dir, `${SESSION_ID}.json`);
    expect(await exists(jsonPath)).toBe(false);
    expect((await readdir(dir)).some((n) => n.endsWith(".json") || n.endsWith(".tmp"))).toBe(false);

    const micPath = path.join(dir, `${SESSION_ID}.mic.wav`);
    const before = new Uint8Array(await readFile(micPath));
    expect(new TextDecoder().decode(before.subarray(0, 4))).toBe("RIFF");
    expect(u32(before, 40)).toBe(0);
    expect(u32(before, 4)).toBe(36);
    expect(before.byteLength).toBe(44 + 1280);
    expect(Array.from(before.subarray(44))).toEqual(Array.from(concat(mic)));

    await writer.finalize(makeManifest(1280, 960));
    expect(await exists(jsonPath)).toBe(true);
    const after = new Uint8Array(await readFile(micPath));
    expect(u32(after, 40)).toBe(1280);
    expect(u32(after, 4)).toBe(36 + 1280);
    const agentAfter = new Uint8Array(await readFile(path.join(dir, `${SESSION_ID}.agent.wav`)));
    expect(u32(agentAfter, 40)).toBe(960);
    expect((await readdir(dir)).some((n) => n.endsWith(".tmp"))).toBe(false);
  });

  it("a CallRecorder with a FileRecordWriter keeps each sample", async () => {
    const dir = await makeTempDir();
    const log = { error: vi.fn() };
    const recorder = new CallRecorder({
      sessionId: SESSION_ID,
      writer: new FileRecordWriter({ dir, sessionId: SESSION_ID }),
      log,
    });

    const micFrames: Uint8Array[] = [];
    const agentFrames: Uint8Array[] = [];
    for (let seq = 0; seq < 60; seq += 1) {
      const mic = pcmFrame(320, seq + 1);
      micFrames.push(mic);
      recorder.micFrame(seq, mic);
      if (seq === 5) {
        recorder.userSpeechStart(1, 5);
      }
      if (seq === 30) {
        recorder.userSpeechEnd(1, 30);
      }
      if (seq >= 35 && seq < 50) {
        const agent = pcmFrame(480, 1000 + seq);
        agentFrames.push(agent);
        recorder.agentFrame(1, agent);
      }
    }
    recorder.playback(1, 200, true);
    recorder.end("user_end_call");
    await recorder.closed;

    expect(log.error).not.toHaveBeenCalled();
    expect((await readdir(dir)).sort()).toEqual(
      [`${SESSION_ID}.agent.wav`, `${SESSION_ID}.json`, `${SESSION_ID}.mic.wav`].sort(),
    );
    const micWav = parseWav(new Uint8Array(await readFile(path.join(dir, `${SESSION_ID}.mic.wav`))));
    expect(micWav.sampleRate).toBe(16000);
    expect(Array.from(micWav.samples)).toEqual(toSamples(concat(micFrames)));
    const agentWav = parseWav(
      new Uint8Array(await readFile(path.join(dir, `${SESSION_ID}.agent.wav`))),
    );
    expect(agentWav.sampleRate).toBe(24000);
    expect(Array.from(agentWav.samples)).toEqual(toSamples(concat(agentFrames)));

    const manifest = JSON.parse(
      await readFile(path.join(dir, `${SESSION_ID}.json`), "utf8"),
    ) as CallRecordManifest;
    expect(manifest.status).toBe("complete");
    expect(manifest.end_reason).toBe("user_end_call");
    expect(manifest.mic.bytes).toBe(60 * 640);
    expect(manifest.agent.bytes).toBe(15 * 960);
    expect(manifest.turns).toEqual([
      {
        turn_id: 1,
        mic: { start_ms: 100, end_ms: 620 },
        agent: { start_ms: 0, end_ms: 300 },
        played_ms: 200,
        interrupted: true,
        // 36 mic frames of 640 B came before the first agent frame: 23040 B / 32 = 720 ms.
        agent_at_mic_ms: 720,
      },
    ]);
  });
});
