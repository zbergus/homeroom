import type { Game, UiEventType } from "../types.js";

type Clock = Pick<Game, "id" | "period" | "clock_s" | "clock_running" | "clock_dir" | "status" | "intermission">;
interface Observation extends Clock {
  at: number;
}

interface Reading {
  period: number;
  clock_s: number;
}

/** "12:34" / "5:07" / "0:42.5" -> seconds. */
export function parseClock(text: string): number | undefined {
  const m = /^\s*(\d{1,3}):(\d{2})(?:\.(\d))?\s*$/.exec(text);
  if (!m || Number(m[2]) >= 60) return undefined;
  return Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3]) / 10 : 0);
}

export interface Suggestion {
  delay_s: number;
  /** Wall-clock delay before rounding/clamping. */
  measured_s: number;
  /** Sampling, clock quantization and rounding error; not a provider-latency measurement. */
  uncertainty_s: number;
  warning?: string;
}

/** Settable delay: 0..120 s in 0.5 s steps, the same grid the slider snaps to. */
export function snapDelayS(seconds: number): number {
  return Math.min(120, Math.max(0, Math.round(seconds * 2) / 2));
}

const RETENTION_MS = 150_000;
const MAX_OBSERVATIONS = 1024;
const MAX_GAP_S = 10;
const CLOCK_TOLERANCE_S = 1;
/** Stopped clocks only poison the exact integer second they stopped on, not adjacent running seconds. */
const STOPPED_TOLERANCE_S = 0.5;
/** Allow integer-second CDN Age quantization jitter on ~1 s polls without bridging real stoppages. */
const MOVEMENT_TOLERANCE_S = 1.75;
/** A running clock can dwell on one value for several polls (provider quantization): one window, not several instants. */
const MAX_MATCH_SPAN_S = 5;

function usable(o: Clock): o is Clock & { clock_s: number; clock_dir: "down" } {
  return o.status === "in" && !o.intermission && o.period >= 1
    && o.clock_s !== undefined && Number.isFinite(o.clock_s) && o.clock_s >= 0
    && o.clock_dir === "down";
}

interface Run {
  clock_s: number | undefined;
  period: number;
  first: number;
  last: number;
  running: boolean;
  usable: boolean;
  status: Game["status"];
  intermission: boolean;
}

/** Consecutive identical readings are one dwell, not several independent instants. */
function runs(history: Observation[], now: number): Run[] {
  const out: Run[] = [];
  for (const o of history) {
    if (o.at > now) continue;
    const prev = out.at(-1);
    if (prev && prev.period === o.period && prev.clock_s === o.clock_s) {
      prev.last = o.at;
      if (o.clock_running !== true || o.intermission || o.status !== "in") prev.running = false;
      if (!usable(o)) prev.usable = false;
      continue;
    }
    out.push({
      clock_s: o.clock_s, period: o.period, first: o.at, last: o.at,
      running: o.clock_running === true, usable: usable(o),
      status: o.status, intermission: o.intermission,
    });
  }
  return out;
}

/** Timestamped provider observations, never extrapolated across stoppages or missing polls. */
export class ClockHistory {
  private readonly games = new Map<string, Observation[]>();

  delete(gameId: string): void {
    this.games.delete(gameId);
  }

  record(game: Clock, now: number): void {
    if (!Number.isFinite(now)) return;
    this.prune(now);
    const history = this.games.get(game.id) ?? [];
    const last = history.at(-1);
    if (last && now < last.at) return;
    const observation: Observation = {
      id: game.id, period: game.period, clock_s: game.clock_s, clock_dir: game.clock_dir,
      clock_running: game.clock_running, status: game.status, intermission: game.intermission, at: now,
    };
    if (last?.at === now) history[history.length - 1] = observation;
    else history.push(observation);
    if (history.length > MAX_OBSERVATIONS) history.splice(0, history.length - MAX_OBSERVATIONS);
    this.games.set(game.id, history);
  }

  suggest(gameId: string, tv: Reading, now: number): Suggestion | undefined {
    if (!Number.isFinite(now) || !Number.isInteger(tv.period) || tv.period < 1 || !Number.isFinite(tv.clock_s) || tv.clock_s < 0) return undefined;
    this.prune(now);
    const history = this.games.get(gameId) ?? [];
    const grouped = runs(history, now);
    let earliest = Infinity;
    let latest = -Infinity;
    let sampling = 0;
    let runningMatch = false;
    const match = (from: number, to: number) => {
      earliest = Math.min(earliest, from);
      latest = Math.max(latest, to);
    };
    // A stopped/uncertain reading at the TV's clock has unknown duration: no unique instant can be recovered.
    for (const r of grouped) {
      if (r.period !== tv.period || r.status !== "in" || r.clock_s === undefined) continue;
      const diff = Math.abs(r.clock_s - tv.clock_s);
      if (r.intermission || !r.running) {
        if (diff < STOPPED_TOLERANCE_S) return undefined;
        continue;
      }
      if (diff <= CLOCK_TOLERANCE_S) match(r.first, r.last);
    }
    // Match distinct clock values: a provider that quantizes into multi-second steps must not
    // be mistaken for a stopped clock or a polling gap.
    for (let i = 1; i < grouped.length; i++) {
      const a = grouped[i - 1]!;
      const b = grouped[i]!;
      if (a.period !== b.period || a.period !== tv.period || !a.usable || !b.usable || !a.running || !b.running) continue;
      if (a.clock_s === undefined || b.clock_s === undefined || a.clock_s === b.clock_s) continue;
      const gap = (b.first - a.first) / 1000;
      const movement = a.clock_s - b.clock_s;
      if (gap <= 0 || gap > MAX_GAP_S || movement <= 0 || Math.abs(movement - gap) > MOVEMENT_TOLERANCE_S) continue;
      const target = a.clock_s - tv.clock_s;
      const from = Math.max(0, (target - CLOCK_TOLERANCE_S) / movement);
      const to = Math.min(1, (target + CLOCK_TOLERANCE_S) / movement);
      if (from > to) continue;
      match(a.first + from * gap * 1000, a.first + to * gap * 1000);
      sampling = Math.max(sampling, gap / 2);
      runningMatch = true;
    }
    if (!runningMatch || (latest - earliest) / 1000 > MAX_MATCH_SPAN_S) return undefined;
    const measured = (now - (earliest + latest) / 2) / 1000;
    const suggestion: Suggestion = {
      delay_s: snapDelayS(measured),
      measured_s: measured,
      uncertainty_s: Math.ceil(Math.max((latest - earliest) / 2000, sampling + CLOCK_TOLERANCE_S + 0.25) * 2) / 2,
    };
    if (measured > 120) suggestion.warning = "Measured delay is over 120 s; the maximum is 120 s. Check the period and clock you typed.";
    return suggestion;
  }

