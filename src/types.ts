export const PLATFORMS = [
  "apple",
  "deezer",
  "tidal",
  "musicbrainz",
  "spotify",
  "ytm",
] as const;

export type Platform = (typeof PLATFORMS)[number];

export const IDENTIFIER_KINDS = [
  "isrc",
  "spotify",
  "apple",
  "deezer",
  "tidal",
  "ytm",
  "musicbrainz",
  "query",
] as const;

export type IdentifierKind = (typeof IDENTIFIER_KINDS)[number];

export const MATCH_METHODS = ["isrc", "isrc_from_fuzzy", "mb_relation", "fuzzy", "release_context", "user"] as const;
export type MatchMethod = (typeof MATCH_METHODS)[number];

export interface Recording {
  id: string;
  title: string;
  artists: string[];
  duration_ms: number | null;
  mbid: string | null;
}

export interface Identifier {
  recording_id: string;
  kind: IdentifierKind;
  value: string;
}

export interface PlatformLink {
  id: string;
  recording_id: string;
  platform: Platform;
  url: string | null;
  duration_ms: number | null;
  confidence: number;
  method: MatchMethod | null;
  verified_at: string;
  unmatched: boolean;
  skip_reason?: string | null;
}

export interface Correction {
  id: string;
  link_id: string | null;
  recording_id: string | null;
  platform: Platform | null;
  reason: "wrong" | "missing";
  submitted_at: string;
  status: "pending" | "accepted" | "rejected";
}

export interface ParsedInput {
  kind: IdentifierKind;
  value: string;
  url?: string;
  artist?: string;
  title?: string;
  album?: string;
  duration_ms?: number;
}

export interface ResolveQuery {
  isrc?: string;
  platform?: string;
  id?: string;
  url?: string;
  artist?: string;
  title?: string;
  album?: string;
  duration_ms?: number | string;
  duration?: number | string;
}

export interface TrackHit {
  platform: Platform;
  id: string;
  url: string;
  title: string;
  artists: string[];
  duration_ms: number | null;
  album?: string | null;
  isrc?: string | null;
  isrcs?: string[];
  mbid?: string | null;
}

export interface UrlRelation {
  platform: Platform;
  id: string;
  url: string;
}

export interface SearchQuery {
  title: string;
  artists: string[];
  duration_ms?: number | null;
  acceptHits?: (hits: TrackHit[]) => boolean;
}

export interface Provider {
  platform: Platform;
  enabled: boolean;
  supportsIsrcLookup: boolean;
  skipReason?: () => string | null;
  getById(id: string): Promise<TrackHit | null>;
  getByIsrc(isrc: string): Promise<TrackHit | null>;
  search(query: SearchQuery): Promise<TrackHit[]>;
}

export interface MusicBrainzProvider extends Provider {
  getByUrl(url: string): Promise<TrackHit | null>;
  getUrlRelations(mbid: string): Promise<{ relations: UrlRelation[]; isrcs: string[] }>;
}

export type ProviderMap = {
  apple: Provider;
  deezer: Provider;
  tidal: Provider;
  musicbrainz: MusicBrainzProvider;
  spotify: Provider;
  ytm: Provider;
};

export const MATCHING_RULE_VERSION = "2026-12-04.credits-release-context.1";

export type ReuseVia = "input_cache" | "isrc" | "mbid" | "platform_id" | null;

export interface QueryMatchEvidence {
  method: MatchMethod | null;
  confidence: number | null;
  reason?: string;
}

export interface SourceEvidence {
  platform: Platform;
  id: string;
  title: string;
  artists: string[];
  album: string | null;
  duration_ms: number | null;
  isrc: string | null;
}

export interface DestinationEvidence {
  platform: Platform;
  accepted: boolean;
  reason?: string | null;
  method: MatchMethod | null;
  confidence: number;
  title?: string;
  artists?: string[];
  album?: string | null;
  duration_ms?: number | null;
  isrc?: string | null;
  url?: string | null;
}

export interface ResolveEvidence {
  matching_rule_version: string;
  commit?: string;
  cached: boolean;
  recording_reused: boolean;
  reuse_via: ReuseVia;
  query_match: QueryMatchEvidence | null;
  source: SourceEvidence | null;
  destinations: DestinationEvidence[];
  providers_enabled: Platform[];
  credentials_skipped: number;
}

export type ResolutionStatus = "complete" | "degraded";

/**
 * How far to trust a stored result. `degraded` means a provider could not
 * answer, so an unmatched link may only be an outage. `expires_at` is when the
 * input is looked up again; null means the result is complete and is kept.
 */
export interface ResolutionState {
  status: ResolutionStatus;
  expires_at: string | null;
}

export interface ResolveResponse {
  resolution?: ResolutionState;
  recording: Recording;
  recording_confidence: number;
  identifiers: Array<{ kind: IdentifierKind; value: string }>;
  links: PlatformLink[];
  cached: boolean;
  evidence: ResolveEvidence;
}
