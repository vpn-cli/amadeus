/**
 * Replays recorded calls through the client code and measures the echo guard and the echo mask.
 *
 * Run (local only, no key and no network):
 *   pnpm -C apps/web echo:replay -- <record folder> <labels file> [session id ...] [option ...]
 *
 * Options:
 *   --first-reply      each reply with an echo or a caller is the first reply of a new call. It shows
 *                      how the client learns the delay of the echo.
 *   --hint=<ms>        the browser has this echo delay of an earlier call.
 *   --delay-shift=<ms> the echo comes this time later (or earlier, for a value below 0).
 *   --noise=<dBFS>     adds a noise with this level to the mic, for example a loud room.
 *
 * The record folder holds the files of CALL_RECORD (docs/call-record.md). They stay on this
 * computer. The labels file says who spoke, for each session:
 *   { "<session id>": { "caller": [[fromMs, toMs], ...], "falseStops": [turnId, ...] } }
 * The times are on the clock of the mic file. `caller` has the parts with the voice of the caller
 * while the agent audio or its echo can sound. `falseStops` has the interrupted replies of the call
 * that the caller did not interrupt.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { createServer } from "vite";
import type * as CallReplay from "../src/call/__test__/call-replay.js";
import type * as ReplayVadModule from "../src/call/__test__/replay-vad.js";
import type * as EchoReference from "../src/audio/echo-reference.js";

/** An interrupted reply stays open for this time, because a different rule can find the caller later. */
const LATE_STOP_MS = 1000;
/** The echo of a reply can sound for this time after its end (the delay plus a margin). */
const ECHO_TAIL_MS = 1100;
/**
 * The start of the mic audio against the frames of the client VAD is different in each call, and it
 * moves each speech start. Thus the replay runs with each of these offsets.
 */
const OFFSETS_MS = [0, 4, 8, 12, 16, 20, 24, 28];
const SPEECH_PROBABILITY = 0.5;
const VAD_FRAME_MS = 32;

interface RecordTurn {
  readonly turn_id: number;
  readonly agent: { readonly start_ms: number; readonly end_ms: number } | null;
  readonly played_ms: number | null;
  readonly interrupted: boolean;
  readonly agent_at_mic_ms: number | null;
}
interface Labels {
  readonly caller: ReadonlyArray<readonly [number, number]>;
  readonly falseStops: readonly number[];
}

function readPcm(file: string): Int16Array {
  const bytes = readFileSync(file);
  let at = 12;
  while (bytes.toString("latin1", at, at + 4) !== "data") {
    at += 8 + bytes.readUInt32LE(at + 4);
  }
  const from = at + 8;
  return new Int16Array(new Uint8Array(bytes.subarray(from, from + ((bytes.length - from) & ~1))).buffer);
}

/** A noise with more energy in the low frequencies, as the noise of a room (seeded). */
function addNoise(mic: Int16Array, levelDbfs: number): Int16Array {
  let state = 11;
  let low = 0;
  const noise = Float32Array.from(mic, () => {
    state = (state * 48271) % 2147483647;
    low += 0.2 * (state / 1073741823 - 1 - low);
    return low;
  });
  const rms = Math.sqrt(noise.reduce((sum, s) => sum + s * s, 0) / noise.length);
  const gain = (32768 * 10 ** (levelDbfs / 20)) / rms;
  return mic.map((s, i) => Math.max(-32768, Math.min(32767, Math.round(s + gain * noise[i]!))));
}

