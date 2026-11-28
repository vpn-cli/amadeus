import { Buffer } from "node:buffer";
import type { RawData } from "ws";

/**
 * Converts a ws RawData payload into a Uint8Array without copying Buffer slabs.
 */
export function rawDataToUint8Array(data: RawData): Uint8Array {
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * Decodes a ws RawData text frame payload as UTF-8.
 */
export function rawDataToUtf8(data: RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return data.toString("utf8");
}
