import { describe, expect, it } from "vitest";
import { classifyOutputDevice, readOutputDeviceType } from "./output-device.js";

const output = (label: string, deviceId = "default") =>
  ({ kind: "audiooutput", deviceId, label }) as const;

describe("output device type", () => {
  it.each([
    ["Default - Speakers (Realtek(R) Audio)", "speakers"],
    ["Default - Headphones (Realtek(R) Audio)", "headphones"],
    ["Default - Headset (Room box Hands-Free AG Audio) (Bluetooth)", "bluetooth"],
    ["Default - Speakers (Room box) (Bluetooth)", "bluetooth"],
    ["Default - AirPods Pro", "bluetooth"],
    ["Default - DELL U2720Q (HD Audio HDMI)", "display"],
    ["Default - Line 1 (Virtual Cable)", "other"],
    ["", null],
  ] as const)("gives the type of the name %j", (label, expected) => {
    expect(classifyOutputDevice([output(label)])).toBe(expected);
  });

  it("uses the default output, then the first output, and ignores each input", () => {
    const input = { kind: "audioinput", deviceId: "default", label: "Headset (Bluetooth)" } as const;
    const speakers = output("Speakers (Realtek)", "a");
    expect(classifyOutputDevice([input, speakers, output("Default - Headphones")])).toBe("headphones");
    expect(classifyOutputDevice([input, speakers])).toBe("speakers");
    expect(classifyOutputDevice([input])).toBeNull();
  });

  it("gives null when the browser cannot give the list", async () => {
    expect(await readOutputDeviceType({ enumerateDevices: () => Promise.reject(new Error("no")) })).toBeNull();
    expect(await readOutputDeviceType({} as MediaDevices)).toBeNull();
  });
});
