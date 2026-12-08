import { describe, expect, it } from "vitest";
import { type Anchor, ClockHistory, parseClock, TapCalibrator } from "../src/engine/calibrate.js";
import type { Game } from "../src/types.js";

type Clock = Parameters<ClockHistory["record"]>[0];
const clock = (clock_s: number, over: Partial<Game> = {}): Clock => ({
  id: "nhl:7", period: 2, clock_s, clock_running: true, clock_dir: "down",
  status: "in", intermission: false, ...over,
});
const reading = (clock_s: number, period = 2) => ({ period, clock_s });

describe("calibration", () => {
  it("parses valid TV clock text and rejects invalid seconds", () => {
    expect(parseClock("12:34")).toBe(754);
    expect(parseClock(" 0:42.5 ")).toBe(42.5);
    expect(parseClock("5:07")).toBe(307);
    expect(parseClock("105:59")).toBe(6359);
    for (const text of ["abc", "12:7", "1:60", "12:99.5", "-1:20", "1:23.45"]) expect(parseClock(text)).toBeUndefined();
  });

  it("measures a real 36 second delay across a whistle, long stoppage and restart", () => {
    const history = new ClockHistory();
    for (const [at, value] of [[0, 800], [4, 796], [8, 792]] as const) {
      history.record(clock(value), at * 1000);
    }
    for (const at of [10, 14, 20, 30, 40]) history.record(clock(790, { clock_running: false }), at * 1000);
    for (const [at, value] of [[44, 786], [48, 782], [52, 778]] as const) history.record(clock(value), at * 1000);
    // The live clock is stopped, but the TV is still ticking before the whistle.
    expect(history.suggest("nhl:7", reading(794), 42_000)?.measured_s).toBe(36);
    // The same offset remains correct after play resumes.
    expect(history.suggest("nhl:7", reading(782), 84_000)?.delay_s).toBe(36);
    expect(history.suggest("nhl:7", reading(790), 84_000)).toBeUndefined();
  });

  it("interpolates only short, confirmed running observations and reports sampling uncertainty", () => {
    const history = new ClockHistory();
    history.record(clock(800), 0);
    history.record(clock(796), 4000);
    const suggestion = history.suggest("nhl:7", reading(798), 38_000);
    expect(suggestion?.delay_s).toBe(36);
    expect(suggestion?.uncertainty_s).toBeGreaterThanOrEqual(3);
    expect(suggestion?.warning).toBeUndefined();
  });

  it("matches the historical period rather than the current period", () => {
    const history = new ClockHistory();
    history.record(clock(1200, { period: 1 }), 0);
    history.record(clock(1196, { period: 1 }), 4000);
    history.record(clock(1200, { period: 2 }), 10_000);
    expect(history.suggest("nhl:7", reading(1198, 1), 38_000)?.delay_s).toBe(36);
    expect(history.suggest("nhl:7", reading(1198, 2), 38_000)).toBeUndefined();
  });

  it("rejects missing, insufficient, future and unmatched history instead of subtracting clocks", () => {
    const history = new ClockHistory();
    expect(history.suggest("nhl:7", reading(798), 38_000)).toBeUndefined();
    history.record(clock(800), 0);
    expect(history.suggest("nhl:7", reading(800), 38_000)).toBeUndefined();
    history.record(clock(796), 4000);
    expect(history.suggest("nhl:other", reading(798), 38_000)).toBeUndefined();
    expect(history.suggest("nhl:7", reading(700), 38_000)).toBeUndefined();
    expect(history.suggest("nhl:7", reading(798), 1000)).toBeUndefined();
    expect(history.suggest("nhl:7", reading(Number.NaN), 38_000)).toBeUndefined();
  });

  it.each([
    ["long gap", 11, clock(789)],
    ["provider jump", 4, clock(700)],
    ["wrong direction", 4, clock(804)],
    ["period change", 4, clock(796, { period: 3 })],
    ["stopped", 4, clock(796, { clock_running: false })],
    ["unknown running", 4, clock(796, { clock_running: undefined })],
    ["intermission", 4, clock(796, { intermission: true })],
    ["postgame", 4, clock(796, { status: "post" })],
  ])("does not bridge a %s", (_label, seconds, next) => {
    const history = new ClockHistory();
    history.record(clock(800), 0);
    history.record(next, seconds * 1000);
    expect(history.suggest("nhl:7", reading(798), 38_000)).toBeUndefined();
  });

  it("retains missing-clock observations as interpolation barriers", () => {
    const history = new ClockHistory();
    history.record(clock(800), 0);
    history.record(clock(798, { clock_s: undefined }), 2000);
    history.record(clock(796), 4000);
    expect(history.suggest("nhl:7", reading(798), 38_000)).toBeUndefined();
  });

  it("rejects repeated stopped readings even if a running segment also matches", () => {
    const history = new ClockHistory();
    history.record(clock(802), 0);
    history.record(clock(798), 4000);
    history.record(clock(798, { clock_running: false }), 5000);
    history.record(clock(798, { clock_running: false }), 30_000);
    expect(history.suggest("nhl:7", reading(798), 40_000)).toBeUndefined();
  });

  it.each([
    { clock_running: false },
    { clock_running: undefined },
    { intermission: true },
  ])("rejects even a single matching stopped or uncertain observation: %j", (over) => {
    const history = new ClockHistory();
    history.record(clock(802), 0);
    history.record(clock(798), 4000);
    history.record(clock(798, over), 5000);
    expect(history.suggest("nhl:7", reading(798), 40_000)).toBeUndefined();
  });

  it("treats an intermission's repeated clock as ambiguous, not a unique period-end instant", () => {
    const history = new ClockHistory();
    history.record(clock(4), 0);
    history.record(clock(0), 4000);
    history.record(clock(0, { intermission: true, clock_running: false }), 20_000);
    expect(history.suggest("nhl:7", reading(0), 40_000)).toBeUndefined();
  });

  it("rejects separate matching instants after a clock correction", () => {
    const history = new ClockHistory();
    for (const [at, value] of [[0, 800], [4, 796], [10, 800], [14, 796]] as const) history.record(clock(value), at * 1000);
    expect(history.suggest("nhl:7", reading(798), 40_000)).toBeUndefined();
  });

  it("accepts normal one-second quantization without accepting long plateaus", () => {
    const history = new ClockHistory();
    for (let i = 0; i <= 20; i++) history.record(clock(800 - Math.floor(i / 2)), i * 500);
    const suggestion = history.suggest("nhl:7", reading(795), 41_250);
    expect(suggestion?.delay_s).toBe(36);
    expect(suggestion?.uncertainty_s).toBeGreaterThanOrEqual(1);
    for (let i = 21; i <= 30; i++) history.record(clock(790), i * 500);
    expect(history.suggest("nhl:7", reading(790), 41_250)).toBeUndefined();
  });

  it("does not treat a quantized running clock as several distinct instants", () => {
    const history = new ClockHistory();
    // Provider clock steps 3 s while we poll every 2.5 s: the same value is seen twice in a row.
    for (let i = 0; i <= 48; i++) {
      const at = i * 2500;
      history.record(clock(1200 - Math.floor(at / 3000) * 3), at);
    }
    const tv = 1200 - Math.floor((120_000 - 30_000) / 3000) * 3;
    const suggestion = history.suggest("nhl:7", reading(tv), 120_000);
    expect(suggestion?.delay_s).toBeGreaterThanOrEqual(28);
    expect(suggestion?.delay_s).toBeLessThanOrEqual(31);
  });

  it("interpolates a provider clock that steps further than the poll interval", () => {
    const history = new ClockHistory();
    // 5 s clock steps sampled every 2.5 s used to be rejected as a provider jump.
    for (let i = 0; i <= 48; i++) {
      const at = i * 2500;
      history.record(clock(1200 - Math.floor(at / 5000) * 5), at);
    }
    const tv = 1200 - Math.floor((120_000 - 30_000) / 5000) * 5;
    const suggestion = history.suggest("nhl:7", reading(tv), 120_000);
    expect(suggestion?.delay_s).toBeGreaterThanOrEqual(28);
    expect(suggestion?.delay_s).toBeLessThanOrEqual(32);
    expect(suggestion!.uncertainty_s).toBeGreaterThanOrEqual(3);
  });

  it("keeps half-second steps, clamps over 120 seconds with a warning, and expires old history", () => {
    const history = new ClockHistory();
    history.record(clock(800), 0);
    history.record(clock(796), 4000);
    const rounded = history.suggest("nhl:7", reading(798), 38_300);
    expect(rounded?.measured_s).toBeCloseTo(36.3);
    expect(rounded?.delay_s).toBe(36.5);
    const capped = history.suggest("nhl:7", reading(798), 132_000);
    expect(capped?.delay_s).toBe(120);
    expect(capped?.warning).toMatch(/over 120/);
    expect(history.suggest("nhl:7", reading(798), 155_000)).toBeUndefined();
  });

  it("copies observations and ignores out-of-order timestamps", () => {
    const history = new ClockHistory();
    const first = clock(800);
    history.record(first, 0);
    first.clock_s = 700;
    history.record(clock(796), 4000);
    history.record(clock(100), 1000);
    expect(history.suggest("nhl:7", reading(798), 38_000)?.delay_s).toBe(36);
    history.delete("nhl:7");
    expect(history.suggest("nhl:7", reading(798), 38_000)).toBeUndefined();
  });

  it("does not let an adjacent stopped clock poison a running second", () => {
    const history = new ClockHistory();
    history.record(clock(1077), 0);
    history.record(clock(1075), 2000);
    history.record(clock(1074, { clock_running: false }), 3000);
    history.record(clock(1074, { clock_running: false }), 25_000);
    expect(history.suggest("nhl:7", reading(1075), 32_000)?.delay_s).toBe(30.5);
    expect(history.suggest("nhl:7", reading(1074), 32_000)).toBeUndefined();
  });

  it("tolerates integer-second Age quantization jitter on fast polls", () => {
    const history = new ClockHistory();
    history.record(clock(957), 0);
    history.record(clock(955), 950);
    history.record(clock(954), 1950);
    const suggestion = history.suggest("nhl:7", reading(956), 30_450);
    expect(suggestion?.delay_s).toBe(30);
  });
});

