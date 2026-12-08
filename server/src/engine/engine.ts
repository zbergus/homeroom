import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isShootout, leagueById, periodLabel } from "../leagues.js";
import { fetchSummary, type Summary } from "../providers/espn.js";
import { buildInsight } from "../providers/insight.js";
import { fetchGameBoxscore } from "../providers/playerBoxscore.js";
import type { NhlGame } from "../providers/nhl.js";
import { MEDIA_DIR, type Store } from "../store.js";
import type { EventPayload, Game, HockeyBoxscore, Insight, Rgb, ScoringPlay, Settings, Team, UiEventType } from "../types.js";
import { DelayBuffer } from "./delay.js";
import { ClockHistory, type Anchor } from "./calibrate.js";
import { diffGame, type Detected } from "./diff.js";
import {
  buildSimGame,
  idleSimulationState,
  SIM_GAME_ID,
  SIM_MAX_MS,
  SIM_STEP_MS,
  SIM_STEPS,
  type SimulationState,
  type SimStep,
} from "./simulation.js";
import { naturalText, scoringLabel } from "./text.js";
import { createLogger } from "../logger.js";

const log = createLogger("engine");
import { MANUAL_SPECS } from "./triggers.js";
import { errMsg } from "../security.js";

type Out = { kind: "game"; game: Game } | { kind: "event"; payload: EventPayload };

const NHL_AUTHORITY_MS = 10_000;
/** `Age` headers are whole seconds; allow a second of noise before treating a payload as an older generation. */
const CLOCK_GEN_TOLERANCE_MS = 1500;
const FLAP_WINDOW_MS = 120_000;
const OVERTURN_WINDOW_MS = 5 * 60_000;
const OVERTURN_CONFIRM_MS = 20_000;
const POWERPLAY_REPEAT_MS = 20_000;
/** a restored `shown` snapshot older than this is dropped (the game state it shows would be misleading) */
const SHOWN_MAX_AGE_MS = 10 * 60_000;
const SHOWN_PERSIST_EVERY_MS = 5_000;

/** every event type that has a built payload (goal_overturned is built separately) */
type BuildType = Exclude<UiEventType, "goal_overturned">;
const WHITE: Rgb = { r: 255, g: 255, b: 255 };

interface EngineEvents {
  event: [EventPayload];
  game: [Game];
  /** viewers should replace their game map (used when simulation stops) */
  refresh: [];
}

export class Engine extends EventEmitter<EngineEvents> {
  /** raw, real-time state */
  readonly games = new Map<string, Game>();
  /** what viewers are allowed to see (post delay) */
  readonly shown = new Map<string, Game>();
  readonly clockHistory = new ClockHistory();

  private buffer: DelayBuffer<Out>;
  private chains = new Map<string, Promise<void>>();
  private nhlSeen = new Map<string, number>();
  /** newest provider generation (`game|authority` -> payload generation time) already applied to the clock */
  private clockGen = new Map<string, number>();
  /** Score drops and the goal ids that disappeared with them, so a rebound with a new id is not mistaken for a flap. */
  private lastDecrease = new Map<string, { home: number; away: number; at: number; keys: Set<string> }>();
  private settingsCache?: Settings | undefined;
  private synced?: Set<string> | undefined;
  private favs?: Set<string> | undefined;
  private updatedAt = new Map<string, number>();
  private ppLast = new Map<string, number>();
  private goalTimes = new Map<string, { abbr: string; at: number }[]>();
  private overrides = new Map<string, Partial<Team["options"]>>();
  private shownSaved = new Map<string, { at: number; status: string }>();
  private restoredAt = new Map<string, number>();
  private restoreGraceMs: number;
  private boxscoreCache = new Map<string, { boxscore: HockeyBoxscore; fetched_at: number }>();
  private sim: SimulationState = idleSimulationState();
  private simTimers: ReturnType<typeof setTimeout>[] = [];
  private simStepMs: number;
  private simMaxMs: number;

  /** the poller listens here to track provider health (enrichment calls swallow their own errors) */
  providerReport: (id: string, ok: boolean, err?: unknown) => void = () => {};

  private fetchSummary: typeof fetchSummary;
  private buildInsight: (g: Game) => Promise<Insight | undefined>;
  private retryMs: number;

  constructor(
    readonly store: Store,
    private now: () => number = () => Date.now(),
    deps: {
      fetchSummary?: typeof fetchSummary | undefined;
      buildInsight?: (g: Game) => Promise<Insight | undefined>;
      retryMs?: number | undefined;
      restoreGraceMs?: number | undefined;
      simStepMs?: number | undefined;
      simMaxMs?: number | undefined;
    } = {},
  ) {
    super();
    this.fetchSummary = deps.fetchSummary ?? fetchSummary;
    this.buildInsight = deps.buildInsight ?? ((g) => buildInsight(g));
    this.retryMs = deps.retryMs ?? 1500;
    this.restoreGraceMs = deps.restoreGraceMs ?? 10_000;
    this.simStepMs = deps.simStepMs ?? SIM_STEP_MS;
    this.simMaxMs = deps.simMaxMs ?? SIM_MAX_MS;
    this.buffer = new DelayBuffer<Out>((o) => this.release(o), now);
  }

  /** Stop timers without touching persisted state (process shutdown; tests simulate a crash with it). */
  stop(): void {
    this.clearSimTimers();
    this.sim = idleSimulationState();
    this.buffer.clear();
  }

