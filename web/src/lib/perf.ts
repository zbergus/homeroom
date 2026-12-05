/**
 * Weak-hardware switches driven by the URL, so a slow kiosk can be dialled down without a build.
 *
 * `?blur=0` drops every CSS backdrop blur. Compositing a blurred backdrop costs about 40-100 ms per
 * frame on ~2013 GPUs (Tegra 4 tablets, cheap TV sticks); the only visual loss is the frosted tint.
 */
const OFF = new Set(["0", "off", "false"]);

export function blurOff(search: string): boolean {
  const v = new URLSearchParams(search).get("blur");
  return v !== null && OFF.has(v.trim().toLowerCase());
}

/** Applies the URL flags to the document root. Called once before React renders. */
export function applyPerfFlags(search: string) {
  document.documentElement.classList.toggle("no-blur", blurOff(search));
}
