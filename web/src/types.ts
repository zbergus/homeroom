// API types mirroring SPEC.md sections 2, 3 and 4.4.
// Fields the SPEC leaves unspecified are marked "(assumed)".

export type RGB = { r: number; g: number; b: number };

interface TeamOptions {
  primary_color_rgb?: RGB | undefined;
  secondary_color_rgb?: RGB | undefined;
  alternate_color_rgb?: RGB | undefined;
}

export interface Team {
  id: string;
  abbr: string;
  name: string;
  display_name: string;
  logo?: string | undefined;
  score?: number | undefined;
  /** overall record as ESPN prints it, e.g. "4-3-1" */
  record?: string | undefined;
  options?: TeamOptions | undefined;
}

type GameStatus = "pre" | "in" | "post";

export type StatValue = number | string;

/** One scoring play inside Game.goals (shape assumed; SPEC only names "ScoringPlay"). */
export interface ScoringPlay {
  key?: string | undefined;
  period: number;
  period_label?: string | undefined;
  clock?: string | undefined;
  team_abbr?: string | undefined;
  team_id?: string | undefined;
  scorer?: string | undefined;
  scorer_id?: string | undefined;
  scorer_number?: string | undefined;
  assists?: string[] | undefined;
  strength?: "ev" | "pp" | "sh" | "en" | string | undefined; // server normalises to ev | pp | sh | en
  tags?: string[] | undefined;
  home_score: number;
  away_score: number;
}

/** One mirrored comparison row on a break screen / stats panel. */
export interface StatRow {
  key: string;
  label: string;
  home: string;
  away: string;
  home_n: number;
  away_n: number;
  lower_is_better?: boolean | undefined;
}

export interface FormGame {
  opp_abbr: string;
  opp_logo?: string | undefined;
  venue: "H" | "A";
  gf: number;
  ga: number;
  result: "W" | "L" | "OTL" | "T";
  date: string;
}

export interface TeamForm {
  record?: string | undefined;
  /** oldest first, up to 10 */
  games: FormGame[];
}

export interface PlayerWatch {
  id: string;
  name: string;
  first: string;
  last: string;
  jersey?: string | undefined;
  position?: string | undefined;
  headshot?: string | undefined;
  team_abbr: string;
  tiles: { label: string; value: string }[];
  /** oldest first; `value` is the plotted number */
  log: { opp_abbr: string; value: number }[];
  log_label: string;
}

/** Context for break screens and the scoreboard side panel. Every part is optional: hide what is missing. */
export interface Insight {
  form?: { home: TeamForm; away: TeamForm; rows: StatRow[] };
  players?: { home?: PlayerWatch | undefined; away?: PlayerWatch | undefined };
  updated_at: number;
}

export interface StartingGoalie {
  id?: string | undefined;
  name: string;
  first?: string | undefined;
  last?: string | undefined;
  jersey?: string | undefined;
  headshot?: string | undefined;
  /** true = confirmed starter, false/undefined = probable/expected */
  confirmed?: boolean | undefined;
  status?: string | undefined;
  record?: string | undefined;
  gaa?: string | number | undefined;
  save_pct?: string | number | undefined;
}

export interface GoalieMatchup {
  away?: StartingGoalie | undefined;
  home?: StartingGoalie | undefined;
}

/** Skater situation from the NHL feed. `advantage` is the side on the power play (null = even or empty net). */
export interface Situation {
  advantage: "home" | "away" | null;
  home_skaters: number;
  away_skaters: number;
  empty_net?: "home" | "away" | boolean | undefined;
}

export interface SkaterStats {
  id: string;
  name: string;
  jersey?: string | undefined;
  position?: string | undefined;
  headshot?: string | undefined;
  toi: string;
  sog: number;
  plus_minus: number;
  goals: number;
  assists: number;
  points: number;
  hits?: number | undefined;
  blocked_shots?: number | undefined;
  penalty_minutes?: number | undefined;
}

export interface GoalieStats {
  id: string;
  name: string;
  jersey?: string | undefined;
  position?: string | undefined;
  headshot?: string | undefined;
  toi: string;
  saves: number;
  shots_against: number;
  save_pct: string;
  goals_against: number;
  starter?: boolean | undefined;
  decision?: string | undefined;
}

export interface TeamBoxscore {
  team: Team;
  skaters: SkaterStats[];
  goalies: GoalieStats[];
}

export interface HockeyBoxscore {
  game_id: string;
  game?: Game | undefined;
  home: TeamBoxscore;
  away: TeamBoxscore;
  updated_at: number;
}

