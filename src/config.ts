export interface Config {
  musicbrainzUserAgent: string;
  appleMusicToken?: string;
  appleTeamId?: string;
  appleKeyId?: string;
  applePrivateKey?: string;
  appleStorefront: string;
  tidalClientId?: string;
  tidalClientSecret?: string;
  tidalCountry: string;
  spotifyClientId?: string;
  spotifyClientSecret?: string;
  youtubeApiKey?: string;
  /** Workers subrequest limit per invocation (1000 paid, 50 free). */
  subrequestLimit: number;
  /** Max provider calls (fetch + MusicBrainz gate) one resolve may spend. */
  resolveSubrequestCap: number;
  /** Max inputs accepted by POST /v1/resolve/batch. */
  batchMaxInputs: number;
  /** Minimum spacing between MusicBrainz requests, enforced globally by the gate. */
  musicbrainzMinIntervalMs: number;
  gitCommit?: string;
  /** Anonymous resolves (batch inputs count individually) per client network per hour. */
  anonResolvesPerHour: number;
  /** Resolves per verified Gum session per UTC day. */
  verifiedResolvesPerDay: number;
  /** Raw 32-byte Ed25519 public key of the Gum licence Worker, base64. */
  gumLicensePublicKey?: string;
  /** HMAC key for session cookies (secret). Verification cannot complete without it. */
  sessionSecret?: string;
  /** Look an input up again after this long when an enabled listening service had no match. */
  unmatchedRecheckMs: number;
  /** Look an input up again after this long when a provider could not answer. */
  degradedRecheckMs: number;
  /** Provider calls for one lookup stop after this long; what was found is kept. */
  lookupTimeoutMs: number;
}

export const DEFAULT_SUBREQUEST_LIMIT = 1000;
export const DEFAULT_RESOLVE_SUBREQUEST_CAP = 40;
export const DEFAULT_BATCH_MAX_INPUTS = 20;
export const DEFAULT_MUSICBRAINZ_MIN_INTERVAL_MS = 1100;
export const DEFAULT_ANON_RESOLVES_PER_HOUR = 60;
export const DEFAULT_VERIFIED_RESOLVES_PER_DAY = 2000;
export const DEFAULT_UNMATCHED_RECHECK_SECONDS = 60 * 60;
export const DEFAULT_DEGRADED_RECHECK_SECONDS = 30;
export const DEFAULT_LOOKUP_TIMEOUT_MS = 20_000;

/** A string-valued binding map: Worker `env`, or `process.env` in Node scripts. */
export type ConfigSource = Record<string, unknown>;

function str(env: ConfigSource, key: string): string | undefined {
  const value = env[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function int(env: ConfigSource, key: string, fallback: number, min = 1): number {
  const raw = str(env, key);
  const value = raw == null ? NaN : Number(raw);
  return Number.isInteger(value) && value >= min ? value : fallback;
}

export function loadConfig(env: ConfigSource): Config {
  return {
    musicbrainzUserAgent:
      str(env, "MUSICBRAINZ_USER_AGENT") ?? "Whistle/1.0 ( https://github.com/friedtori/whistle )",
    appleMusicToken: str(env, "APPLE_MUSIC_TOKEN"),
    appleTeamId: str(env, "APPLE_TEAM_ID"),
    appleKeyId: str(env, "APPLE_KEY_ID"),
    applePrivateKey: str(env, "APPLE_PRIVATE_KEY"),
    appleStorefront: str(env, "APPLE_STOREFRONT") ?? "us",
    tidalClientId: str(env, "TIDAL_CLIENT_ID"),
    tidalClientSecret: str(env, "TIDAL_CLIENT_SECRET"),
    tidalCountry: str(env, "TIDAL_COUNTRY") ?? "US",
    spotifyClientId: str(env, "SPOTIFY_CLIENT_ID"),
    spotifyClientSecret: str(env, "SPOTIFY_CLIENT_SECRET"),
    youtubeApiKey: str(env, "YOUTUBE_API_KEY"),
    subrequestLimit: int(env, "SUBREQUEST_LIMIT", DEFAULT_SUBREQUEST_LIMIT),
    resolveSubrequestCap: int(env, "RESOLVE_SUBREQUEST_CAP", DEFAULT_RESOLVE_SUBREQUEST_CAP),
    batchMaxInputs: Math.min(100, int(env, "BATCH_MAX_INPUTS", DEFAULT_BATCH_MAX_INPUTS)),
    musicbrainzMinIntervalMs: int(
      env,
      "MUSICBRAINZ_MIN_INTERVAL_MS",
      DEFAULT_MUSICBRAINZ_MIN_INTERVAL_MS,
      0,
    ),
    gitCommit: str(env, "WHISTLE_GIT_COMMIT") ?? str(env, "GIT_COMMIT"),
    anonResolvesPerHour: int(env, "ANON_RESOLVES_PER_HOUR", DEFAULT_ANON_RESOLVES_PER_HOUR, 0),
    verifiedResolvesPerDay: int(env, "VERIFIED_RESOLVES_PER_DAY", DEFAULT_VERIFIED_RESOLVES_PER_DAY),
    gumLicensePublicKey: str(env, "GUM_LICENSE_PUBLIC_KEY"),
    sessionSecret: str(env, "SESSION_SECRET"),
    unmatchedRecheckMs: int(env, "UNMATCHED_RECHECK_SECONDS", DEFAULT_UNMATCHED_RECHECK_SECONDS) * 1000,
    degradedRecheckMs: int(env, "DEGRADED_RECHECK_SECONDS", DEFAULT_DEGRADED_RECHECK_SECONDS) * 1000,
    lookupTimeoutMs: int(env, "LOOKUP_TIMEOUT_MS", DEFAULT_LOOKUP_TIMEOUT_MS),
  };
}

export function hasAppleCatalogAuth(config: Config): boolean {
  if (config.appleMusicToken) return true;
  return Boolean(config.appleTeamId && config.appleKeyId && config.applePrivateKey);
}

export function hasTidalAuth(config: Config): boolean {
  return Boolean(config.tidalClientId && config.tidalClientSecret);
}

export function hasSpotifyAuth(config: Config): boolean {
  return Boolean(config.spotifyClientId && config.spotifyClientSecret);
}
