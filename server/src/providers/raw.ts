/**
 * Provider payloads (ESPN, NHL) are undocumented and wide, and the parsers read them with optional chaining.
 * `Raw` is the ONE place `any` is allowed in this codebase (the linter flags it everywhere else). The rule that keeps it
 * from leaking: a value only reaches a domain type (`Game`, `Team`, `ScoringPlay`...) through `str`, `optStr`,
 * `finite` or `strArr` below, so a field that changes type upstream degrades to "missing" instead of corrupting state.
 */
// biome-ignore lint/suspicious/noExplicitAny: see above
export type Raw = any;

/** A string, a number printed as a string, else `fallback`. */
export function str(v: unknown, fallback = ""): string {
  if (typeof v === "string") return v;
  return typeof v === "number" && Number.isFinite(v) ? String(v) : fallback;
}

/** Like `str`, but undefined when there is nothing (or an empty string). */
export function optStr(v: unknown): string | undefined {
  return str(v) || undefined;
}

/** A finite number, or a numeric string such as "5.5"; else undefined. */
export function finite(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** Digits-only id (safe integer or numeric string); rejects floats and junk. */
export function digits(v: unknown): string | undefined {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v : "";
  return /^[0-9]+$/.test(s) ? s : undefined;
}

/** Stable celebration / media key: `nhl:8478402`, `espn:5080172`, `ahl:6807`. */
export function namespacedId(ns: "nhl" | "espn" | "iihf" | "ahl", v: unknown): string | undefined {
  const id = digits(v);
  return id ? `${ns}:${id}` : undefined;
}

/** Strings of an array; anything else (and non-string items) is dropped. */
export function strArr(v: unknown): string[] {
  return Array.isArray(v) ? v.flatMap((x) => (typeof x === "string" && x ? [x] : [])) : [];
}

export interface TimedJson {
  data: Raw;
  /** milliseconds the response had already spent in an intermediary HTTP cache (`Age`); 0 when unknown. */
  ageMs: number;
  /** wall-clock time the request started, before the network round trip. */
  requestedAt: number;
}

/**
 * Like `getJson`, but also reports how old the payload was when it arrived. Public scoreboards sit behind
 * CDNs (the NHL feed is Cloudflare with `max-age=19`) and different edges can serve different generations,
 * so a clock value without its age is not a clock observation.
 */
export async function getJsonTimed(url: string, timeoutMs = 8000): Promise<TimedJson> {
  const requestedAt = Date.now();
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { "user-agent": "homeroom/0.1" } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const age = Number.parseFloat(res.headers.get("age") ?? "");
  // Cap absurd values so a bad header can never make the engine freeze a clock.
  const ageMs = Number.isFinite(age) && age > 0 ? Math.min(age, 300) * 1000 : 0;
  return { data: await res.json(), ageMs, requestedAt };
}

export async function getJson(url: string, timeoutMs = 8000): Promise<Raw> {
  return (await getJsonTimed(url, timeoutMs)).data;
}
