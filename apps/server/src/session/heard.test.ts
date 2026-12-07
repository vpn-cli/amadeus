import { describe, expect, it } from "vitest";
import { computeHeardPrefix, type ComputeHeardPrefixInput } from "./heard.js";
import type { SentenceRecord } from "./types.js";

const THREE_SENTENCES: readonly SentenceRecord[] = [
  { idx: 0, text: "Your order 1042 has shipped." }, // 28 chars
  { idx: 1, text: "It arrives tomorrow." }, // 20 chars
  { idx: 2, text: "Need anything else?" }, // 19 chars
];

describe("computeHeardPrefix (§7.2, N3, G5, G16, A10)", () => {
  it.each<{
    readonly name: string;
    readonly input: ComputeHeardPrefixInput;
    readonly expected: {
      readonly text: string;
      readonly ackText: string;
      readonly replyText: string;
      readonly replyPlayedMs: number;
      readonly heardEstimated: boolean;
    };
  }>([
    {
      name: "§7.2 worked example Case a (ack subtracted, sentence1AudioMs + TTS_DONE)",
      input: {
        sentences: THREE_SENTENCES,
        sentence1AudioMs: 1200,
        replyAudioMsTotal: 169_920 / 48, // 3540 ms
        playedMs: 2350,
        ackSentForTurn: true,
        ackSource: "clip",
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 28_800, // 600 ms
        msPerChar: 65,
      },
      expected: {
        text: "Your order 1042 has shipped. It...",
        ackText: "",
        replyText: "Your order 1042 has shipped. It...",
        replyPlayedMs: 1750,
        heardEstimated: false,
      },
    },
    {
      name: "§7.2 worked example Case b (sentence1AudioMs null + TTS_DONE)",
      input: {
        sentences: THREE_SENTENCES,
        sentence1AudioMs: null,
        replyAudioMsTotal: 160_800 / 48, // 3350 ms
        playedMs: 1800,
        ackSentForTurn: false,
        ackSource: null,
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "Your order 1042 has shipped. It...",
        ackText: "",
        replyText: "Your order 1042 has shipped. It...",
        replyPlayedMs: 1800,
        heardEstimated: false,
      },
    },
    {
      name: "§7.2 worked example Case c1 (TTS_DONE null, sentence1AudioMs null)",
      input: {
        sentences: [THREE_SENTENCES[0]!],
        sentence1AudioMs: null,
        replyAudioMsTotal: null,
        playedMs: 500,
        ackSentForTurn: false,
        ackSource: null,
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "Your...",
        ackText: "",
        replyText: "Your...",
        replyPlayedMs: 500,
        heardEstimated: true,
      },
    },
    {
      name: "§7.2 worked example Case c2 (TTS_DONE null, sentence1 exact + sentence2 msPerChar)",
      input: {
        sentences: THREE_SENTENCES,
        sentence1AudioMs: 1200,
        replyAudioMsTotal: null,
        playedMs: 1500,
        ackSentForTurn: false,
        ackSource: null,
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "Your order 1042 has shipped. It...",
        ackText: "",
        replyText: "Your order 1042 has shipped. It...",
        replyPlayedMs: 1500,
        heardEstimated: true,
      },
    },
    {
      name: "§7.2 ack-only interruption (playedMs <= ack_ms -> empty, not estimated)",
      input: {
        sentences: THREE_SENTENCES,
        sentence1AudioMs: 1200,
        replyAudioMsTotal: 3540,
        playedMs: 420,
        ackSentForTurn: true,
        ackSource: "clip",
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 28_800, // 600 ms
        msPerChar: 65,
      },
      expected: {
        text: "",
        ackText: "",
        replyText: "",
        replyPlayedMs: 0,
        heardEstimated: false,
      },
    },
    {
      name: "G5 exact Case c when replyPlayedMs <= sentence1AudioMs",
      input: {
        sentences: THREE_SENTENCES,
        sentence1AudioMs: 1200,
        replyAudioMsTotal: null,
        playedMs: 900,
        ackSentForTurn: false,
        ackSource: null,
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "Your order 1042 has...",
        ackText: "",
        replyText: "Your order 1042 has...",
        replyPlayedMs: 900,
        heardEstimated: false,
      },
    },
    {
      name: "G5 exact Case c at exact sentence1AudioMs boundary",
      input: {
        sentences: THREE_SENTENCES,
        sentence1AudioMs: 1200,
        replyAudioMsTotal: null,
        playedMs: 1200,
        ackSentForTurn: false,
        ackSource: null,
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "Your order 1042 has shipped.",
        ackText: "",
        replyText: "Your order 1042 has shipped.",
        replyPlayedMs: 1200,
        heardEstimated: false,
      },
    },
    {
      name: "exact sentence boundary in Case a (no trailing ellipsis)",
      input: {
        sentences: THREE_SENTENCES,
        sentence1AudioMs: 1200,
        replyAudioMsTotal: 3540,
        playedMs: 2400, // 1200 + 1200 = end of sentence 1
        ackSentForTurn: false,
        ackSource: null,
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "Your order 1042 has shipped. It arrives tomorrow.",
        ackText: "",
        replyText: "Your order 1042 has shipped. It arrives tomorrow.",
        replyPlayedMs: 2400,
        heardEstimated: false,
      },
    },
    {
      name: "full playback (no ...)",
      input: {
        sentences: THREE_SENTENCES,
        sentence1AudioMs: 1200,
        replyAudioMsTotal: 3540,
        playedMs: 3600,
        ackSentForTurn: false,
        ackSource: null,
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "Your order 1042 has shipped. It arrives tomorrow. Need anything else?",
        ackText: "",
        replyText: "Your order 1042 has shipped. It arrives tomorrow. Need anything else?",
        replyPlayedMs: 3600,
        heardEstimated: false,
      },
    },
    {
      name: "single-word cut (before first word completes -> empty)",
      input: {
        sentences: [{ idx: 0, text: "Hello" }],
        sentence1AudioMs: null,
        replyAudioMsTotal: 500,
        playedMs: 200,
        ackSentForTurn: false,
        ackSource: null,
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "",
        ackText: "",
        replyText: "",
        replyPlayedMs: 200,
        heardEstimated: false,
      },
    },
    {
      name: "playedMs 0 returns empty and heardEstimated false",
      input: {
        sentences: THREE_SENTENCES,
        sentence1AudioMs: null,
        replyAudioMsTotal: null,
        playedMs: 0,
        ackSentForTurn: false,
        ackSource: null,
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "",
        ackText: "",
        replyText: "",
        replyPlayedMs: 0,
        heardEstimated: false,
      },
    },
    {
      name: "Case a with empty trailing sentence handles tailChars === 0 without NaN",
      input: {
        sentences: [
          { idx: 0, text: "Hello there." },
          { idx: 1, text: "" },
        ],
        sentence1AudioMs: 800,
        replyAudioMsTotal: 1000,
        playedMs: 400,
        ackSentForTurn: false,
        ackSource: null,
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "Hello...",
        ackText: "",
        replyText: "Hello...",
        replyPlayedMs: 400,
        heardEstimated: false,
      },
    },
    {
      name: "Case b with empty sentences handles totalChars === 0 without NaN",
      input: {
        sentences: [{ idx: 0, text: "" }],
        sentence1AudioMs: null,
        replyAudioMsTotal: 500,
        playedMs: 250,
        ackSentForTurn: false,
        ackSource: null,
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "",
        ackText: "",
        replyText: "",
        replyPlayedMs: 250,
        heardEstimated: false,
      },
    },
    {
      name: "sub-character interrupt into first sentence yields empty cut (charCount === 0)",
      input: {
        sentences: THREE_SENTENCES,
        sentence1AudioMs: 1200,
        replyAudioMsTotal: null,
        playedMs: 10,
        ackSentForTurn: false,
        ackSource: null,
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "",
        ackText: "",
        replyText: "",
        replyPlayedMs: 10,
        heardEstimated: false,
      },
    },
    {
      name: "G16 model ack partial cut with exact ackAudioMs (does not subtract clip)",
      input: {
        sentences: [],
        sentence1AudioMs: null,
        replyAudioMsTotal: null,
        playedMs: 650,
        ackSentForTurn: true,
        ackSource: "model",
        modelAckText: "Let me check that for you.", // 26 chars
        ackAudioMs: 1300,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "Let me check...",
        ackText: "Let me check...",
        replyText: "",
        replyPlayedMs: 0,
        heardEstimated: false,
      },
    },
    {
      name: "G16 model ack full + partial reply with exact ackAudioMs and sentence1AudioMs",
      input: {
        sentences: THREE_SENTENCES,
        sentence1AudioMs: 1200,
        replyAudioMsTotal: 3540,
        playedMs: 2750, // 1000 ack + 1750 reply
        ackSentForTurn: true,
        ackSource: "model",
        modelAckText: "Let me check that for you.",
        ackAudioMs: 1000,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "Let me check that for you. Your order 1042 has shipped. It...",
        ackText: "Let me check that for you.",
        replyText: "Your order 1042 has shipped. It...",
        replyPlayedMs: 1750,
        heardEstimated: false,
      },
    },
    {
      name: "G16 model ack without ackAudioMs uses msPerChar and sets heardEstimated=true",
      input: {
        sentences: [],
        sentence1AudioMs: null,
        replyAudioMsTotal: null,
        playedMs: 700,
        ackSentForTurn: true,
        ackSource: "model",
        modelAckText: "Let me check that.", // 18 * 65 = 1170 ms -> 700/1170 -> floor(10.76) = 10 -> "Let me che" -> "Let me"
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "Let me...",
        ackText: "Let me...",
        replyText: "",
        replyPlayedMs: 0,
        heardEstimated: true,
      },
    },
    {
      name: "G16 model ack with playedMs === 0 returns empty and heardEstimated=false",
      input: {
        sentences: [],
        sentence1AudioMs: null,
        replyAudioMsTotal: null,
        playedMs: 0,
        ackSentForTurn: true,
        ackSource: "model",
        modelAckText: "Let me check that.",
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "",
        ackText: "",
        replyText: "",
        replyPlayedMs: 0,
        heardEstimated: false,
      },
    },
    {
      name: "G17 spoken-form cut inside order ID excludes ID from heard text",
      input: {
        sentences: THREE_SENTENCES,
        sentence1AudioMs: null,
        replyAudioMsTotal: null,
        playedMs: 900, // spoken "Your order 1 0 4 2 has shipped." = 31 chars -> 2015 ms -> floor(13.8) = 13 chars -> inside ID
        ackSentForTurn: false,
        ackSource: null,
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "Your order...",
        ackText: "",
        replyText: "Your order...",
        replyPlayedMs: 900,
        heardEstimated: true,
      },
    },
    {
      name: "G17 model ack with order ID spoken-form cut",
      input: {
        sentences: [],
        sentence1AudioMs: null,
        replyAudioMsTotal: null,
        playedMs: 1100, // "Checking order 1 0 4 2 now." (27 spoken chars * 65 = 1755 ms) -> floor(27*1100/1755) = 16 -> inside ID
        ackSentForTurn: true,
        ackSource: "model",
        modelAckText: "Checking order 1042 now.",
        ackAudioMs: null,
        ackClipBytes: 28_800,
        msPerChar: 65,
      },
      expected: {
        text: "Checking order...",
        ackText: "Checking order...",
        replyText: "",
        replyPlayedMs: 0,
        heardEstimated: true,
      },
    },
    {
      name: "ack 746 ms (one-moment.pcm) + reply interrupted 208 ms into reply",
      input: {
        sentences: THREE_SENTENCES,
        sentence1AudioMs: 1200,
        replyAudioMsTotal: 3540,
        playedMs: 35_816 / 48 + 208,
        ackSentForTurn: true,
        ackSource: "clip",
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 35_816,
        msPerChar: 65,
      },
      expected: {
        text: "Your...",
        ackText: "",
        replyText: "Your...",
        replyPlayedMs: 208,
        heardEstimated: false,
      },
    },
  ])("$name", ({ input, expected }) => {
    expect(computeHeardPrefix(input)).toEqual(expected);
  });
});