  // ---- config caches -------------------------------------------------------------------------
  get settings(): Settings {
    return (this.settingsCache ??= this.store.getSettings());
  }
  invalidateSettings(): void {
    this.settingsCache = undefined;
  }
  invalidateSync(): void {
    this.synced = undefined;
    this.favs = undefined;
  }
  /** favourites as "league:ABBR" */
  favoriteSet(): Set<string> {
    return (this.favs ??= new Set(this.store.getFavorites().map((f) => `${f.league}:${f.abbr.toUpperCase()}`)));
  }
  invalidateOverrides(): void {
    this.overrides.clear();
  }
  /** A game is synced if the user ticked it, or (auto-sync) it contains a favourite team, unless excluded. */
  isSynced(gameId: string): boolean {
    if (this.sim.active && gameId === SIM_GAME_ID) return true;
    const s = this.settings;
    if (s.sync_excluded.includes(gameId)) return false;
    if ((this.synced ??= new Set(this.store.getSyncedGames())).has(gameId)) return true;
    if (!s.auto_sync_favorites) return false;
    const g = this.games.get(gameId);
    if (!g) return false;
    const favs = this.favoriteSet();
    return favs.has(`${g.league}:${g.home.abbr}`) || favs.has(`${g.league}:${g.away.abbr}`);
  }

  /** In-app NHL simulation (scripted synthetic game through the real alert path). Never sticky across restarts. */
  simulationStatus(): SimulationState {
    return { ...this.sim };
  }

  startSimulation(): SimulationState {
    if (this.sim.active) {
      throw Object.assign(new Error("simulation already active"), { statusCode: 409 });
    }
    this.teardownSimulation(false);
    const fav = this.store.getFavorites().find((f) => f.league === "nhl");
    const known = [...this.games.values()].find((g) => g.league === "nhl" && (g.home.abbr === fav?.abbr || g.away.abbr === fav?.abbr));
    const branded = fav
      ? {
          abbr: fav.abbr,
          name: known?.home.abbr === fav.abbr ? known.home.display_name : known?.away.abbr === fav.abbr ? known.away.display_name : undefined,
        }
      : undefined;
    const game = buildSimGame(branded);
    if (known) {
      const side = known.home.abbr === game.home.abbr ? known.home : known.away.abbr === game.home.abbr ? known.away : undefined;
      if (side?.logo) game.home.logo = side.logo;
      if (side?.options) game.home.options = structuredClone(side.options);
    }
    const started = this.now();
    this.sim = { active: true, game_id: SIM_GAME_ID, started_at: started, ends_at: started + this.simMaxMs, step_index: 0 };
    this.games.set(game.id, game);
    this.pushOut({ kind: "game", game }, 0, `sim:${game.id}:snap`);
    for (let i = 0; i < SIM_STEPS.length; i++) {
      const step = SIM_STEPS[i]!;
      const t = this.schedule(() => {
        if (!this.sim.active) return;
        this.sim = { ...this.sim, step_index: i };
        this.runSimStep(step);
      }, i * this.simStepMs);
      this.simTimers.push(t);
    }
    this.simTimers.push(this.schedule(() => {
      if (this.sim.active) this.teardownSimulation(true);
    }, this.simMaxMs));
    return this.simulationStatus();
  }

  stopSimulation(): SimulationState {
    this.teardownSimulation(true);
    return this.simulationStatus();
  }
  /** resolves by_game ?? by_league ?? global */
  delayMs(gameId: string): number {
    const s = this.settings;
    const league = gameId.split(":")[0] ?? "";
    return Math.round((s.delay_by_game[gameId] ?? s.delay_by_league[league] ?? s.delay_global_s) * 1000);
  }

  /**
   * Events still queued for release, whose `at` is the moment a viewer is meant to see them.
   * Released events live in the dispatcher log; together they let a tap be matched before or after we fire.
   */
  pendingEventAnchors(): Anchor[] {
    const out: Anchor[] = [];
    for (const row of this.store.listPending()) {
      try {
        const p = JSON.parse(row.json) as EventPayload;
        out.push({
          event_id: row.event_id, game_id: row.game_id, type: p.type, at: row.release_at,
          delay_s: Number(p.delay_s) || 0, label: p.scoring?.label ?? p.natural_text, manual: p.manual === true,
        });
      } catch {
        /* an unreadable row is dropped by restore too; one bad row must not break calibration */
      }
    }
    return out;
  }

  // ---- ingest --------------------------------------------------------------------------------
  /**
   * Feed an ESPN snapshot. `sourceFetchedAt` is when the HTTP request started: a poll that began
   * before an NHL update but finishes after it carries stale scores and must not overwrite them,
   * however long the request took. `observedAt` is when the payload was generated (request start
   * minus its CDN cache age); it anchors the clock. Both default to now for callers without timing.
   */
  ingestEspn(incoming: Game, sourceFetchedAt: number = this.now(), observedAt: number = sourceFetchedAt): void {
    const prev = this.games.get(incoming.id);
    let next: Game = { ...incoming, clock_at_ms: this.now(), authority: incoming.authority ?? "espn" };
    if (prev) {
      next = {
        ...incoming,
        clock_at_ms: this.now(),
        nhl_id: prev.nhl_id,
        goals: incoming.goals.length ? incoming.goals : prev.goals,
        stat_rows: prev.stat_rows,
        insight: prev.insight,
        situation: prev.situation,
        authority: "espn",
      };
      const nhlAt = this.nhlSeen.get(prev.id) ?? 0;
      const freshNhl = prev.authority === "nhl" && (sourceFetchedAt <= nhlAt || this.now() - nhlAt < NHL_AUTHORITY_MS);
      if (freshNhl) {
        // Authoritative feed owns the live fields; ESPN only contributes presentation data
        next = {
          ...next,
          status: prev.status,
          period: prev.period,
          period_label: prev.period_label,
          clock: prev.clock,
          clock_s: prev.clock_s,
          clock_running: prev.clock_running,
          clock_dir: prev.clock_dir,
          clock_at_ms: prev.clock_at_ms,
          intermission: prev.intermission,
          home: { ...next.home, score: prev.home.score },
          away: { ...next.away, score: prev.away.score },
          authority: "nhl",
        };
      }
    }
    // The NHL-owned clock was copied from `prev`; only an ESPN-owned clock may be age-corrected here.
    this.commit(prev, next, next.authority === "espn" ? observedAt : undefined);
  }

