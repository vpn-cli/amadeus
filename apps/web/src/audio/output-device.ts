/** The kind of audio output. The device name stays in this file: it can hold the name of a person. */
export type OutputDeviceType = "bluetooth" | "headphones" | "display" | "speakers" | "other";

const TYPE_PATTERNS: ReadonlyArray<readonly [RegExp, OutputDeviceType]> = [
  [/bluetooth|hands-free|airpods|\bbuds\b/i, "bluetooth"],
  [/head(phone|set)|ear(phone|bud|pod)/i, "headphones"],
  [/hdmi|display ?port|display audio|monitor/i, "display"],
  [/speaker/i, "speakers"],
];

/** Gives the type of the default output, or null if the browser gives no output or no name. */
export function classifyOutputDevice(
  devices: readonly Pick<MediaDeviceInfo, "kind" | "deviceId" | "label">[],
): OutputDeviceType | null {
  const outputs = devices.filter((device) => device.kind === "audiooutput");
  const output = outputs.find((device) => device.deviceId === "default") ?? outputs[0];
  if (output === undefined || output.label === "") {
    return null;
  }
  return TYPE_PATTERNS.find(([pattern]) => pattern.test(output.label))?.[1] ?? "other";
}

/** Reads the type of the default output. It asks for no permission, and an error gives null. */
export async function readOutputDeviceType(
  mediaDevices: Pick<MediaDevices, "enumerateDevices">,
): Promise<OutputDeviceType | null> {
  try {
    return classifyOutputDevice(await mediaDevices.enumerateDevices());
  } catch {
    return null;
  }
}