  private prune(now: number): void {
    for (const [id, history] of this.games) {
      const first = history.findIndex((o) => o.at >= now - RETENTION_MS);
      if (first === -1) this.games.delete(id);
      else if (first > 0) history.splice(0, first);
    }
  }
}

/**
 * A scheduled moment the viewer is meant to see: the release instant of a queued or delivered event.
 * Delivered ones come from the dispatcher log, queued ones from the pending-events table, so a tap can
 * be matched whether we already fired or are still inside the delay window.
 */
export interface Anchor {
  event_id: string;
  game_id: string;
  type: UiEventType;
  /** when the viewer should see it (release instant, epoch ms) */
  at: number;
  /** the delay that produced `at`; the current setting may have changed since, and must not skew the math */
  delay_s: number;
  label?: string | undefined;
  manual: boolean;
}

/** Events whose on-screen moment is unmistakable, so a single tap can place it. */
export const TAP_EVENT_TYPES: ReadonlySet<UiEventType> = new Set<UiEventType>(["goal", "game_start", "period_end", "game_end"]);

/** A tap within a few seconds of the moment is useful; further out it is a mis-tap or a different event. */
export const MAX_TAP_OFFSET_MS = 20_000;
/** Reaction time plus the click itself: the best a tap can resolve. */
const TAP_LATENCY_S = 1;
/** Anchors older than this are useless, so the consumed set can forget them. */
const USED_RETENTION_MS = 10 * 60_000;

export interface TapSuggestion extends Suggestion {
  anchor: Anchor;
  /** tap minus release: positive means we fired before the TV showed it, negative means after */
  offset_s: number;
}

/**
 * Calibrates from "I just saw it on TV" instead of a running clock. A goal stops the clock, which is
 * exactly when the clock-matching calibration has nothing to match; but we know the release instant we
 * scheduled, and the viewer's tap is the moment it really appeared, so the residual is the correction.
 * The delay we measure is relative to our own detection (see ClockHistory), so no provider-lag term is
 * needed, and it starts from the delay that anchor was actually scheduled with, not the setting now.
 * One anchor is consumed per tap: a double tap must not double the correction.
 */
export class TapCalibrator {
  private readonly used = new Map<string, number>();

  /** The anchor a tap now would be matched to, without consuming it (for the UI's readiness probe). */
  available(anchors: readonly Anchor[], at: number): Anchor | undefined {
    return nearest(this.usable(anchors, at), at);
  }

  /** `preferId` pins the anchor the user actually tapped against, so a later event cannot steal the tap. */
  suggest(anchors: readonly Anchor[], tappedAt: number, preferId?: string | undefined): TapSuggestion | undefined {
    if (!Number.isFinite(tappedAt)) return undefined;
    const pool = this.usable(anchors, tappedAt);
    const anchor = preferId !== undefined ? pool.find((a) => a.event_id === preferId) : nearest(pool, tappedAt);
    if (!anchor || !Number.isFinite(anchor.delay_s) || anchor.delay_s < 0) return undefined;
    this.used.set(anchor.event_id, tappedAt);
    const offset = (tappedAt - anchor.at) / 1000;
    const measured = anchor.delay_s + offset;
    const suggestion: TapSuggestion = {
      delay_s: snapDelayS(measured),
      measured_s: measured,
      uncertainty_s: TAP_LATENCY_S,
      anchor,
      offset_s: Math.round(offset * 10) / 10,
    };
    if (measured > 120) suggestion.warning = "That would need more than the 120 s maximum: check that you tapped the moment you saw on TV.";
    else if (measured < 0) suggestion.warning = "That tap puts your TV ahead of us, so the delay is held at 0 s. Check that you tapped the same moment we showed.";
    return suggestion;
  }

  private usable(anchors: readonly Anchor[], at: number): Anchor[] {
    this.prune(at);
    return anchors.filter((a) => !a.manual && TAP_EVENT_TYPES.has(a.type) && !this.used.has(a.event_id) && Math.abs(a.at - at) <= MAX_TAP_OFFSET_MS);
  }

  private prune(at: number): void {
    for (const [id, usedAt] of this.used) if (at - usedAt > USED_RETENTION_MS) this.used.delete(id);
  }
}

function nearest(anchors: readonly Anchor[], at: number): Anchor | undefined {
  let best: Anchor | undefined;
  for (const a of anchors) if (!best || Math.abs(a.at - at) < Math.abs(best.at - at)) best = a;
  return best;
}
