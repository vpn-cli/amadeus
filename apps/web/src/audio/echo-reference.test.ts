import { describe, expect, it } from "vitest";
import { BoxDecimator, SampleHistory } from "./echo-reference.js";

describe("BoxDecimator", () => {
  it("gives the mean of each group and keeps an incomplete group for the next call", () => {
    const decimator = new BoxDecimator(4);
    expect(decimator.process([1, 2, 3, 4, 10, 20])).toEqual([2.5]);
    expect(decimator.process([30, 40, 8])).toEqual([25]);
    expect(decimator.process([8, 8])).toEqual([]);
    expect(decimator.process([8])).toEqual([8]);
  });

  it("rejects a factor that is not an integer of 1 or more", () => {
    expect(() => new BoxDecimator(0)).toThrow(RangeError);
    expect(() => new BoxDecimator(1.5)).toThrow(RangeError);
  });
});

describe("SampleHistory", () => {
  it("starts with zeros and gives the last samples, the oldest first", () => {
    const history = new SampleHistory(5);
    history.push([1, 2, 3]);
    expect([...history.tail(5)]).toEqual([0, 0, 1, 2, 3]);
    history.push([4, 5, 6, 7]);
    expect([...history.tail(5)]).toEqual([3, 4, 5, 6, 7]);
    expect([...history.tail(2)]).toEqual([6, 7]);
  });

  it("keeps the last samples of a push that is longer than the capacity", () => {
    const history = new SampleHistory(3);
    history.push([1, 2, 3, 4, 5]);
    expect([...history.tail(3)]).toEqual([3, 4, 5]);
  });

  it("rejects a tail that is longer than the capacity", () => {
    expect(() => new SampleHistory(3).tail(4)).toThrow(RangeError);
  });
});