describe("tap calibration", () => {
  const anchor = (over: Partial<Anchor> = {}): Anchor => ({
    event_id: "ev1", game_id: "nhl:7", type: "goal", at: 100_000, delay_s: 30, label: "Goal", manual: false, ...over,
  });

  it("adds how late the TV showed it to the delay that scheduled the moment", () => {
    const suggestion = new TapCalibrator().suggest([anchor()], 105_000);
    expect(suggestion?.offset_s).toBe(5);
    expect(suggestion?.measured_s).toBe(35);
    expect(suggestion?.delay_s).toBe(35);
    expect(suggestion?.uncertainty_s).toBe(1);
    expect(suggestion?.warning).toBeUndefined();
    expect(suggestion?.anchor.event_id).toBe("ev1");
  });

  it("subtracts when we would have fired after the TV showed it", () => {
    const suggestion = new TapCalibrator().suggest([anchor({ event_id: "ev2", at: 110_000 })], 104_000);
    expect(suggestion?.offset_s).toBe(-6);
    expect(suggestion?.delay_s).toBe(24);
  });

  it("starts from the delay that anchor was scheduled with, not the setting now", () => {
    // the slider may have moved while this goal sat in the delay window; its own 12 s is the base
    const suggestion = new TapCalibrator().suggest([anchor({ delay_s: 12 })], 113_000);
    expect(suggestion?.offset_s).toBe(13);
    expect(suggestion?.delay_s).toBe(25);
  });

  it("matches the nearest moment and ignores manual, informational and distant ones", () => {
    const suggestion = new TapCalibrator().suggest(
      [
        anchor({ event_id: "goal", at: 100_000 }),
        anchor({ event_id: "manual", at: 104_000, manual: true }),
        anchor({ event_id: "pp", at: 105_000, type: "powerplay" }),
        anchor({ event_id: "old", at: 60_000 }),
        anchor({ event_id: "next", at: 120_000 }),
      ],
      105_000,
    );
    expect(suggestion?.anchor.event_id).toBe("goal");
    expect(suggestion?.delay_s).toBe(35);
  });

  it("refuses a tap more than 20 seconds away from the moment", () => {
    const calibrator = new TapCalibrator();
    expect(calibrator.suggest([anchor()], 120_500)).toBeUndefined();
    expect(calibrator.suggest([anchor({ event_id: "b" })], 120_000)?.delay_s).toBe(50);
  });

  it("consumes a moment once, so a double tap cannot double the correction", () => {
    const calibrator = new TapCalibrator();
    const anchors = [anchor()];
    expect(calibrator.suggest(anchors, 105_000)?.delay_s).toBe(35);
    expect(calibrator.suggest(anchors, 105_500)).toBeUndefined();
    expect(calibrator.available(anchors, 106_000)).toBeUndefined();
  });

  it("pins the moment the button named, so a later goal cannot steal the tap", () => {
    const calibrator = new TapCalibrator();
    const anchors = [anchor({ event_id: "goal1", at: 100_000 }), anchor({ event_id: "goal2", at: 114_000 })];
    const suggestion = calibrator.suggest(anchors, 115_000, "goal1");
    expect(suggestion?.anchor.event_id).toBe("goal1");
    expect(suggestion?.delay_s).toBe(45);
    expect(calibrator.suggest(anchors, 115_500, "not-a-moment")).toBeUndefined();
  });

  it("does not consume a moment when the UI just asks whether one is ready", () => {
    const calibrator = new TapCalibrator();
    const anchors = [anchor()];
    expect(calibrator.available(anchors, 101_000)?.event_id).toBe("ev1");
    expect(calibrator.suggest(anchors, 101_000)?.delay_s).toBe(31);
  });

  it("snaps to the settable grid, clamps to the range and explains instead of returning an impossible delay", () => {
    const calibrator = new TapCalibrator();
    const snapped = calibrator.suggest([anchor({ event_id: "s" })], 105_300);
    expect(snapped?.measured_s).toBeCloseTo(35.3);
    expect(snapped?.delay_s).toBe(35.5);
    const capped = calibrator.suggest([anchor({ event_id: "cap", delay_s: 110 })], 115_000);
    expect(capped?.delay_s).toBe(120);
    expect(capped?.warning).toMatch(/120/);
    const ahead = calibrator.suggest([anchor({ event_id: "ahead", delay_s: 0 })], 98_000);
    expect(ahead?.delay_s).toBe(0);
    expect(ahead?.warning).toMatch(/ahead/);
  });

  it("rejects nonsensical numbers", () => {
    const calibrator = new TapCalibrator();
    expect(calibrator.suggest([anchor()], Number.NaN)).toBeUndefined();
    expect(calibrator.suggest([anchor({ delay_s: Number.NaN })], 103_000)).toBeUndefined();
    expect(calibrator.suggest([anchor({ delay_s: -1 })], 103_000)).toBeUndefined();
    expect(calibrator.suggest([], 103_000)).toBeUndefined();
  });
});