  /**
   * Overlay a (faster) NHL feed snapshot on top of the ESPN-derived game.
   * `observedAt` is the payload's generation time (request start minus its CDN `Age`); without it a
   * 19-second-old Cloudflare copy would be stamped as "now" and the TV clock would jump on the next poll.
   */
  ingestNhl(gameId: string, n: NhlGame, observedAt: number = this.now()): void {
    const prev = this.games.get(gameId);
    if (!prev) return;
    this.nhlSeen.set(gameId, this.now());
    const league = leagueById(prev.league);
    const abbr = (a: string) => (a === n.homeAbbr ? prev.home.abbr : a === n.awayAbbr ? prev.away.abbr : a);
    const status = n.state === "pre" ? prev.status : n.state;
    const nextPeriod = status === "pre" ? 0 : n.period;
    const nextClockS = status === "in" && !isShootout(league, n.period) ? n.clockS : undefined;
    const nextRunning = status === "in" && !isShootout(league, n.period) ? n.clockRunning : false;
    const nextIntermission = status === "in" && n.inIntermission;

    // Preserve clock anchor when clock numeric state and running status have not changed.
    // If we re-anchor to this.now() on every poll while clock_s is identical, the client's
    // interpolated countdown jumps backward repeatedly until the provider's clock_s advances.
    const clockUnchanged =
      prev.status === status &&
      prev.period === nextPeriod &&
      prev.intermission === nextIntermission &&
      prev.clock_running === nextRunning &&
      prev.clock_s === nextClockS &&
      typeof prev.clock_at_ms === "number";

    const next: Game = {
      ...prev,
      status,
      period: nextPeriod,
      period_label: status === "pre" ? "" : periodLabel(league, n.period),
      clock: status === "in" && !isShootout(league, n.period) ? n.clock : "",
      clock_s: nextClockS,
      clock_running: nextRunning,
      clock_dir: "down",
      clock_at_ms: clockUnchanged ? prev.clock_at_ms : this.now(),
      intermission: nextIntermission,
      home: { ...prev.home, score: n.homeScore },
      away: { ...prev.away, score: n.awayScore },
      goals: n.goals.length >= prev.goals.length ? n.goals.map((g) => ({ ...g, team_abbr: abbr(g.team_abbr) })) : prev.goals,
      situation: status === "in" ? (n.situation ?? prev.situation) : undefined,
      authority: "nhl",
      nhl_id: n.id,
    };
    this.commit(prev, next, observedAt);
  }

  private commit(prev: Game | undefined, incoming: Game, observedAt?: number): void {
    // work on a copy: callers (and tests) keep their own objects, and later polls must not see our edits
    const next = structuredClone(incoming);
    this.inferClock(prev, next);
    if (observedAt !== undefined) this.alignClock(prev, next, observedAt);
    if (!prev || next.clock_at_ms !== prev.clock_at_ms) this.clockHistory.record(next, next.clock_at_ms ?? this.now());
    this.updatedAt.set(next.id, this.now());
    this.applyOverrides(next);
    const league = leagueById(next.league);
    let dets = diffGame(prev, next, league.minDelta);
    if (prev) dets = this.suppressFlaps(prev, next, dets);
    if (prev) this.watchOverturn(prev, next);
    if (prev && prev.status !== "in" && next.status === "in") {
      log.info(`game live: ${next.away.abbr} @ ${next.home.abbr} (${next.league.toUpperCase()})`);
    } else if (prev && prev.status !== "post" && next.status === "post") {
      log.info(`game final: ${next.away.abbr} ${next.away.score} - ${next.home.abbr} ${next.home.score} (${next.league.toUpperCase()})`);
    }
    this.games.set(next.id, next);
    const delay = this.delayMs(next.id);
    // A synced game with events must publish its snapshot and its events as one batch: building a
    // goal event awaits the scorer feed, and releasing the score before the event would spoil it.
    if (dets.length && this.isSynced(next.id)) this.enqueue(next, dets, delay);
    else this.pushOut({ kind: "game", game: next }, delay, next.id);
  }

  /**
   * Public feeds are snapshots that can wait in a CDN cache (the NHL feed is Cloudflare with `max-age=19`).
   * Move a running clock forward by that age so the value is correct at emission, and ignore a generation
   * older than one already applied: different edges serve different copies out of order, which otherwise
   * moves the TV clock backwards for a poll and then snaps it forward again.
   */
  private alignClock(prev: Game | undefined, next: Game, observedAt: number): void {
    if (!Number.isFinite(observedAt)) return;
    const key = `${next.id}|${next.authority ?? "espn"}`;
    const last = this.clockGen.get(key);
    const changed = !prev || prev.status !== next.status || prev.period !== next.period || prev.intermission !== next.intermission;
    if (!changed && last !== undefined && observedAt < last - CLOCK_GEN_TOLERANCE_MS) {
      // Keep the clock already on screen; this older snapshot must not move it.
      next.clock = prev?.clock ?? next.clock;
      next.clock_s = prev?.clock_s;
      next.clock_running = prev?.clock_running;
      next.clock_dir = prev?.clock_dir;
      next.clock_at_ms = prev?.clock_at_ms;
      return;
    }
    this.clockGen.set(key, Math.max(last ?? 0, observedAt));
    if (next.clock_running && next.clock_s !== undefined) {
      const ageS = Math.max(0, this.now() - observedAt) / 1000;
      if (ageS > 0.05) {
        next.clock_s = Math.max(0, next.clock_s - ageS);
        next.clock_at_ms = this.now();
      }
    }
  }

