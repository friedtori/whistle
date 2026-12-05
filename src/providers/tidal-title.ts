// TIDAL separates recording/version names from the base title. Carry both
// into the common TrackHit title so all matchers see the same evidence.
export function tidalTrackTitle(title: string, version: string | null): string {
  const detail = version?.trim();
  if (!detail) return title;
  const normalized = (s: string) => s.normalize("NFKC").toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
  const base = normalized(title), suffix = normalized(detail);
  return suffix && (base === suffix || base.endsWith(` ${suffix}`))
    ? title : `${title} (${detail})`;
}
