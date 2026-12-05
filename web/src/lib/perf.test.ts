import { describe, expect, it } from "vitest";
import { blurOff } from "./perf";

describe("blurOff", () => {
  it("is off unless asked for", () => {
    expect(blurOff("")).toBe(false);
    expect(blurOff("?game=auto&mock=1")).toBe(false);
    expect(blurOff("?blur=")).toBe(false);
    expect(blurOff("?blur=1")).toBe(false);
    expect(blurOff("?blur=yes")).toBe(false);
  });

  it("accepts 0, off and false, case-insensitive and trimmed", () => {
    expect(blurOff("?blur=0")).toBe(true);
    expect(blurOff("?blur=off")).toBe(true);
    expect(blurOff("?blur=FALSE")).toBe(true);
    expect(blurOff("?blur=%20Off%20")).toBe(true);
    expect(blurOff("?game=auto&blur=0")).toBe(true);
  });
});