  /** A score drop followed by a return with the *same goal id* is a provider flap; a new id is a real goal. */
  private suppressFlaps(prev: Game, next: Game, dets: Detected[]): Detected[] {
    if (next.home.score < prev.home.score || next.away.score < prev.away.score) {
      const nextKeys = new Set(next.goals.map((g) => g.key));
      const keys = new Set(prev.goals.map((g) => g.key).filter((k) => !nextKeys.has(k)));
      this.lastDecrease.set(next.id, { home: prev.home.score, away: prev.away.score, at: this.now(), keys });
      return dets;
    }
    const d = this.lastDecrease.get(next.id);
    if (d && this.now() - d.at < FLAP_WINDOW_MS && next.home.score === d.home && next.away.score === d.away) {
      this.lastDecrease.delete(next.id);
      // Without a provider goal id we cannot distinguish, so keep the conservative filter.
      return dets.filter((x) => x.type !== "goal" || (!!x.play?.key && !d.keys.has(x.play.key)));
    }
    return dets;
  }

  /** seconds since the live fields of this game were last refreshed from a provider */
  rawAgeS(gameId: string): number {
    return Math.max(0, (this.now() - (this.updatedAt.get(gameId) ?? this.now())) / 1000);
  }

  /** ESPN reports a clock value but not whether it is running: running = the value moved since the last poll. */
  private inferClock(prev: Game | undefined, next: Game): void {
    if (next.clock_running !== undefined || next.clock_s === undefined) return;
    next.clock_running = next.status === "in" && !next.intermission && prev?.clock_s !== undefined && Math.abs(next.clock_s - prev.clock_s) > 0.5;
  }

  /**
   * A score drop shortly after we announced a goal for that team may be a review that overturned it.
   * We cannot recall a horn already played, but we can tell the screen and HA automations (UI + REST only;
   * the integration has no handler for it). Confirmed 20 s later so a provider flap that corrects itself stays silent.
   */
  private watchOverturn(prev: Game, next: Game): void {
    if (!this.isSynced(next.id)) return;
    for (const side of ["home", "away"] as const) {
      if (next[side].score >= prev[side].score) continue;
      const abbr = next[side].abbr;
      const recent = (this.goalTimes.get(next.id) ?? []).some((g) => g.abbr === abbr && this.now() - g.at < OVERTURN_WINDOW_MS);
      if (!recent) continue;
      const lowered = next[side].score;
      const detectedAt = this.now();
      setTimeout(() => {
        const cur = this.games.get(next.id);
        if (!cur || cur[side].score > lowered) return; // came back: flap
        const team = cur[side];
        const payload = this.buildOverturned(cur, team);
        const delay = this.delayMs(next.id);
        payload.delay_s = delay / 1000;
        this.pushOut({ kind: "event", payload }, Math.max(0, delay - (this.now() - detectedAt)), next.id);
      }, OVERTURN_CONFIRM_MS).unref();
    }
  }

  private noteGoal(gameId: string, abbr: string): void {
    const list = (this.goalTimes.get(gameId) ?? []).filter((g) => this.now() - g.at < OVERTURN_WINDOW_MS);
    list.push({ abbr, at: this.now() });
    this.goalTimes.set(gameId, list);
  }

  private buildOverturned(game: Game, team: Team): EventPayload {
    const label = scoringLabel(game.sport, 1);
    const lang = this.eventLang(game, team);
    return {
      event_id: `evt_${randomUUID()}`,
      type: "goal_overturned",
      emitted_at: this.now() / 1000,
      delay_s: 0,
      league: game.league,
      sport: game.sport,
      game,
      team,
      scoring: { label, assists: [], delta: -1, home_score: game.home.score, away_score: game.away.score },
      natural_text: naturalText("goal_overturned", { game, team, label }, lang),
    };
  }

  private applyOverrides(g: Game): void {
    for (const t of [g.home, g.away]) {
      const key = `${g.league}:${t.abbr}`;
      let o = this.overrides.get(key);
      if (!o) {
        o = (this.store.getTeamOverride(g.league, t.abbr) ?? {}) as Partial<Team["options"]>;
        this.overrides.set(key, o);
      }
      t.options = { ...t.options, ...o };
    }
  }

  // ---- event building -------------------------------------------------------------------------
  private enqueue(game: Game, dets: Detected[], delay: number): void {
    const prior = this.chains.get(game.id) ?? Promise.resolve();
    const run = prior
      .then(() => this.buildAndPush(game, dets, delay))
      .catch((err) => log.error("event build failed:", err));
    this.chains.set(game.id, run);
  }

