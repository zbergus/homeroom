import { describe, expect, it, vi } from "vitest";
import { Engine } from "../src/engine/engine.js";
import { Store } from "../src/store.js";
import type { NhlGame } from "../src/providers/nhl.js";
import type { EventPayload, Game, ScoringPlay, Team } from "../src/types.js";

const rgb = { r: 1, g: 2, b: 3 };
const team = (abbr: string, name: string, score = 0): Team => ({
  id: abbr, abbr, name, display_name: `City ${name}`, logo: "", score,
  options: { primary_color_rgb: rgb, secondary_color_rgb: rgb, alternate_color_rgb: rgb },
});
const mk = (over: Partial<Game> & { h?: number; a?: number } = {}): Game => {
  const { h = 0, a = 0, ...rest } = over;
  return {
    id: "nhl:1", league: "nhl", sport: "hockey", status: "in", start_time: new Date().toISOString(),
    period: 1, period_label: "1st period", clock: "10:00", intermission: false,
    home: team("MIN", "Wild", h), away: team("CBJ", "Blue Jackets", a),
    linescores: { home: [], away: [] }, stats: { home: {}, away: {} }, goals: [], ...rest,
  };
};
const play = (n: number, abbr: string, scorer: string): ScoringPlay => ({
  key: `p${n}`, period: 1, period_label: "1st", clock: "1:00", team_abbr: abbr, scorer, assists: ["A. Helper"], home_score: 0, away_score: 0,
});

function setup(plays: ScoringPlay[] = []) {
  const store = new Store(":memory:");
  store.setSyncedGames(["nhl:1"]);
  const engine = new Engine(store, () => Date.now(), { fetchSummary: async () => ({ plays, rows: [] }), retryMs: 1 });
  const events: EventPayload[] = [];
  engine.on("event", (e) => events.push(e));
  const settle = () => new Promise((r) => setTimeout(r, 30));
  return { store, engine, events, settle };
}

