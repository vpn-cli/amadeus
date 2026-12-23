import { z } from "zod";
import { formatIssuePath, ScenarioIdSchema } from "../scenario.js";

/** The version of the speech set file format. A file with another version is rejected. */
export const SPEECH_SET_SCHEMA_VERSION = 1 as const;

/** The sample rate of all clips and noise files of the speech set. */
export const SPEECH_SAMPLE_RATE = 16000 as const;

const DIGITS = /^[0-9]+$/;
const MAX_SEED = 4294967295;

const DigitStringSchema = z.string().regex(DIGITS, { message: "Use digits only" });

/** A file path relative to the repo root, with `/` separators. */
const RepoPathSchema = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\\"), { message: "Use / in a path, not \\" })
  .refine((value) => !value.startsWith("/"), { message: "Use a path relative to the repo root, with no leading /" })
  .refine((value) => !/^[A-Za-z]:/.test(value), { message: "Use a path relative to the repo root, with no drive letter" })
  .refine((value) => !value.split("/").includes(".."), { message: "Use a path with no .. part" });

const WavPathSchema = RepoPathSchema.refine((value) => value.endsWith(".wav"), {
  message: "A WAV path must end in .wav",
});

const NoteSchema = z.string().trim().min(1).optional();

const SpeechClipSegmentSchema = z
  .object({
    startMs: z.number().int().min(0),
    endMs: z.number().int().min(1),
  })
  .strict()
  .refine((segment) => segment.endMs > segment.startMs, {
    path: ["endMs"],
    message: "endMs must be more than startMs",
  });

const WhiteNoiseSourceSchema = z
  .object({
    id: ScenarioIdSchema,
    kind: z.literal("white"),
    seed: z.number().int().min(0).max(MAX_SEED),
    note: NoteSchema,
  })
  .strict();

const ClipNoiseSourceSchema = z
  .object({
    id: ScenarioIdSchema,
    kind: z.literal("clip"),
    wav: WavPathSchema,
    segment: SpeechClipSegmentSchema,
    note: NoteSchema,
  })
  .strict();

const SpeechNoiseSourceSchema = z.discriminatedUnion("kind", [WhiteNoiseSourceSchema, ClipNoiseSourceSchema]);

const BenchClipSourceSchema = z
  .object({
    kind: z.literal("bench"),
    manifest: RepoPathSchema,
    index: z.number().int().min(1),
  })
  .strict();

const AudacityClipSourceSchema = z
  .object({
    kind: z.literal("audacity"),
    labels: RepoPathSchema,
    index: z.number().int().min(1),
  })
  .strict();

const SpeechClipSourceSchema = z.discriminatedUnion("kind", [BenchClipSourceSchema, AudacityClipSourceSchema]);

const SpeechClipSchema = z
  .object({
    id: ScenarioIdSchema,
    wav: WavPathSchema,
    /** The part of the file to use. No segment means the full file. */
    segment: SpeechClipSegmentSchema.optional(),
    /** The reference transcript. */
    text: z.string().trim().min(1),
    /** The order ID that the speaker says, or null. */
    orderId: DigitStringSchema.nullable(),
    speaker: z.enum(["human", "synthetic"]),
    note: NoteSchema,
    source: SpeechClipSourceSchema,
  })
  .strict();

const SpeechRoundTripEntrySchema = z
  .object({
    id: ScenarioIdSchema,
    /** The agent reply. The TTS gets its spoken form (`buildRoundTripInput`). */
    text: z.string().trim().min(1),
    /** The IDs that the spoken form speaks digit by digit. */
    knownIds: z.array(DigitStringSchema),
    orderId: DigitStringSchema.nullable(),
    note: NoteSchema,
  })
  .strict();

export const SpeechSetSchema = z
  .object({
    version: z.literal(SPEECH_SET_SCHEMA_VERSION),
    sampleRate: z.literal(SPEECH_SAMPLE_RATE),
    /** The silence before and after each clip, in ms. */
    padMs: z.number().int().min(0).max(2000),
    /** The SNR values of the noise conditions, in dB. */
    snrDb: z.array(z.number().int().min(0).max(60)).min(1),
    noise: z.array(SpeechNoiseSourceSchema),
    clips: z.array(SpeechClipSchema).min(1),
    roundTrip: z.array(SpeechRoundTripEntrySchema),
  })
  .strict()
  .superRefine((set, ctx) => {
    const firstSnr = new Map<number, number>();
    set.snrDb.forEach((snr, index) => {
      const first = firstSnr.get(snr);
      if (first === undefined) {
        firstSnr.set(snr, index);
      } else {
        ctx.addIssue({
          code: "custom",
          path: ["snrDb", index],
          message: `Duplicate SNR ${snr} (first at snrDb[${first}])`,
        });
      }
    });

    const firstId = new Map<string, string>();
    const lists = [
      ["noise", set.noise],
      ["clips", set.clips],
      ["roundTrip", set.roundTrip],
    ] as const;
    for (const [listName, rows] of lists) {
      rows.forEach((row, index) => {
        const where = `${listName}[${index}]`;
        const first = firstId.get(row.id);
        if (first === undefined) {
          firstId.set(row.id, where);
        } else {
          ctx.addIssue({
            code: "custom",
            path: [listName, index, "id"],
            message: `Duplicate id "${row.id}" (first used in ${first})`,
          });
        }
      });
    }
  });

export type SpeechSet = z.infer<typeof SpeechSetSchema>;
export type SpeechClip = z.infer<typeof SpeechClipSchema>;
export type SpeechClipSegment = z.infer<typeof SpeechClipSegmentSchema>;
export type SpeechNoiseSource = z.infer<typeof SpeechNoiseSourceSchema>;
export type SpeechRoundTripEntry = z.infer<typeof SpeechRoundTripEntrySchema>;

export type SpeechSetParseResult =
  | { readonly ok: true; readonly set: SpeechSet }
  | { readonly ok: false; readonly issues: readonly string[] };

/**
 * Validates a speech set. Each issue is one line: the path of the bad value, then the message,
 * for example `clips[0].orderId: Use digits only`.
 */
export function parseSpeechSet(input: unknown): SpeechSetParseResult {
  const result = SpeechSetSchema.safeParse(input);
  if (result.success) {
    return { ok: true, set: result.data };
  }
  return {
    ok: false,
    issues: result.error.issues.map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`),
  };
}