  /**
   * Builds all events first, then queues the snapshot and events at one shared release time.
   * The clock starts after enrichment, so a slow scorer feed delays the whole batch uniformly
   * instead of leaking the score early. `finally` guarantees viewers still get a snapshot if a
   * secondary provider throws while building.
   */
  private async buildAndPush(game: Game, dets: Detected[], delay: number): Promise<void> {
    const events: EventPayload[] = [];
    try {
      for (const det of dets) {
        if (det.type !== "goal" && !det.volatile) {
          const key = det.key ?? `${game.id}:${det.type}:${det.period ?? ""}`;
          if (!this.store.markEmitted(key)) continue;
        }
        if (det.type === "powerplay") {
          // the same advantage re-reported a moment later (a stoppage re-reads the situation) is not a new power play
          const k = `${game.id}:${det.team?.abbr}`;
          if (this.now() - (this.ppLast.get(k) ?? -Infinity) < POWERPLAY_REPEAT_MS) continue;
          this.ppLast.set(k, this.now());
        }
        let play = det.play;
        if (det.type === "goal" && !play?.scorer) play = (await this.findPlay(game, det)) ?? play;
        if (det.type === "period_end" || det.type === "game_end") this.refreshAfterBreak(game.id);
        // state as of detection (a second goal may already have changed the live score), plus the freshest goal list
        const snapshot: Game = { ...game, goals: this.games.get(game.id)?.goals ?? game.goals };
        const payload = this.buildEvent(det.type as BuildType, snapshot, { team: det.team, delta: det.delta, play, period: det.period });
        payload.delay_s = delay / 1000;
        if (det.type === "goal" && det.team) this.noteGoal(game.id, det.team.abbr);
        events.push(payload);
      }
    } finally {
      const releaseAt = this.now() + delay;
      const latest = this.games.get(game.id) ?? game;
      this.pushOut({ kind: "game", game: latest }, 0, game.id, releaseAt);
      for (const payload of events) this.pushOut({ kind: "event", payload }, delay, game.id, releaseAt);
    }
  }

  buildEvent(
    type: BuildType,
    game: Game,
    o: { team?: Team | undefined; delta?: number | undefined; play?: ScoringPlay | undefined; period?: number | undefined; test?: boolean | undefined } = {},
  ): EventPayload {
    const payload: EventPayload = {
      event_id: `evt_${randomUUID()}`,
      type,
      emitted_at: this.now() / 1000,
      delay_s: 0,
      league: game.league,
      sport: game.sport,
      game,
      natural_text: "",
    };
    const lang = this.eventLang(game, o.team);
    if (o.test) payload.test = true;
    if (type === "goal" && o.team) {
      const delta = o.delta ?? 1;
      const label = scoringLabel(game.sport, delta, o.play?.text, o.play?.strength);
      payload.team = o.team;
      payload.scoring = {
        label,
        scorer: o.play?.scorer,
        scorer_id: o.play?.scorer_id,
        scorer_number: o.play?.scorer_number,
        assists: o.play?.assists ?? [],
        strength: o.play?.strength,
        delta,
        home_score: game.home.score,
        away_score: game.away.score,
      };
      payload.natural_text = naturalText("goal", { game, team: o.team, label, scorer: o.play?.scorer }, lang);
      payload.goal_horn = this.hornUrl(game, o.team);
    } else if (type === "powerplay") {
      payload.team = o.team;
      payload.situation = game.situation;
      payload.natural_text = naturalText("powerplay", { game, team: o.team }, lang);
    } else if (type === "penalty") {
      payload.team = o.team;
      payload.natural_text = naturalText("penalty", { game, team: o.team }, lang);
    } else if (type === "sog") {
      payload.team = o.team;
      payload.natural_text = naturalText("sog", { game, team: o.team }, lang);
    } else {
      payload.natural_text = naturalText(type, { game, period: o.period }, lang);
      if (type === "game_end") {
        const { home, away } = game;
        payload.winner = home.score === away.score ? "tie" : home.score > away.score ? home.abbr : away.abbr;
      }
    }
    return payload;
  }

  eventLang(game: Game, team?: Team): "en" | "fr" {
    const langs = this.store.getSettings().team_languages ?? {};
    if (team) {
      const match = langs[team.abbr] ?? langs[`${game.league}:${team.abbr}`];
      if (match) return match;
    }
    const homeLang = langs[game.home.abbr] ?? langs[`${game.league}:${game.home.abbr}`];
    if (homeLang) return homeLang;
    const awayLang = langs[game.away.abbr] ?? langs[`${game.league}:${game.away.abbr}`];
    if (awayLang) return awayLang;
    if (team?.abbr === "MTL" || game.home.abbr === "MTL" || game.away.abbr === "MTL") {
      return "fr";
    }
    return "en";
  }

  private idsOf(g: Game): Record<string, string> {
    return { [g.home.id]: g.home.abbr, [g.away.id]: g.away.abbr };
  }

  /** Scorer lookup: ESPN summary lags the score by a few seconds, so retry briefly. */
  private async findPlay(game: Game, det: Detected): Promise<ScoringPlay | undefined> {
    for (let i = 0; i < 3; i++) {
      try {
        const summary = await this.fetchSummary(game.id, this.idsOf(game));
        this.providerReport("summary", true);
        const known = new Set((this.games.get(game.id)?.goals ?? []).map((g) => g.key));
        this.applySummary(game.id, summary);
        const fresh = summary.plays.filter((p) => p.team_abbr === det.team?.abbr && !known.has(p.key));
        const hit = fresh[fresh.length - 1];
        if (hit) return hit;
      } catch (err) {
        this.providerReport("summary", false, err);
      }
      await new Promise((r) => setTimeout(r, this.retryMs));
    }
    return undefined;
  }

  /** Refresh scoring plays + boxscore rows from one summary call (best effort). */
  async refreshSummary(gameId: string): Promise<void> {
    const g = this.games.get(gameId);
    if (!g) return;
    try {
      const summary = await this.fetchSummary(gameId, this.idsOf(g));
      this.providerReport("summary", true);
      this.applySummary(gameId, summary);
    } catch (err) {
      this.providerReport("summary", false, err);
    }
  }