export interface Game {
  id: string;
  league: string;
  sport: "hockey";
  status: GameStatus;
  start_time: string | number; // ISO string or epoch seconds
  period: number;
  period_label: string;
  clock: string;
  /** numeric clock for client-side interpolation between updates */
  clock_s?: number | undefined;
  /** Wall-clock anchor (epoch ms) on the server's delayed replay timeline. */
  clock_at_ms?: number | undefined;
  clock_running?: boolean | undefined;
  clock_dir?: "down" | undefined;
  intermission: boolean;
  home: Team;
  away: Team;
  linescores: { home: (number | string)[]; away: (number | string)[] };
  stats: { home: Record<string, StatValue>; away: Record<string, StatValue> };
  goals: ScoringPlay[];
  /** canonical comparison rows from the boxscore; prefer over `stats` when present */
  stat_rows?: StatRow[] | undefined;
  insight?: Insight | undefined;
  goalies?: GoalieMatchup | undefined;
  situation?: Situation | undefined;
  sog?: { home: number; away: number } | undefined;
  odds?: unknown | undefined;
  authority?: "espn" | "nhl" | undefined;
  nhl_id?: number | undefined;
}

/** /api/schedule row (assumed: Game fields, possibly without live detail). */
export type GameLite = Pick<Game, "id" | "league" | "sport" | "status" | "start_time" | "home" | "away"> &
  Partial<Game>;

type EventType = "goal" | "game_start" | "game_end" | "period_start" | "period_end";
/** informational, UI/REST only */
type UiEventType = EventType | "goal_overturned" | "powerplay" | "penalty" | "sog";

export interface Scoring {
  label: string;
  scorer?: string | undefined;
  scorer_id?: string | undefined;
  scorer_number?: string | undefined;
  assists?: string[] | undefined;
  strength?: string | undefined;
  delta: number;
  home_score: number;
  away_score: number;
}

export interface EventPayload {
  event_id: string;
  type: UiEventType;
  emitted_at: number;
  delay_s: number;
  league: string;
  sport: string;
  game: Pick<Game, "id" | "status" | "period" | "period_label" | "clock" | "home" | "away">;
  team?: Team | undefined;
  scoring?: Scoring | undefined;
  natural_text?: string | undefined;
  goal_horn?: string | undefined;
  situation?: Situation | undefined;
  penalty?: { team: string; player?: string | undefined; minutes?: number | undefined; infraction?: string | undefined } | undefined;
  sog?: { home: number; away: number; team?: "home" | "away" | undefined } | undefined;
}

export interface League {
  id: string;
  name: string;
  sport?: string | undefined;
  enabled?: boolean | undefined;
}

export interface TeamRef { league: string; abbr: string }
/** GET/PUT /api/sync (shape confirmed by backend). */
export interface SyncState {
  /** games the user ticked */
  games: string[];
  favorites: TeamRef[];
  /** games that actually fire: ticked + auto-synced favourites, minus exclusions */
  effective?: string[] | undefined;
}

export interface TeamInfo { abbr: string; name: string; logo?: string | undefined; options?: TeamOptions | undefined }

export interface RosterPlayer {
  id: string;
  name: string;
  number?: string | undefined;
  position?: string | undefined;
}

export interface CelebrationVideo {
  league: string;
  abbr: string;
  player_id: string;
  url: string;
  player_name?: string | undefined;
}

export interface HASettings {
  url: string;
  /** write-only: the server never returns it ("" on read) */
  token: string;
  token_set?: boolean | undefined;
  fire_rest_events: boolean;
}

export interface Settings {
  delay_global_s: number;
  delay_by_game: Record<string, number>;
  delay_by_league?: Record<string, number> | undefined;
  poll_idle_s?: number | undefined;
  poll_live_s?: number | undefined;
  nhl_fast_poll_ms?: number | undefined;
  ha: HASettings;
  enabled_leagues?: string[] | undefined;
  grid_leagues?: string[] | undefined;
  public_base_url: string;
  horn_scope?: "favorites" | "all" | "home" | undefined;
  /** longest horn that plays, seconds (2..120); null = no limit */
  horn_max_s?: number | null | undefined;
  /** fade-out at the trim point, ms (0..5000); needs ffmpeg */
  horn_fade_ms?: number | undefined;
  /** loudness-normalise horns; needs ffmpeg */
  horn_normalize?: boolean | undefined;
  tts_enabled?: boolean | undefined;
  my_team_only?: boolean | undefined;
  automations_enabled?: boolean | undefined;
  auto_sync_favorites?: boolean | undefined;
  sync_excluded?: string[] | undefined;
  /** goal-horn volume 0..1 set through HA's REST API around each horn; null/absent = off */
  horn_volume?: number | null | undefined;
  /** media_player.* entities the horn volume applies to */
  horn_players?: string[] | undefined;
  /** target media_player.* entity for TTS announcements */
  tts_player?: string | null | undefined;
  /** target tts.* entity or service (e.g. tts.piper) */
  tts_engine?: string | null | undefined;
  /** Language for TTS announcements per team: "MTL": "fr", etc. */
  team_languages?: Record<string, "en" | "fr"> | undefined;
}