describe("Engine", () => {
  it("copies celebration metadata into delayed events", () => {
    const { engine } = setup();
    const goal = { ...play(1, "MIN", "Player"), scorer_id: "nhl:12345", scorer_number: "22" };
    const game = mk({ goals: [goal] });
    const event = engine.buildEvent("goal", game, { team: game.home, play: goal, delta: 1 });
    expect(event.scoring).toMatchObject({ scorer_id: "nhl:12345", scorer_number: "22" });
    expect(event.scoring?.scorer_id).toBe("nhl:12345");
    expect(goal.scorer_number).toBe("22");
    engine.stop();
  });

  it("full game: start, goal w/ scorer, intermission, resume, end; nothing on first sight", async () => {
    const { engine, events, settle } = setup([play(1, "MIN", "Danila Yurov")]);
    engine.ingestEspn(mk({ status: "pre", period: 0 }));
    await settle();
    expect(events).toEqual([]);
    engine.ingestEspn(mk());
    engine.ingestEspn(mk({ h: 1 }));
    await settle();
    engine.ingestEspn(mk({ h: 1, intermission: true }));
    engine.ingestEspn(mk({ h: 1, period: 2, period_label: "2nd period" }));
    engine.ingestEspn(mk({ h: 1, status: "post", period: 3 }));
    await settle();
    expect(events.map((e) => e.type)).toEqual(["game_start", "goal", "period_end", "period_start", "game_end"]);
    const goal = events[1];
    expect(goal.scoring?.scorer).toBe("Danila Yurov");
    expect(goal.natural_text).toBe("Goal, City Wild! Danila Yurov scores. Wild 1, Blue Jackets 0.");
    expect(goal.team?.abbr).toBe("MIN");
    expect(events[4].natural_text).toBe("Final. City Wild beat City Blue Jackets, 1 to 0.");
  });

  it("does not emit for games that are not synced, but still tracks state", async () => {
    const { engine, events, settle, store } = setup();
    store.setSyncedGames([]);
    engine.invalidateSync();
    engine.ingestEspn(mk());
    engine.ingestEspn(mk({ h: 1 }));
    await settle();
    expect(events).toEqual([]);
    expect(engine.games.get("nhl:1")?.home.score).toBe(1);
  });

  it("score flap (drop then return) does not double count; real next goal still fires", async () => {
    const { engine, events, settle } = setup([play(1, "MIN", "A")]);
    engine.ingestEspn(mk({ h: 1 }));
    engine.ingestEspn(mk({ h: 2 }));
    await settle();
    expect(events.filter((e) => e.type === "goal")).toHaveLength(1);
    engine.ingestEspn(mk({ h: 1 })); // provider glitch
    engine.ingestEspn(mk({ h: 2 })); // back
    await settle();
    expect(events.filter((e) => e.type === "goal")).toHaveLength(1);
    engine.ingestEspn(mk({ h: 3 }));
    await settle();
    expect(events.filter((e) => e.type === "goal")).toHaveLength(2);
  });

  it("a real rebound goal with a new provider id is not suppressed as a flap", async () => {
    const { engine, events, settle } = setup([]);
    engine.ingestEspn(mk({ h: 0, goals: [] })); // seed silently
    engine.ingestEspn(mk({ h: 1, goals: [play(1, "MIN", "Phantom")] }));
    engine.ingestEspn(mk({ h: 0, goals: [] })); // disallowed: the provider drops goal p1
    engine.ingestEspn(mk({ h: 1, goals: [play(2, "MIN", "Real")] })); // legitimate rebound with a new id
    await settle();
    const goals = events.filter((e) => e.type === "goal");
    expect(goals).toHaveLength(2);
    expect(goals[1]?.scoring?.scorer).toBe("Real");
  });

  it("NHL feed is authoritative: stale ESPN scoreboard cannot cause a phantom second goal", async () => {
    const { engine, events, settle } = setup();
    engine.ingestEspn(mk({ h: 0 }));
    const nhl = (hs: number): NhlGame => ({
      id: 99, date: "", start_utc: "", homeNick: "wild", awayNick: "blue jackets", homeAbbr: "MIN", awayAbbr: "CBJ",
      state: "in", period: 1, clock: "09:00", inIntermission: false, homeScore: hs, awayScore: 0,
      goals: hs ? [{ ...play(1, "MIN", "Danila Yurov"), key: "n1" }] : [],
    });
    engine.ingestNhl("nhl:1", nhl(1)); // NHL sees the goal first
    engine.ingestEspn(mk({ h: 0 })); // ESPN still stale at 0-0
    engine.ingestEspn(mk({ h: 1 })); // ESPN catches up
    await settle();
    const goals = events.filter((e) => e.type === "goal");
    expect(goals).toHaveLength(1);
    expect(goals[0].scoring?.scorer).toBe("Danila Yurov");
    expect(engine.games.get("nhl:1")?.home.score).toBe(1);
  });

  it("a slow ESPN poll started before an NHL update cannot overwrite that update", async () => {
    const { engine, events, settle } = setup();
    engine.ingestEspn(mk({ h: 0 }));
    const startedBeforeNhl = Date.now() - 1000;
    const nhl: NhlGame = {
      id: 99, date: "", start_utc: "", homeNick: "wild", awayNick: "blue jackets", homeAbbr: "MIN", awayAbbr: "CBJ",
      state: "in", period: 1, clock: "09:00", inIntermission: false, homeScore: 1, awayScore: 0,
      goals: [{ ...play(1, "MIN", "Danila Yurov"), key: "n1" }],
    };
    engine.ingestNhl("nhl:1", nhl);
    engine.ingestEspn(mk({ h: 0 }), startedBeforeNhl); // request began before the NHL goal, arrived after it
    await settle();
    expect(engine.games.get("nhl:1")?.home.score).toBe(1);
    expect(events.filter((e) => e.type === "goal")).toHaveLength(1);
  });

  it("delay: events and state snapshots are withheld, in order, until the delay passes", async () => {
    const { engine, events, store } = setup();
    store.patchSettings({ delay_global_s: 0.5 });
    engine.invalidateSettings();
    engine.ingestEspn(mk());
    await new Promise((r) => setTimeout(r, 600));
    engine.ingestEspn(mk({ h: 1 }));
    await new Promise((r) => setTimeout(r, 100));
    expect(engine.games.get("nhl:1")?.home.score).toBe(1); // raw is live
    expect(engine.shown.get("nhl:1")?.home.score).toBe(0); // viewers still see the past
    expect(events).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 700));
    expect(engine.shown.get("nhl:1")?.home.score).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0].delay_s).toBe(0.5);
  });

  it("test goal bypasses the delay and carries horn only when a file exists", async () => {
    const { engine, events } = setup();
    engine.store.patchSettings({ delay_global_s: 30 });
    engine.invalidateSettings();
    engine.fireTest({ league: "nhl", team_abbr: "MIN" });
    expect(events).toHaveLength(1);
    expect(events[0].test).toBe(true);
    expect(events[0].goal_horn).toBeUndefined(); // no public_base_url configured
  });

  it("replays a recorded stop/resume sequence 36 wall-clock seconds later, including provider jumps", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const store = new Store(":memory:");
    store.patchSettings({ delay_global_s: 36 });
    const engine = new Engine(store);
    const released: { at: number; clock: number | undefined; running: boolean | undefined }[] = [];
    engine.on("game", (g) => released.push({ at: Date.now(), clock: g.clock_s, running: g.clock_running }));
    const observe = (at: number, seconds: number, running: boolean) => {
      vi.advanceTimersByTime(at - Date.now());
      engine.ingestEspn(mk({ clock: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`, clock_s: seconds, clock_running: running, clock_dir: "down" }));
    };
    try {
      observe(0, 600, true);
      observe(4000, 596, false);
      observe(24000, 596, false);
      observe(30000, 596, true);
      observe(34000, 592, true);
      expect(engine.shown.size).toBe(0);
      observe(38000, 580, true); // discontinuity originates in the provider, not the buffer
      vi.advanceTimersByTime(36_000);
      expect(released).toEqual([
        { at: 36000, clock: 600, running: true },
        { at: 40000, clock: 596, running: false },
        { at: 60000, clock: 596, running: false },
        { at: 66000, clock: 596, running: true },
        { at: 70000, clock: 592, running: true },
        { at: 74000, clock: 580, running: true },
      ]);
      expect(engine.shown.get("nhl:1")?.clock_at_ms).toBe(74000);
      expect(engine.games.get("nhl:1")?.clock_at_ms).toBe(38000);
    } finally {
      engine.stop();
      vi.useRealTimers();
    }
  });

  it("secondary ESPN updates preserve the authoritative clock's age on the delayed timeline", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const store = new Store(":memory:");
    store.patchSettings({ delay_global_s: 36 });
    const engine = new Engine(store);
    try {
      engine.ingestEspn(mk());
      vi.advanceTimersByTime(1000);
      engine.ingestNhl("nhl:1", {
        id: 99, date: "", start_utc: "", homeNick: "wild", awayNick: "blue jackets", homeAbbr: "MIN", awayAbbr: "CBJ",
        state: "in", period: 1, clock: "09:00", clockS: 540, clockRunning: true, inIntermission: false,
        homeScore: 0, awayScore: 0, goals: [],
      });
      vi.advanceTimersByTime(3000);
      engine.ingestEspn(mk({ clock: "10:00", clock_s: 600 }));
      expect(engine.games.get("nhl:1")?.clock_at_ms).toBe(1000);
      vi.advanceTimersByTime(36000);
      expect(engine.shown.get("nhl:1")?.clock_at_ms).toBe(37000);
      expect(engine.shown.get("nhl:1")?.clock_s).toBe(540);
    } finally {
      engine.stop();
      vi.useRealTimers();
    }
  });

  it("preserves clock_at_ms anchor on repeated NHL polls with unchanged clock_s", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const engine = new Engine(new Store(":memory:"));
    try {
      engine.ingestEspn(mk());
      engine.ingestNhl("nhl:1", {
        id: 99, date: "", start_utc: "", homeNick: "wild", awayNick: "blue jackets", homeAbbr: "MIN", awayAbbr: "CBJ",
        state: "in", period: 1, clock: "09:00", clockS: 540, clockRunning: true, inIntermission: false,
        homeScore: 0, awayScore: 0, goals: [],
      });
      expect(engine.games.get("nhl:1")?.clock_at_ms).toBe(1000);

      // 1.5s later, next poll arrives with identical clockS=540 while clock is running
      vi.advanceTimersByTime(1500);
      engine.ingestNhl("nhl:1", {
        id: 99, date: "", start_utc: "", homeNick: "wild", awayNick: "blue jackets", homeAbbr: "MIN", awayAbbr: "CBJ",
        state: "in", period: 1, clock: "09:00", clockS: 540, clockRunning: true, inIntermission: false,
        homeScore: 0, awayScore: 0, goals: [],
      });
      // clock_at_ms anchor MUST remain 1000 so the client's interpolation does not jump backwards
      expect(engine.games.get("nhl:1")?.clock_at_ms).toBe(1000);

      // When clockS finally ticks down to 538 at t=3500ms, anchor updates to 3500ms
      vi.advanceTimersByTime(1000);
      engine.ingestNhl("nhl:1", {
        id: 99, date: "", start_utc: "", homeNick: "wild", awayNick: "blue jackets", homeAbbr: "MIN", awayAbbr: "CBJ",
        state: "in", period: 1, clock: "08:58", clockS: 538, clockRunning: true, inIntermission: false,
        homeScore: 0, awayScore: 0, goals: [],
      });
      expect(engine.games.get("nhl:1")?.clock_at_ms).toBe(3500);
      expect(engine.games.get("nhl:1")?.clock_s).toBe(538);
    } finally {
      engine.stop();
      vi.useRealTimers();
    }
  });

  it("stamps fresh ESPN observations before preserving an authoritative clock", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const engine = new Engine(new Store(":memory:"));
    try {
      const incoming = mk({ clock_s: 600, clock_running: false, clock_dir: "down", clock_at_ms: 0 });
      engine.ingestEspn(incoming);
      expect(engine.games.get(incoming.id)?.clock_at_ms).toBe(1000);
      vi.advanceTimersByTime(1000);
      engine.ingestEspn(incoming);
      expect(engine.games.get(incoming.id)?.clock_at_ms).toBe(2000);
      expect(incoming.clock_at_ms).toBe(0);
      engine.ingestNhl(incoming.id, {
        id: 99, date: "", start_utc: "", homeNick: "wild", awayNick: "blue jackets", homeAbbr: "MIN", awayAbbr: "CBJ",
        state: "in", period: 1, clock: "09:00", clockS: 540, clockRunning: false, inIntermission: false,
        homeScore: 1, awayScore: 0, goals: [],
      });
      vi.advanceTimersByTime(1000);
      engine.ingestEspn(incoming);
      expect(engine.games.get(incoming.id)?.clock_at_ms).toBe(2000);
      expect(engine.games.get(incoming.id)?.clock_s).toBe(540);
      expect(engine.games.get(incoming.id)?.home.score).toBe(1);
      vi.advanceTimersByTime(10000);
      engine.ingestEspn(incoming);
      expect(engine.games.get(incoming.id)?.clock_at_ms).toBe(13000);
      expect(engine.games.get(incoming.id)?.clock_s).toBe(600);
    } finally {
      engine.stop();
      vi.useRealTimers();
    }
  });

  it("anchors a cached NHL clock to its generation time and ignores an older generation", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const engine = new Engine(new Store(":memory:"));
    const nhl = (clockS: number, clockRunning: boolean): NhlGame => ({
      id: 99, date: "", start_utc: "", homeNick: "wild", awayNick: "blue jackets", homeAbbr: "MIN", awayAbbr: "CBJ",
      state: "in", period: 1, clock: "09:00", clockS, clockRunning, inIntermission: false,
      homeScore: 0, awayScore: 0, goals: [],
    });
    try {
      engine.ingestEspn(mk({ clock_s: 600, clock_running: false, clock_at_ms: 100_000 }));
      // This payload was generated 15 s ago: 9:00 on the feed means 8:45 now.
      engine.ingestNhl("nhl:1", nhl(540, true), 85_000);
      expect(engine.games.get("nhl:1")?.clock_s).toBe(525);
      expect(engine.games.get("nhl:1")?.clock_at_ms).toBe(100_000);

      // Another edge serves a 17 s older copy after it: it must not move the clock.
      vi.advanceTimersByTime(2000);
      engine.ingestNhl("nhl:1", nhl(540, true), 68_000);
      expect(engine.games.get("nhl:1")?.clock_s).toBe(525);
      expect(engine.games.get("nhl:1")?.clock_at_ms).toBe(100_000);

      // A newer generation is accepted and corrected again.
      vi.advanceTimersByTime(1000);
      engine.ingestNhl("nhl:1", nhl(524, true), 103_000);
      expect(engine.games.get("nhl:1")?.clock_s).toBe(524);
      expect(engine.games.get("nhl:1")?.clock_at_ms).toBe(103_000);
    } finally {
      engine.stop();
      vi.useRealTimers();
    }
  });

  it("announces Montreal Canadiens goals and game events in French by default", async () => {
    const mtlPlay = play(1, "MTL", "Cole Caufield");
    const { engine, events, settle } = setup([mtlPlay]);
    const mtlGame = (o: Partial<Parameters<typeof mk>[0]> = {}) =>
      mk({
        home: team("MTL", "Canadiens", o.h ?? 0),
        away: team("TOR", "Maple Leafs", o.a ?? 0),
        ...o,
      });
    engine.ingestEspn(mtlGame());
    engine.ingestEspn(mtlGame({ h: 1 }));
    await settle();
    engine.ingestEspn(mtlGame({ h: 1, intermission: true }));
    engine.ingestEspn(mtlGame({ h: 1, status: "post", period: 3 }));
    await settle();
    const goal = events.find((e) => e.type === "goal");
    expect(goal?.natural_text).toBe("But des Canadiens ! Cole Caufield marque. Canadiens 1, Maple Leafs 0.");
    const periodEnd = events.find((e) => e.type === "period_end");
    expect(periodEnd?.natural_text).toBe("Fin de la 1ère période. City Canadiens mènent 1 à 0.");
    const gameEnd = events.find((e) => e.type === "game_end");
    expect(gameEnd?.natural_text).toBe("Pointage final. City Canadiens l'emportent contre City Maple Leafs, 1 à 0.");
  });
});