  /** The boxscore settles a little after the horn: refresh now, then again shortly after. */
  private refreshAfterBreak(gameId: string): void {
    for (const ms of [0, 15_000, 45_000]) setTimeout(() => void this.refreshSummary(gameId), ms).unref();
  }

  private applySummary(gameId: string, s: Summary): void {
    const g = this.games.get(gameId);
    if (!g) return;
    const goals = s.plays.length >= g.goals.length ? s.plays : g.goals;
    const stat_rows = s.rows.length ? s.rows : g.stat_rows;
    const sameGoals = goals.length === g.goals.length && goals.every((p, i) => p.key === g.goals[i]?.key && p.scorer === g.goals[i]?.scorer && p.scorer_id === g.goals[i]?.scorer_id && p.scorer_number === g.goals[i]?.scorer_number);
    const sameRows = JSON.stringify(stat_rows) === JSON.stringify(g.stat_rows);
    if (sameGoals && sameRows) return; // nothing new: do not push an identical snapshot to every screen
    this.setGame({ ...g, goals, stat_rows });
  }

  /** Team form and players to watch, for the pre-game / side-panel screens. */
  async refreshInsight(gameId: string): Promise<void> {
    const g = this.games.get(gameId);
    if (!g) return;
    try {
      const insight = await this.buildInsight(g);
      this.providerReport("insight", true);
      const cur = this.games.get(gameId);
      if (insight && cur) this.setGame({ ...cur, insight });
    } catch (err) {
      this.providerReport("insight", false, err);
    }
  }

  /** Live or fallback skater/goalie boxscore for a game. */
  async getGameBoxscore(gameId: string): Promise<HockeyBoxscore | null> {
    const game = this.shown.get(gameId) ?? this.games.get(gameId);
    if (!game && gameId !== SIM_GAME_ID) return null;
    const targetGame = game ?? buildSimGame(this.store.getFavorites()[0]);

    const cached = this.boxscoreCache.get(gameId);
    const now = this.now();
    if (cached && now - cached.fetched_at < 10_000) {
      return cached.boxscore;
    }

    const boxscore = await fetchGameBoxscore(targetGame);
    if (boxscore) {
      this.boxscoreCache.set(gameId, { boxscore, fetched_at: now });
    }
    return boxscore;
  }

  /** Replace a game's stored state with an enriched copy and publish it (delayed) to viewers. */
  private setGame(next: Game): void {
    this.games.set(next.id, next);
    this.pushOut({ kind: "game", game: next }, this.delayMs(next.id), next.id);
  }

  // ---- horns ---------------------------------------------------------------------------------
  hornUrl(game: Game, team: Team): string | undefined {
    const s = this.settings;
    const base = s.public_base_url.replace(/\/$/, "");
    if (!base) return undefined;
    const favs = this.store.getFavorites().filter((f) => f.league === game.league).map((f) => f.abbr);
    const gameHasFav = [game.home.abbr, game.away.abbr].some((a) => favs.includes(a));
    if (s.horn_scope === "home" && team.abbr !== game.home.abbr) return undefined;
    if (s.horn_scope === "favorites" && gameHasFav && !favs.includes(team.abbr)) return undefined;
    const dir = path.join(MEDIA_DIR, "horns", game.league);
    for (const name of [team.abbr.toUpperCase(), "default"]) {
      if (fs.existsSync(path.join(dir, `${name}.mp3`))) return `${base}/media/horns/${game.league}/${name}.mp3`;
    }
    return undefined;
  }

  // ---- test goal -----------------------------------------------------------------------------
  /**
   * Fire a synthetic event for a trigger through the real pipeline (TV overlay, lights, horn, TTS).
   * Manual events bypass the automation gates. Default is immediate: a person pressing a button has
   * already seen the play on their screen. `apply_delay` routes it through the stream-sync buffer.
   */
  fireTrigger(opts: { trigger?: string | undefined; league?: string | undefined; team_abbr?: string | undefined; game_id?: string | undefined; apply_delay?: boolean | undefined } = {}): EventPayload {
    const raw = opts.trigger ?? "goal";
    const trigger = raw === "1st_down" ? "first_down" : raw === "3rd_down" ? "third_down" : raw;
    const spec = MANUAL_SPECS[trigger];
    if (!spec) throw new Error(`unknown trigger "${trigger}"`);
    const leagueId = opts.league ?? opts.game_id?.split(":")[0] ?? spec.league;
    const league = leagueById(leagueId);
    const abbr = opts.team_abbr?.toUpperCase();
    const known = [...this.games.values()].filter((g) => g.league === league.id);
    let game =
      (opts.game_id ? this.games.get(opts.game_id) : undefined) ??
      known.find((g) => g.home.abbr === abbr || g.away.abbr === abbr) ??
      known.find((g) => g.status === "in") ??
      known[0] ??
      this.syntheticGame(league.id, abbr);
    game = structuredClone(game);
    const side = abbr && game.away.abbr === abbr ? game.away : game.home;
    const other = side === game.home ? game.away : game.home;
    let delta: number | undefined;
    let play: ScoringPlay | undefined;
    if (spec.type === "goal") {
      delta = spec.delta ?? 1;
      side.score += delta;
      play = { key: "test", period: game.period, period_label: game.period_label, clock: game.clock, team_abbr: side.abbr, scorer: "Test Player", assists: [], strength: spec.strength, text: spec.playText, home_score: game.home.score, away_score: game.away.score };
    } else if (spec.type === "game_end" && side.score <= other.score) {
      side.score = other.score + 1; // "win" / game end: make the chosen team the winner
    }
    const payload = this.buildEvent(spec.type as BuildType, game, { team: side, delta, play, period: spec.period ?? game.period ?? 1, test: true });
    payload.manual = true;
    payload.trigger = trigger;
    const delay = opts.apply_delay ? this.delayMs(game.id) : 0;
    payload.delay_s = delay / 1000;
    this.pushOut({ kind: "event", payload }, delay, `manual:${game.id}`);
    return payload;
  }