const overlaps = (ranges: ReadonlyArray<readonly [number, number]>, from: number, to: number) =>
  ranges.some(([a, b]) => a < to && b > from);

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  const [folder, labelsFile, ...only] = args.filter((arg) => !arg.startsWith("--"));
  const option = (name: string): number | null => {
    const arg = args.find((a) => a.startsWith(`--${name}=`));
    const value = arg === undefined ? null : Number(arg.slice(name.length + 3));
    if (value !== null && !Number.isFinite(value)) {
      throw new Error(`--${name} must be a number`);
    }
    return value;
  };
  const isFirstReplyMode = args.includes("--first-reply");
  const hintMs = option("hint");
  const delayShiftMs = option("delay-shift") ?? 0;
  const noiseDbfs = option("noise");
  if (folder === undefined || labelsFile === undefined) {
    throw new Error("usage: echo:replay -- <record folder> <labels file> [session id ...]");
  }
  const labels = JSON.parse(readFileSync(labelsFile, "utf8")) as Record<string, Labels>;
  const ids = readdirSync(folder)
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -5))
    .filter((id) => labels[id] !== undefined)
    .filter((id) => only.length === 0 || only.some((prefix) => id.startsWith(prefix)));

  const vite = await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: "custom",
    logLevel: "error",
  });
  try {
    const { replayCall } = (await vite.ssrLoadModule(
      "/src/call/__test__/call-replay.ts",
    )) as typeof CallReplay;
    const { loadReplayVadModel } = (await vite.ssrLoadModule(
      "/src/call/__test__/replay-vad.ts",
    )) as typeof ReplayVadModule;
    const { BoxDecimator, ECHO_SAMPLE_RATE } = (await vite.ssrLoadModule(
      "/src/audio/echo-reference.ts",
    )) as typeof EchoReference;
    const model = await loadReplayVadModel();
    const perMs = ECHO_SAMPLE_RATE / 1000;

    for (const id of ids) {
      const startedAt = performance.now();
      const label = labels[id]!;
      const record = JSON.parse(readFileSync(path.join(folder, `${id}.json`), "utf8")) as {
        turns: RecordTurn[];
      };
      const rawMic = readPcm(path.join(folder, `${id}.mic.wav`));
      const mic = noiseDbfs === null ? rawMic : addNoise(rawMic, noiseDbfs);
      const agent = Float32Array.from(
        new BoxDecimator(24000 / ECHO_SAMPLE_RATE).process(readPcm(path.join(folder, `${id}.agent.wav`))),
        (s) => s / 32768,
      );
      const played = new Float32Array(Math.ceil((mic.length / 16) * perMs));
      if (record.turns.some((t) => t.agent !== null && t.agent_at_mic_ms === undefined)) {
        throw new Error(`Record ${id} has no agent_at_mic_ms. The replay cannot use it.`);
      }
      const heard = record.turns.filter((t) => t.agent !== null && t.agent_at_mic_ms !== null);
      const replies = heard.map((turn, i) => {
        // A sound that the agent played earlier has an echo with a longer delay.
        const startMs = Math.max(0, turn.agent_at_mic_ms! - delayShiftMs);
        const from = Math.round(turn.agent!.start_ms * perMs);
        const length = Math.round((turn.played_ms ?? 0) * perMs);
        const at = Math.round(startMs * perMs);
        const part = agent.subarray(from, from + length);
        if (at < played.length) {
          played.set(part.subarray(0, played.length - at), at);
        }
        const playedEndMs = startMs + (turn.played_ms ?? 0);
        return {
          turnId: turn.turn_id,
          startMs,
          endMs: Math.min(
            playedEndMs + (turn.interrupted ? LATE_STOP_MS : 0),
            heard[i + 1]?.agent_at_mic_ms ?? Infinity,
          ),
          playedEndMs,
          // The times of the mic audio and of the labels do not move with the delay shift.
          recordedEndMs: turn.agent_at_mic_ms! + (turn.played_ms ?? 0),
          interrupted: turn.interrupted,
        };
      }).filter((reply) => reply.startMs < mic.length / 16);

      // A stop is false when the caller did not speak in the 700 ms before it.
      const isFalse = (stop: { atMs: number }) =>
        !overlaps(label.caller, stop.atMs - 700, stop.atMs);

      if (isFirstReplyMode) {
        const total = { runs: 0, falseStops: 0, kept: 0, real: 0, echoMs: 0, micEchoMs: 0 };
        const lateMs: number[] = [];
        for (const [i, reply] of replies.entries()) {
          const nextMs = replies[i + 1]?.startMs ?? Infinity;
          const lastMs = (replies[i - 1]?.playedEndMs ?? -ECHO_TAIL_MS) + ECHO_TAIL_MS;
          const fromMs = 20 * Math.ceil(Math.min(reply.startMs, Math.max(0, lastMs, reply.startMs - 1000)) / 20);
          const toMs = Math.min(nextMs, reply.playedEndMs + ECHO_TAIL_MS + 500, mic.length / 16);
          const part = played.slice(fromMs * perMs, toMs * perMs);
          part.fill(0, 0, Math.max(0, Math.round((reply.startMs - fromMs) * perMs)));
          const partMic = mic.slice(fromMs * 16, toMs * 16);
          const isReal = reply.interrupted && !label.falseStops.includes(reply.turnId);
          const notes: string[] = [];
          for (const offsetMs of OFFSETS_MS) {
            const run = await replayCall({
              mic: partMic.slice(offsetMs * 16),
              played: part.subarray(offsetMs * perMs),
              replies: [
                {
                  turnId: reply.turnId,
                  startMs: reply.startMs - fromMs - offsetMs,
                  endMs: reply.endMs - fromMs - offsetMs,
                },
              ],
              vad: model.createVad(),
              storedEchoDelayMs: hintMs,
            });
            const stop = run.stops[0];
            const atMs = stop === undefined ? null : stop.atMs + fromMs + offsetMs;
            const isFalseStop = atMs !== null && isFalse({ atMs });
            const isKept = isReal && atMs !== null && !isFalseStop;
            total.runs += 1;
            total.real += isReal ? 1 : 0;
            total.falseStops += isFalseStop ? 1 : 0;
            total.kept += isKept ? 1 : 0;
            if (isKept) {
              lateMs.push(Math.round(atMs - reply.recordedEndMs));
            }
            notes.push(atMs === null ? "-" : `${isFalseStop ? "FALSE" : "caller"}@+${Math.round(atMs - reply.startMs)}`);
            if (offsetMs === 0) {
              const micSpeech = await model.speechProbabilities(partMic);
              const sentSpeech = await model.speechProbabilities(run.sent);
              micSpeech.forEach((p, w) => {
                const at = fromMs + w * VAD_FRAME_MS;
                if (at >= reply.startMs && !overlaps(label.caller, at, at + VAD_FRAME_MS)) {
                  total.micEchoMs += p >= SPEECH_PROBABILITY ? VAD_FRAME_MS : 0;
                  total.echoMs += (sentSpeech[w] ?? 0) >= SPEECH_PROBABILITY ? VAD_FRAME_MS : 0;
                }
              });
            }
          }
          console.log(`  T${reply.turnId}: ${notes.join(" | ")}`);
        }
        lateMs.sort((a, b) => a - b);
        console.log(
          `FIRST-REPLY ${id.slice(0, 8)}: false stops ${total.falseStops} in ${total.runs} runs (${replies.length} replies); ` +
            `real interruptions kept ${total.kept} of ${total.real}, median ${lateMs[lateMs.length >> 1] ?? "-"} ms after the recorded stop; ` +
            `echo sent as speech ${total.echoMs} ms (in the mic: ${total.micEchoMs} ms); ${((performance.now() - startedAt) / 1000).toFixed(1)} s`,
        );
        continue;
      }

      const runs: CallReplay.ReplayResult[] = [];
      for (const offsetMs of OFFSETS_MS) {
        const run = await replayCall({
          mic: mic.slice(offsetMs * 16),
          played: played.subarray(offsetMs * perMs),
          replies: replies.map((r) => ({
            turnId: r.turnId,
            startMs: r.startMs - offsetMs,
            endMs: r.endMs - offsetMs,
          })),
          vad: model.createVad(),
          storedEchoDelayMs: hintMs,
        });
        runs.push({ ...run, stops: run.stops.map((s) => ({ ...s, atMs: s.atMs + offsetMs })) });
      }
      const result = runs[0]!;

      const real = replies.filter((r) => r.interrupted && !label.falseStops.includes(r.turnId));
      const stopsOf = runs.map((run) => {
        const kept = real.flatMap((r) => {
          const stop = run.stops.find((s) => s.turnId === r.turnId && !isFalse(s));
          return stop === undefined ? [] : [{ turnId: r.turnId, lateMs: Math.round(stop.atMs - r.playedEndMs) }];
        });
        return { falseStops: run.stops.filter(isFalse), kept };
      });
      const count = (list: ReadonlyArray<readonly unknown[]>) => list.reduce((n, l) => n + l.length, 0);

      const echoMs = { echo: 0, caller: 0, quiet: 0 };
      const inEcho = (ms: number) =>
        replies.some((r) => ms >= r.startMs && ms < r.playedEndMs + ECHO_TAIL_MS);
      const micSpeech = await model.speechProbabilities(mic);
      const sentSpeech = await model.speechProbabilities(result.sent);
      const echoSentAtMs: number[] = [];
      let echoBefore = 0;
      let callerBefore = 0;
      for (let w = 0; w < micSpeech.length; w += 1) {
        const from = w * VAD_FRAME_MS;
        const isCaller = overlaps(label.caller, from, from + VAD_FRAME_MS);
        const isEcho = !isCaller && inEcho(from);
        if (micSpeech[w]! >= SPEECH_PROBABILITY) {
          echoBefore += isEcho ? VAD_FRAME_MS : 0;
          callerBefore += isCaller ? VAD_FRAME_MS : 0;
        }
        if ((sentSpeech[w] ?? 0) >= SPEECH_PROBABILITY) {
          echoMs[isEcho ? "echo" : isCaller ? "caller" : "quiet"] += VAD_FRAME_MS;
          if (isEcho) {
            echoSentAtMs.push(from);
          }
        }
      }
      let changedFrames = 0;
      let changedCallerFrames = 0;
      const maskedCallerMs: number[] = [];
      for (let f = 0; f < result.holdMs.length; f += 1) {
        const a = mic.subarray(f * 320, (f + 1) * 320);
        const b = result.sent.subarray(f * 320, (f + 1) * 320);
        if (a.some((s, i) => s !== b[i])) {
          changedFrames += 1;
          const isLoud = Math.sqrt(a.reduce((sum, s) => sum + s * s, 0) / a.length) > 184; // -45 dBFS
          if (isLoud && overlaps(label.caller, f * 20, f * 20 + 20)) {
            changedCallerFrames += 1;
            maskedCallerMs.push(f * 20);
          }
        }
      }
      const held = result.holdMs.filter((ms) => ms > 0);
      // The latency that the caller gets: the wait of the last frame of each part of the caller.
      const endWaitMs = label.caller.map(([, to]) => result.holdMs[Math.floor(to / 20) - 1] ?? 0);
      const cost = [...result.frameCostMs].sort((a, b) => a - b);
      console.log(`RECORD ${id.slice(0, 8)} mic ${Math.round(mic.length / 16)} ms, ${replies.length} replies`);
      console.log(
        `  false stops: ${count(stopsOf.map((s) => s.falseStops))} in ${runs.length} runs: ${stopsOf.map((s) => s.falseStops.map((f) => `T${f.turnId}@${f.atMs}`).join(" ") || "-").join(" | ")}`,
      );
      console.log(
        `  real interruptions kept: ${count(stopsOf.map((s) => s.kept))} of ${real.length * runs.length} (${real.length} in each run); ms after the recorded stop: ${stopsOf.map((s) => s.kept.map((k) => `T${k.turnId}:${k.lateMs}`).join(" ") || "-").join(" | ")}`,
      );
      console.log(
        `  echo sent as speech: ${echoMs.echo} ms (in the mic: ${echoBefore} ms); caller in the echo time sent as speech: ${echoMs.caller} ms (in the mic: ${callerBefore} ms)`,
      );
      console.log(
        `  masked frames: ${changedFrames} of ${result.holdMs.length}, with a loud caller label: ${changedCallerFrames} ${JSON.stringify(maskedCallerMs)}; ` +
          `frames sent late: ${held.length}, maximum ${Math.max(0, ...held)} ms; frames not sent: ${Math.floor(mic.length / 320) - result.holdMs.length}`,
      );
      console.log(
        `  echo sent as speech at (ms): ${JSON.stringify(echoSentAtMs)}; wait at the end of each caller part (ms): ${JSON.stringify(endWaitMs)}`,
      );
      console.log(
        `  echo starts: ${result.telemetry.echoOnsetCount}, last delay ${result.telemetry.lastEchoDelayMs} ms; ` +
          `time of a frame p50 ${cost[Math.floor(cost.length * 0.5)]!.toFixed(2)} p99 ${cost[Math.floor(cost.length * 0.99)]!.toFixed(2)} max ${cost.at(-1)!.toFixed(1)} ms; replay ${((performance.now() - startedAt) / 1000).toFixed(1)} s`,
      );
    }
  } finally {
    await vite.close();
  }
}

await main();