/** PUT /api/settings body: partial; ha.token only when changed, ha.clear_token removes it. */
export type SettingsPatch = Partial<Omit<Settings, "ha">> & { ha?: Partial<Omit<HASettings, "token_set">> & { clear_token?: boolean | undefined } };

export interface Trigger { id: string; label: string; sports?: string[] | undefined }

export interface EventRecord {
  at: number;
  event_id: string;
  type: string;
  league: string;
  game: string;
  team?: string | undefined;
  label?: string | undefined;
  triggers: string[];
  manual: boolean;
  delay_s: number;
  outcome: "delivered" | "filtered";
  reason?: string | undefined;
  sent: { rest: boolean; lights: number };
}

export interface Status {
  version: string;
  /** true when the server requires ADMIN_TOKEN for writes; the UI hides edit controls until a token is entered */
  admin_required?: boolean | undefined;
  uptime_s: number;
  games: { tracked: number; live: number; synced: number };
  integration: { links: { id: string; events_connected: boolean; devices_connected: boolean }[]; devices: number };
  ha?: {
    configured: boolean;
    url: string;
    rest_events: boolean;
    devices_count: number;
    lights_count: number;
    speakers_count: number;
    tts_count: number;
  } | undefined;
  outputs: { rest_events: boolean };
  horns: { files: number; url_check: { ok: boolean | null; detail: string } };
  audio?: { ffmpeg: boolean; mode: "ffmpeg" | "truncate-only" };
  public_base_url: string;
  flags: { my_team_only: boolean; automations_enabled: boolean; auto_sync_favorites: boolean };
  warnings: string[];
  /** per-provider feed health (ESPN per league, NHL, summary, insight, schedule) */
  providers?: ProviderStatus[] | undefined;
  /** server clock when this response was built, so ages do not depend on the browser's clock */
  server_time?: number | undefined;
  /** in-app NHL simulation (scripted fake game); fail-safe off on process start */
  simulation?: { active: boolean; game_id?: string | undefined; started_at?: number | undefined; ends_at?: number | undefined; step_index?: number | undefined } | undefined;
}

export interface ProviderStatus {
  id: string;
  last_success_at: number | null;
  last_attempt_at: number | null;
  last_error: string | null;
  last_error_at: number | null;
  consecutive_failures: number;
  failing_since: number | null;
  live_relevant: boolean;
  state: "ok" | "failing" | "stale" | "idle";
}

/** The moment a tap calibration would be matched to: a goal / puck drop / period end / final we scheduled. */
export interface CalibrationAnchor {
  event_id: string;
  game_id: string;
  type: string;
  label?: string | undefined;
  /** epoch ms when the viewer should have seen it (release instant) */
  at: number;
  /** true when we already fired it, false while it is still inside the delay window */
  released: boolean;
}

export interface Calibration {
  delay_s: number;
  measured_s: number;
  uncertainty_s: number;
  warning?: string | undefined;
  /** tap calibration only */
  anchor?: CalibrationAnchor | undefined;
  /** tap minus release: positive means we fired before the TV showed it */
  offset_s?: number | undefined;
}

export interface Horn {
  league: string;
  abbr: string; // "default" for fallback (assumed)
  url: string;
  size?: number | undefined;
  /** seconds, null when the file could not be parsed */
  duration_s?: number | null | undefined;
  /** will be altered (trimmed and/or normalised) under the current settings */
  processed?: boolean | undefined;
  /** will be cut shorter under the current settings */
  trimmed?: boolean | undefined;
}

export interface Device {
  entity_id: string;
  name: string;
  device_class: "light" | "switch";
  capabilities?: { supported_color_modes?: string[] | undefined; effect_list?: string[] | undefined };
  supports_color?: boolean | undefined;
  supports_flash_speed?: boolean | undefined;
  supports_flash_duration?: boolean | undefined;
  supports_alternate_speed?: boolean | undefined;
  supports_alternate_duration?: boolean | undefined;
  integration_key?: string | undefined;
}

export type ActionEffect = "flash" | "alternate" | "set_color" | "light_effect";
export type TeamScope = "any" | "favorites" | "scoring_team";

export interface LightAction {
  id: string;
  enabled: boolean;
  triggers: string[];
  team_scope: TeamScope;
  entities: string[];
  effect: ActionEffect;
  light_effect?: string | undefined;
  duration: number;
  speed: number;
  colors: "team" | (RGB | null)[];
  restore: boolean;
}

export type ServerMsg =
  | { t: "snapshot"; games: Game[]; settings?: Settings | undefined; server_now_ms?: number | undefined }
  | { t: "game"; game: Game; server_now_ms?: number | undefined }
  | { t: "event"; event: EventPayload };

export type ViewName = "scoreboard" | "grid" | "ticker" | "control" | "matchup" | "plate" | "player" | "tracker" | "screen";