  /** @deprecated kept for the existing /api/test/goal callers */
  fireTest(opts: { league?: string | undefined; team_abbr?: string | undefined; bypass_delay?: boolean | undefined } = {}): EventPayload {
    return this.fireTrigger({ trigger: "goal", league: opts.league, team_abbr: opts.team_abbr, apply_delay: opts.bypass_delay === false });
  }

  private schedule(fn: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    return setTimeout(fn, Math.max(0, delayMs));
  }

  private clearSimTimers(): void {
    for (const t of this.simTimers) clearTimeout(t);
    this.simTimers = [];
  }

  private teardownSimulation(emitRefresh: boolean): void {
    this.clearSimTimers();
    this.buffer.cancel(
      (o) => (o.kind === "game" ? o.game.id === SIM_GAME_ID : o.payload.game.id === SIM_GAME_ID),
      "sim:",
    );
    for (const r of this.store.listPending()) {
      if (r.game_id !== SIM_GAME_ID) continue;
      this.dropPending(r.event_id);
    }
    this.games.delete(SIM_GAME_ID);
    this.shown.delete(SIM_GAME_ID);
    this.shownSaved.delete(SIM_GAME_ID);
    try {
      this.store.deleteShown(SIM_GAME_ID);
    } catch {
      /* best effort */
    }
    this.sim = idleSimulationState();
    if (emitRefresh) this.emit("refresh");
  }

  private runSimStep(step: SimStep): void {
    const prev = this.games.get(SIM_GAME_ID);
    if (!prev) return;
    const game = structuredClone(prev);
    const league = leagueById("nhl");
    let payload: EventPayload;

    if (step.type === "game_start") {
      game.status = "in";
      game.period = 1;
      game.period_label = periodLabel(league, 1);
      game.clock = "20:00";
      game.intermission = false;
      payload = this.buildEvent("game_start", game, { test: true });
    } else if (step.type === "period_start") {
      game.status = "in";
      game.period = step.period;
      game.period_label = periodLabel(league, step.period);
      game.clock = "20:00";
      game.intermission = false;
      payload = this.buildEvent("period_start", game, { period: step.period, test: true });
    } else if (step.type === "powerplay") {
      payload = this.buildEvent("powerplay", game, { team: game.home, test: true });
    } else if (step.type === "goal") {
      const side = step.side === "home" ? game.home : game.away;
      side.score += 1;
      const play: ScoringPlay = {
        key: `sim-goal-${side.abbr}-${side.score}`,
        period: game.period,
        period_label: game.period_label,
        clock: game.clock,
        team_abbr: side.abbr,
        scorer: "Test Player",
        assists: [],
        text: "Goal",
        home_score: game.home.score,
        away_score: game.away.score,
      };
      game.goals = [...game.goals, play];
      payload = this.buildEvent("goal", game, { team: side, delta: 1, play, test: true });
    } else if (step.type === "period_end") {
      game.intermission = true;
      game.clock = "0:00";
      payload = this.buildEvent("period_end", game, { period: step.period, test: true });
    } else {
      game.status = "post";
      game.intermission = false;
      if (game.home.score === game.away.score) game.home.score += 1;
      payload = this.buildEvent("game_end", game, { test: true });
    }

    payload.manual = true;
    payload.trigger = `sim_${step.type}`;
    this.games.set(game.id, game);
    this.pushOut({ kind: "game", game }, 0, `sim:${game.id}:snap`);
    this.pushOut({ kind: "event", payload }, 0, `sim:${game.id}:${step.type}`);
  }

  private syntheticGame(leagueId: string, abbr = "HOME"): Game {
    const league = leagueById(leagueId);
    const mk = (a: string, n: string, c: Rgb): Team => ({
      id: a, abbr: a, name: n, display_name: n, logo: "", score: 0,
      options: { primary_color_rgb: c, secondary_color_rgb: WHITE, alternate_color_rgb: WHITE },
    });
    return {
      id: `${leagueId}:test`, league: leagueId, sport: league.sport, status: "in", start_time: new Date().toISOString(),
      period: 1, period_label: periodLabel(league, 1), clock: "10:00", intermission: false,
      home: mk(abbr, "Home Team", { r: 200, g: 30, b: 45 }),
      away: mk("AWAY", "Away Team", { r: 20, g: 70, b: 160 }),
      linescores: { home: [], away: [] }, stats: { home: {}, away: {} }, goals: [],
    };
  }

  // ---- delivery ------------------------------------------------------------------------------
  private release(o: Out): void {
    if (o.kind === "game") {
      this.shown.set(o.game.id, o.game);
      this.persistShown(o.game);
      this.emit("game", o.game);
    } else {
      this.dropPending(o.payload.event_id);
      log.info(`releasing event: ${o.payload.type} (${o.payload.game.away.abbr} @ ${o.payload.game.home.abbr})`);
      this.emit("event", o.payload);
    }
  }

  // ---- persistence (restart survival) --------------------------------------------------------
  // Only what a viewer could be waiting on is persisted: events still inside the delay window, and the last
  // *released* (post-delay) snapshot of each game. Raw state is never persisted: it is re-read from the providers.

