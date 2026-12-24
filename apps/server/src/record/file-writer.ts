import { mkdir, open, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { WAV_HEADER_BYTES, encodePcm16WavHeader } from "@amadeus/audio";
import {
  callRecordFileNames,
  type CallRecordManifest,
  type RecordStream,
  type RecordWriter,
} from "./call-recorder.js";

/**
 * Writes the record of one call to a folder (roadmap Phase 2, call inspector):
 * `<session ID>.mic.wav` (PCM16LE mono 16 kHz), `<session ID>.agent.wav`
 * (PCM16LE mono 24 kHz) and `<session ID>.json`.
 *
 * Each WAV file starts with a header with data length 0, and `append` adds the PCM bytes
 * at the end. `finalize` writes each header again with the real data length, closes the
 * files, and then writes the JSON file (through a `.tmp` file and a rename). Thus the JSON
 * file is the last file of a record, and a record is complete when its JSON file is there.
 *
 * All file calls are async (`node:fs/promises`), so no call blocks the event loop.
 * The `CallRecorder` calls this writer from one async loop only, off the frame path.
 */

const MIC_SAMPLE_RATE = 16000;
const AGENT_SAMPLE_RATE = 24000;

export interface FileRecordWriterOptions {
  readonly dir: string;
  readonly sessionId: string;
}

interface WavTarget {
  readonly path: string;
  readonly sampleRate: number;
  /** The open file, or null before the first append and after finalize. */
  handle: FileHandle | null;
  /** The count of PCM bytes that this writer wrote to the file (after the header). */
  dataBytes: number;
}

/** Writes all bytes of `bytes` at `position`. A short write continues at the next byte. */
async function writeAt(
  handle: FileHandle,
  bytes: Uint8Array,
  position: number,
  onWritten?: (count: number) => void,
): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(
      bytes,
      offset,
      bytes.byteLength - offset,
      position + offset,
    );
    if (bytesWritten <= 0) {
      throw new Error(`File write made no progress: ${bytesWritten} bytes`);
    }
    offset += bytesWritten;
    onWritten?.(bytesWritten);
  }
}

export class FileRecordWriter implements RecordWriter {
  private readonly dir: string;
  private readonly manifestPath: string;
  private readonly targets: Record<RecordStream, WavTarget>;
  private finalized = false;

  /** F1: the constructor does no I/O. */
  constructor(options: FileRecordWriterOptions) {
    this.dir = options.dir;
    const names = callRecordFileNames(options.sessionId);
    this.manifestPath = path.join(options.dir, names.manifest);
    this.targets = {
      mic: {
        path: path.join(options.dir, names.mic),
        sampleRate: MIC_SAMPLE_RATE,
        handle: null,
        dataBytes: 0,
      },
      agent: {
        path: path.join(options.dir, names.agent),
        sampleRate: AGENT_SAMPLE_RATE,
        handle: null,
        dataBytes: 0,
      },
    };
  }

  async append(stream: RecordStream, pcm: Uint8Array): Promise<void> {
    if (this.finalized) {
      throw new Error("FileRecordWriter: append after finalize");
    }
    const target = this.targets[stream];
    const handle = await this.openTarget(target);
    await writeAt(handle, pcm, WAV_HEADER_BYTES + target.dataBytes, (count) => {
      target.dataBytes += count;
    });
  }

  async finalize(manifest: CallRecordManifest): Promise<void> {
    if (this.finalized) {
      throw new Error("FileRecordWriter: finalize called twice");
    }
    this.finalized = true;
    try {
      for (const target of [this.targets.mic, this.targets.agent]) {
        const handle = await this.openTarget(target);
        await writeAt(handle, encodePcm16WavHeader(target.dataBytes, target.sampleRate), 0);
        target.handle = null;
        await handle.close();
      }
    } finally {
      // F6: close each open handle also after an error.
      await this.closeAll();
    }

    const tmpPath = `${this.manifestPath}.tmp`;
    try {
      await writeFile(tmpPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
      await rename(tmpPath, this.manifestPath);
    } catch (err) {
      // F5: leave no .tmp file of this session.
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  /** F3: the first call makes the folder and the file with a header of data length 0. */
  private async openTarget(target: WavTarget): Promise<FileHandle> {
    if (target.handle !== null) {
      return target.handle;
    }
    await mkdir(this.dir, { recursive: true });
    const handle = await open(target.path, "w");
    try {
      await writeAt(handle, encodePcm16WavHeader(0, target.sampleRate), 0);
    } catch (err) {
      await handle.close().catch(() => undefined);
      throw err;
    }
    target.handle = handle;
    target.dataBytes = 0;
    return handle;
  }

  private async closeAll(): Promise<void> {
    for (const target of [this.targets.mic, this.targets.agent]) {
      const handle = target.handle;
      if (handle !== null) {
        target.handle = null;
        await handle.close().catch(() => undefined);
      }
    }
  }
}