  /** Every buffer push goes through here so queued events are written to SQLite until they are released. */
  private pushOut(o: Out, delayMs: number, key: string, at?: number): number {
    const queuedAt = this.now();
    if (o.kind === "game") {
      // Enrichment and secondary-provider updates must not make an old clock look fresh.
      o = { kind: "game", game: { ...o.game, clock_at_ms: (o.game.clock_at_ms ?? queuedAt) + delayMs } };
    }
    const releasedAt = at === undefined ? this.buffer.push(o, delayMs, key) : this.buffer.pushAt(o, at, key);
    if (o.kind === "game") o.game.clock_at_ms = (o.game.clock_at_ms ?? releasedAt) + releasedAt - queuedAt - delayMs;
    if (o.kind === "event") {
      log.info(`queued event: ${o.payload.type} for ${o.payload.game.away.abbr} @ ${o.payload.game.home.abbr} (${(delayMs / 1000).toFixed(1)}s delay)`);
    }
    if (o.kind === "event" && releasedAt > this.now()) {
      try {
        this.store.savePending(o.payload.event_id, o.payload.game.id, releasedAt, JSON.stringify(o.payload));
      } catch (err) {
        log.error("could not persist pending event:", errMsg(err));
      }
    }
    return releasedAt;
  }

  private dropPending(eventId: string): void {
    try {
      this.store.deletePending(eventId);
    } catch {
      /* best effort */
    }
  }

  private persistShown(g: Game): void {
    if (g.id === SIM_GAME_ID) return; // simulation must never survive a restart
    const t = this.now();
    const last = this.shownSaved.get(g.id);
    // live games release a snapshot every poll: write at most every few seconds, but always on a status change
    if (last && last.status === g.status && t - last.at < SHOWN_PERSIST_EVERY_MS) return;
    this.shownSaved.set(g.id, { at: t, status: g.status });
    try {
      this.store.saveShown(g.id, t, JSON.stringify(g));
    } catch {
      /* best effort */
    }
  }

  /**
   * Call once after the listeners are attached, before the pollers start.
   * - Pending events are re-queued for their ORIGINAL release time. One that is overdue by no more than the grace
   *   (HOMEROOM_RESTORE_GRACE_S, default 10 s) goes out immediately; anything staler is dropped and logged, so a
   *   restart never replays a goal minutes late. Order per game is preserved (the buffer never goes backwards).
   * - `shown` is seeded from the last released snapshot (if recent), so viewers see what they saw before the restart
   *   instead of an empty board for a whole delay window. Raw state is re-seeded by the first poll, silently (no
   *   events fire for anything that happened while down) and reaches viewers after the normal delay.
   */
  restore(): { requeued: number; dropped: number; shown: number } {
    const now = this.now();
    let requeued = 0;
    let dropped = 0;
    let shown = 0;
    for (const r of this.store.listShown()) {
      if (r.game_id === SIM_GAME_ID || now - r.saved_at > SHOWN_MAX_AGE_MS) {
        this.store.deleteShown(r.game_id);
        continue;
      }
      try {
        const g = JSON.parse(r.json) as Game;
        if (g.id === SIM_GAME_ID) {
          this.store.deleteShown(r.game_id);
          continue;
        }
        if (this.shown.has(g.id)) continue;
        g.clock_at_ms ??= r.saved_at;
        this.shown.set(g.id, g);
        this.restoredAt.set(g.id, now);
        shown++;
      } catch (err) {
        log.warn(`dropping unreadable saved snapshot for ${r.game_id}: ${errMsg(err)}`);
        this.store.deleteShown(r.game_id);
      }
    }
    for (const r of this.store.listPending()) {
      const overdue = now - r.release_at;
      let payload: EventPayload | undefined;
      try {
        payload = JSON.parse(r.json) as EventPayload;
      } catch (err) {
        log.warn(`unreadable pending event ${r.event_id}: ${errMsg(err)}`);
      }
      if (!payload || payload.game?.id === SIM_GAME_ID || r.game_id === SIM_GAME_ID || overdue > this.restoreGraceMs) {
        if (payload?.game?.id === SIM_GAME_ID || r.game_id === SIM_GAME_ID) {
          this.dropPending(r.event_id);
          dropped++;
          continue;
        }
        log.warn(`dropping stale pending event ${r.event_id} (${payload?.type ?? "?"} ${r.game_id}), ${Math.round(overdue / 1000)}s overdue after restart`);
        this.dropPending(r.event_id);
        dropped++;
        continue;
      }
      this.buffer.push({ kind: "event", payload }, Math.max(0, r.release_at - now), r.game_id);
      requeued++;
    }
    return { requeued, dropped, shown };
  }

  /** drop finished games that are > 6 h old so memory stays bounded */
  gc(): void {
    const cutoff = this.now() - 6 * 3600e3;
    for (const [id, g] of this.games) {
      if (g.status === "post" && Date.parse(g.start_time) < cutoff) {
        this.games.delete(id);
        this.clockHistory.delete(id);
        this.shown.delete(id);
        this.nhlSeen.delete(id);
        this.clockGen.delete(`${id}|espn`);
        this.clockGen.delete(`${id}|nhl`);
        this.lastDecrease.delete(id);
        this.shownSaved.delete(id);
        this.store.deleteShown(id);
      }
    }
    // restored snapshots of games the providers no longer list
    for (const [id, at] of this.restoredAt) {
      if (!this.games.has(id) && this.now() - at > SHOWN_MAX_AGE_MS) {
        this.shown.delete(id);
        this.restoredAt.delete(id);
        this.store.deleteShown(id);
      } else if (this.games.has(id)) this.restoredAt.delete(id);
    }
  }
}
