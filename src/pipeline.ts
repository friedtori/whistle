import type { D1Store, RecordingRow, Resolution, Store } from "./db.ts";
import { destinationMatchesRecording, pickFuzzyMatch, RELEASE_CONTEXT_CONFIDENCE, type FuzzyMatch } from "./fuzzy.ts";
import { HttpError, canonicalUrl, parseInput } from "./ids.ts";
import type {
  DestinationEvidence,
  IdentifierKind,
  MatchMethod,
  Platform,
  PlatformLink,
  Provider,
  ProviderMap,
  QueryMatchEvidence,
  ResolutionState,
  ResolveEvidence,
  ResolveQuery,
  ResolveResponse,
  ReuseVia,
  SourceEvidence,
  TrackHit,
} from "./types.ts";
import { MATCHING_RULE_VERSION, PLATFORMS } from "./types.ts";

const ISRC_STAGE: Platform[] = ["deezer", "apple", "tidal", "musicbrainz"];
const FUZZY_STAGE: Platform[] = ["deezer", "apple", "tidal", "ytm", "musicbrainz"];
const SEARCH_BOOTSTRAP: Platform[] = ["deezer", "apple", "tidal"];

const CONFIDENCE = {
  isrc: 0.98,
  isrc_from_fuzzy: 0.8 * 0.98,
  mb_relation: 0.9,
  user: 1,
} as const;

type IsrcOrigin = "trusted" | "fuzzy";

/** Look again after this long when an enabled listening service had no match. */
export const DEFAULT_UNMATCHED_RECHECK_MS = 60 * 60 * 1000;
/** Look again after this long when a provider could not answer. */
export const DEFAULT_DEGRADED_RECHECK_MS = 30 * 1000;

/** Platforms a listener opens. MusicBrainz is evidence, not a destination. */
const DESTINATIONS = PLATFORMS.filter((platform) => platform !== "musicbrainz");

export interface ResolveDeps {
  db: D1Store;
  providers: ProviderMap;
  /** Reported as `evidence.commit` when set (WHISTLE_GIT_COMMIT). */
  commit?: string;
  /** Settings that change what a lookup can find (storefront, country). */
  cacheNamespace?: string;
  /** Clock (ms). Injectable for tests. */
  now?: () => number;
  unmatchedRecheckMs?: number;
  degradedRecheckMs?: number;
  /** Aborts when the lookup deadline passes; provider calls stop and what was found is kept. */
  signal?: AbortSignal;
}

interface PipelineDeps extends Omit<ResolveDeps, "db"> {
  db: Store;
  /** Platforms whose provider threw during this resolve. */
  failures: Set<Platform>;
}

type Session = PipelineDeps & { destNotes: Map<Platform, DestinationEvidence> };

/**
 * Resolve one input. Storage goes through a per-resolve unit of work: reads
 * are served from one snapshot per recording and every write is committed in
 * a single D1 transaction before the response is built.
 *
 * A stored result is reused while it is current: built under the same rules
 * and provider set, and either complete or not yet due for another look.
 * Otherwise the pipeline runs again. It only searches platforms that have no
 * match, so links found earlier survive a provider outage.
 */
export async function resolveTrack(query: ResolveQuery, deps: ResolveDeps): Promise<ResolveResponse> {
  const unit = deps.db.unit();
  const failures = new Set<Platform>();
  return resolveInUnit(
    query,
    { ...deps, db: unit, failures, providers: trackFailures(deps.providers, failures, deps.signal) },
    () => unit.commit(),
  );
}

/**
 * Records which platforms failed. The pipeline catches provider errors and
 * moves on, so without this a provider that could not answer would be stored
 * as "no match". Once the deadline passes, calls fail without being made.
 */
function trackFailures(providers: ProviderMap, failures: Set<Platform>, signal?: AbortSignal): ProviderMap {
  return Object.fromEntries(PLATFORMS.map((platform) => {
    const provider = providers[platform];
    return [platform, new Proxy(provider, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== "function" || property === "skipReason") return value;
        return async (...args: unknown[]) => {
          try {
            signal?.throwIfAborted();
            return await abortable(Promise.resolve(value.apply(receiver, args)), signal);
          } catch (error) {
            failures.add(platform);
            throw error;
          }
        };
      },
    })];
  })) as ProviderMap;
}

function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    // The call itself may have tripped the deadline before we could listen.
    if (signal.aborted) {
      work.catch(() => {});
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Rules and settings a stored result depends on; a change rebuilds it. */
function resolutionVersion(deps: PipelineDeps): string {
  return `${MATCHING_RULE_VERSION}|${deps.cacheNamespace ?? ""}`;
}

function enabledProviders(providers: ProviderMap): string {
  return PLATFORMS.filter((platform) => providers[platform].enabled).join(",");
}

function resolutionState(resolution: Pick<Resolution, "status" | "expires_at">): ResolutionState {
  return {
    status: resolution.status,
    expires_at: resolution.expires_at == null ? null : new Date(resolution.expires_at).toISOString(),
  };
}

async function resolveInUnit(
  query: ResolveQuery,
  deps: PipelineDeps,
  commit: () => Promise<void>,
): Promise<ResolveResponse> {
  const parsed = parseInput(query);
  const session: Session = { ...deps, destNotes: new Map() };
  const now = deps.now ? deps.now() : Date.now();
  const version = resolutionVersion(deps);
  const providerSet = enabledProviders(deps.providers);
  const stored = await deps.db.lookupInput(parsed.kind, parsed.value, version);
  const prior = stored.resolution;
  if (
    prior &&
    prior.version === version &&
    prior.providers === providerSet &&
    (prior.expires_at == null || prior.expires_at > now)
  ) {
    const cached = await deps.db.findRecordingById(prior.recording_id);
    if (cached) {
      return {
        ...(await present(deps.db, cached, true, {
          providers: deps.providers,
          commit: deps.commit,
          recordingReused: true,
          reuseVia: "input_cache",
          queryMatch: queryMatchFromRecording(deps.db, cached, parsed.kind),
        })),
        resolution: resolutionState(prior),
      };
    }
  }
  // A recording last built under other rules, or stored before results
  // carried their rules, is rebuilt: its links are dropped so every platform
  // is judged again. A result that is only due for another look keeps them.
  const outdated = new Set<string>();
  if (prior && prior.version !== version) outdated.add(prior.recording_id);
  if (stored.owner && !stored.owner.current) outdated.add(stored.owner.recordingId);
  for (const recordingId of outdated) await deps.db.resetRecording(recordingId);

  let source: TrackHit | null = null;
  let fuzzyScore: number | undefined;
  let bootstrapMethod: FuzzyMatch["method"] | undefined;
  if (parsed.kind === "query") {
    const picked = await bootstrapFromSearch(parsed, deps.providers);
    source = picked?.hit ?? null;
    fuzzyScore = picked?.confidence;
    bootstrapMethod = picked?.method;
  } else {
    source = await fetchSource(
      { kind: parsed.kind, value: parsed.value, url: parsed.url },
      deps.providers,
    );
  }
  if (!source) {
    if (deps.signal?.aborted) {
      throw new HttpError(504, "lookup_timeout", "Lookup deadline exceeded");
    }
    if (deps.failures.size > 0) {
      throw new HttpError(503, "provider_unavailable", "Providers are temporarily unavailable; retry later");
    }
    throw new HttpError(
      404,
      "not_found",
      parsed.kind === "query"
        ? `No fuzzy match for "${parsed.artist} – ${parsed.title}"`
        : `Could not resolve ${parsed.kind}:${parsed.value}`,
    );
  }

  const originConfidence = originConfidenceForInput(parsed.kind, source, fuzzyScore);
  const found = await findOrCreateRecording(deps.db, source, originConfidence);
  const recording = found.recording;
  await deps.db.addIdentifier(recording.id, parsed.kind, parsed.value);
  const sourceMethod = bootstrapMethod ?? methodForSource(parsed.kind, source);
  const sourceConfidence =
    parsed.kind === "query" ? fuzzyScore : parsed.kind === source.platform ? 1 : undefined;
  await rememberHit(deps.db, recording.id, source, sourceMethod, sourceConfidence);
  noteDestination(session, source, true, sourceMethod, sourceConfidence ?? (isFuzzyMethod(sourceMethod) ? fuzzyScore : undefined));

  const isrcs = new IsrcBag();
  if (parsed.kind === "isrc") isrcs.add([parsed.value], "trusted");
  isrcs.add(
    collectIsrcs(source),
    isFuzzyMethod(sourceMethod) || parsed.kind === "query" ? "fuzzy" : "trusted",
  );
  for (const isrc of isrcs.trusted()) await deps.db.addIdentifier(recording.id, "isrc", isrc);

  const triedIsrcs = new Set<string>();
  await runIsrcStage(session, recording.id, isrcs, triedIsrcs);
  await runMbStage(session, recording.id, isrcs, source);
  await runIsrcStage(session, recording.id, isrcs, triedIsrcs);
  await runFuzzyStage(session, recording.id, source);
  await runSpotifyLast(session, recording.id, isrcs, source, triedIsrcs);
  await fillUnmatched(session, recording.id);

  const unmatched = new Set(
    (await deps.db.listLinks(recording.id)).filter((link) => link.unmatched).map((link) => link.platform),
  );
  const missing = DESTINATIONS.some((platform) => unmatched.has(platform) && deps.providers[platform].enabled);
  // A failure matters only where it could have changed the answer: on a
  // platform left unmatched, or on MusicBrainz while a destination is missing.
  const degraded = [...deps.failures].some((platform) =>
    platform === "musicbrainz" ? missing : unmatched.has(platform),
  );
  const resolution: Resolution = {
    recording_id: recording.id,
    version,
    providers: providerSet,
    status: degraded ? "degraded" : "complete",
    expires_at: degraded
      ? now + (deps.degradedRecheckMs ?? DEFAULT_DEGRADED_RECHECK_MS)
      : missing
        ? now + (deps.unmatchedRecheckMs ?? DEFAULT_UNMATCHED_RECHECK_MS)
        : null,
  };
  await deps.db.saveResolution({ ...resolution, kind: parsed.kind, value: parsed.value, resolved_at: now });

  await commit();
  const latest = (await deps.db.findRecordingById(recording.id))!;
  return {
    ...(await present(deps.db, latest, false, {
      providers: deps.providers,
      commit: deps.commit,
      recordingReused: found.reused,
      reuseVia: found.reuseVia,
      source,
      queryMatch: {
        method: sourceMethod,
        confidence: sourceConfidence ?? originConfidence,
      },
      destNotes: session.destNotes,
    })),
    resolution: resolutionState(resolution),
  };
}

async function fetchSource(
  parsed: { kind: Exclude<IdentifierKind, "query">; value: string; url?: string },
  providers: ProviderMap,
): Promise<TrackHit | null> {
  if (parsed.kind === "isrc") {
    for (const platform of [...ISRC_STAGE, "spotify"] as Platform[]) {
      const provider = providers[platform];
      if (!provider.enabled || !provider.supportsIsrcLookup) continue;
      try {
        const hit = await provider.getByIsrc(parsed.value);
        if (hit) return hit;
      } catch (err) {
        warn(platform, "getByIsrc", err);
      }
    }
    return null;
  }

  const provider = providers[parsed.kind];
  if (provider.enabled) {
    try {
      const hit = await provider.getById(parsed.value);
      if (hit) return hit;
    } catch (err) {
      warn(parsed.kind, "getById", err);
    }
  }

  const url = parsed.url ?? canonicalUrl(parsed.kind, parsed.value);
  try {
    const viaMb = await providers.musicbrainz.getByUrl(url);
    if (viaMb) return viaMb;
  } catch (err) {
    warn("musicbrainz", "getByUrl", err);
  }
  return null;
}

function originConfidenceForInput(
  kind: IdentifierKind,
  source: TrackHit,
  fuzzyScore?: number,
): number {
  if (kind === "query") return fuzzyScore ?? 0.65;
  if (kind === "isrc") return CONFIDENCE.isrc;
  if (kind === source.platform) return 1;
  return CONFIDENCE.mb_relation;
}

async function findOrCreateRecording(
  db: Store,
  source: TrackHit,
  originConfidence: number,
): Promise<{ recording: RecordingRow; reused: boolean; reuseVia: ReuseVia }> {
  if (source.isrc) {
    const byIsrc = await db.findRecordingByIdentifier("isrc", source.isrc.toUpperCase().replace(/[-\s]/g, ""));
    if (byIsrc) {
      if (destinationMatchesRecording(byIsrc, source)) {
        await db.setOriginConfidence(byIsrc.id, originConfidence);
        return { recording: byIsrc, reused: true, reuseVia: "isrc" };
      }
    }
  }
  if (source.mbid) {
    const byMbid = await db.findRecordingByMbid(source.mbid) ?? await db.findRecordingByIdentifier("musicbrainz", source.mbid);
    if (byMbid && destinationMatchesRecording(byMbid, source)) {
      if (!byMbid.mbid) await db.updateRecording(byMbid.id, { mbid: source.mbid });
      await db.setOriginConfidence(byMbid.id, originConfidence);
      return { recording: byMbid, reused: true, reuseVia: "mbid" };
    }
  }
  if (source.platform !== "musicbrainz") {
    const byId = await db.findRecordingByIdentifier(source.platform, source.id);
    if (byId && destinationMatchesRecording(byId, source)) {
      await db.setOriginConfidence(byId.id, originConfidence);
      return { recording: byId, reused: true, reuseVia: "platform_id" };
    }
  }
  return {
    recording: await db.createRecording({
      title: source.title,
      artists: source.artists,
      duration_ms: source.duration_ms,
      mbid: source.mbid ?? null,
      origin_confidence: originConfidence,
    }),
    reused: false,
    reuseVia: null,
  };
}

async function rememberHit(
  db: Store,
  recordingId: string,
  hit: TrackHit,
  method: MatchMethod,
  confidence?: number,
): Promise<void> {
  if (hit.platform !== "musicbrainz") {
    await db.addIdentifier(recordingId, hit.platform, hit.id);
  } else {
    await db.addIdentifier(recordingId, "musicbrainz", hit.id);
    await db.updateRecording(recordingId, { mbid: hit.id });
  }
  if (!isFuzzyMethod(method) && method !== "isrc_from_fuzzy") {
    for (const isrc of collectIsrcs(hit)) {
      await db.addIdentifier(recordingId, "isrc", isrc);
    }
  }
  if (hit.mbid) await db.updateRecording(recordingId, { mbid: hit.mbid });
  const resolvedConfidence =
    confidence ??
    (method === "release_context"
      ? RELEASE_CONTEXT_CONFIDENCE
      : method === "fuzzy"
        ? 0.65
        : CONFIDENCE[method as keyof typeof CONFIDENCE] ?? 0.9);
  await db.upsertLink({
    recordingId,
    platform: hit.platform,
    url: hit.url,
    duration_ms: hit.duration_ms,
    confidence: resolvedConfidence,
    method,
    unmatched: false,
  });
}

/** Title/credit matches: no identifier backs them, so their ISRCs are not trusted. */
function isFuzzyMethod(method: MatchMethod | null | undefined): boolean {
  return method === "fuzzy" || method === "release_context";
}

function methodForSource(kind: IdentifierKind, source: TrackHit): MatchMethod {
  if (kind === "query") return "fuzzy";
  if (kind === "isrc") return "isrc";
  if (source.platform === "musicbrainz" && kind !== "musicbrainz") return "mb_relation";
  if (kind === source.platform) return "isrc";
  return "mb_relation";
}

async function bootstrapFromSearch(
  parsed: { artist?: string; title?: string; album?: string; duration_ms?: number },
  providers: ProviderMap,
): Promise<FuzzyMatch | null> {
  const artist = parsed.artist?.trim() ?? "";
  const title = parsed.title?.trim() ?? "";
  const album = parsed.album?.trim() || undefined;
  const duration_ms = parsed.duration_ms ?? null;
  if (!artist || !title || duration_ms == null) return null;

  const probe = { title, duration_ms, album, artists: artist };
  for (const platform of SEARCH_BOOTSTRAP) {
    const provider = providers[platform];
    if (!provider.enabled) continue;
    try {
      const hits = await provider.search({
        title,
        artists: [artist],
        duration_ms,
        acceptHits: (candidates) =>
          pickFuzzyMatch(probe, candidates) !== null,
      });
      const picked = pickFuzzyMatch(probe, hits);
      if (picked) return picked;
    } catch (err) {
      warn(platform, "search", err);
    }
  }
  return null;
}

async function runIsrcStage(
  deps: Session,
  recordingId: string,
  isrcs: IsrcBag,
  tried: Set<string>,
): Promise<void> {
  if (isrcs.size === 0) return;
  for (const platform of ISRC_STAGE) {
    if (await hasMatch(deps.db, recordingId, platform)) continue;
    const provider = deps.providers[platform];
    if (!provider.enabled || !provider.supportsIsrcLookup) continue;
    const trusted = await firstIsrcHit(provider, isrcs.trusted(), platform, tried);
    if (trusted) {
      if (await acceptDestinationHit(deps, recordingId, trusted, "isrc")) {
        isrcs.add(collectIsrcs(trusted), "trusted");
        continue;
      }
    }
    const derived = await firstIsrcHit(provider, isrcs.fuzzy(), platform, tried);
    if (derived) {
      if (await acceptDestinationHit(deps, recordingId, derived, "isrc_from_fuzzy")) {
        isrcs.add(collectIsrcs(derived), "fuzzy");
      }
    }
  }
}

async function runMbStage(
  deps: Session,
  recordingId: string,
  isrcs: IsrcBag,
  source: TrackHit,
): Promise<void> {
  const mb = deps.providers.musicbrainz;
  if (!mb.enabled) return;

  let recording = (await deps.db.findRecordingById(recordingId))!;
  let mbid = recording.mbid;
  // An mbid attached earlier in this resolve by a fuzzy or isrc_from_fuzzy MB
  // hop keeps that provenance; otherwise its sibling ISRCs would be laundered
  // into trusted ISRCs and surface as `method: "isrc"` at 0.98.
  const mbLink = (await deps.db.listLinks(recordingId)).find((link) => link.platform === "musicbrainz" && !link.unmatched);
  const mbLinkFuzzy = isFuzzyMethod(mbLink?.method) || mbLink?.method === "isrc_from_fuzzy";
  let mbOrigin: IsrcOrigin | null = mbid ? (mbLinkFuzzy ? "fuzzy" : "trusted") : null;

  if (!mbid) {
    for (const isrc of isrcs.trusted()) {
      try {
        const hit = await mb.getByIsrc(isrc);
        if (hit?.mbid) {
          if (!await acceptDestinationHit(deps, recordingId, hit, "isrc")) continue;
          isrcs.add(collectIsrcs(hit), "trusted");
          mbid = hit.mbid;
          mbOrigin = "trusted";
          break;
        }
      } catch (err) {
        warn("musicbrainz", "getByIsrc", err);
      }
    }
  }

  if (!mbid) {
    try {
      const mbProbe = {
        title: source.title,
        duration_ms: source.duration_ms,
        album: source.album,
        artists: source.artists,
      };
      const hits = await mb.search({
        title: source.title,
        artists: source.artists,
        duration_ms: source.duration_ms,
        acceptHits: (candidates) =>
          pickFuzzyMatch(mbProbe, candidates) !== null,
      });
      const picked = pickFuzzyMatch(mbProbe, hits);
      if (picked && await acceptDestinationHit(deps, recordingId, picked.hit, picked.method, picked.confidence)) {
        isrcs.add(collectIsrcs(picked.hit), "fuzzy");
        mbid = picked.hit.mbid ?? picked.hit.id;
        mbOrigin = "fuzzy";
      } else {
        await noteContradictoryHits(deps, recordingId, "musicbrainz", hits);
      }
    } catch (err) {
      warn("musicbrainz", "search", err);
    }
  }

  if (!mbid) return;

  try {
    const { relations, isrcs: siblingIsrcs } = await mb.getUrlRelations(mbid);
    isrcs.add(siblingIsrcs, mbOrigin ?? "fuzzy");
    for (const rel of relations) {
      if (await hasMatch(deps.db, recordingId, rel.platform)) continue;
      const dest = deps.providers[rel.platform];
      if (dest?.enabled) {
        try {
          const destHit = await dest.getById(rel.id);
          if (!destHit) continue;
          const selected = (await deps.db.findRecordingById(recordingId))!;
          if (!destinationMatchesRecording(selected, destHit)) {
            noteDestination(deps, destHit, false, "mb_relation", 0, "destination_mismatch");
            await markUnmatched(deps.db, recordingId, rel.platform, "destination_mismatch");
            continue;
          }
        } catch (err) {
          warn(rel.platform, "getById", err);
          continue;
        }
      }
      await deps.db.addIdentifier(recordingId, rel.platform, rel.id);
      await deps.db.upsertLink({
        recordingId,
        platform: rel.platform,
        url: rel.url,
        duration_ms: source.duration_ms,
        confidence: CONFIDENCE.mb_relation,
        method: "mb_relation",
        unmatched: false,
      });
    }
  } catch (err) {
    warn("musicbrainz", "getUrlRelations", err);
  }

  recording = (await deps.db.findRecordingById(recordingId))!;
  if (recording.mbid && !await hasMatch(deps.db, recordingId, "musicbrainz")) {
    await deps.db.upsertLink({
      recordingId,
      platform: "musicbrainz",
      url: canonicalUrl("musicbrainz", recording.mbid),
      duration_ms: recording.duration_ms,
      confidence: CONFIDENCE.isrc,
      method: "isrc",
      unmatched: false,
    });
  }
}

async function runFuzzyStage(deps: Session, recordingId: string, source: TrackHit): Promise<void> {
  const recording = (await deps.db.findRecordingById(recordingId))!;
  const artists = recording.artists.length ? recording.artists : source.artists;
  const probe = {
    title: recording.title || source.title,
    duration_ms: recording.duration_ms ?? source.duration_ms,
    album: source.album,
    artists,
  };
  // These searches share one probe and learn nothing from each other, so they
  // run together. Results are applied in stage order, so which search finishes
  // first cannot change identifier order or which provider supplies the MBID.
  const pending: Platform[] = [];
  for (const platform of FUZZY_STAGE) {
    if (await hasMatch(deps.db, recordingId, platform)) continue;
    if (deps.providers[platform].enabled) pending.push(platform);
  }
  const searches = await Promise.all(pending.map(async (platform) => {
    try {
      return await deps.providers[platform].search({
        title: probe.title,
        artists,
        duration_ms: probe.duration_ms,
        acceptHits: (candidates) =>
          pickFuzzyMatch(probe, candidates) !== null,
      });
    } catch (err) {
      warn(platform, "search", err);
      return null;
    }
  }));
  for (const [index, platform] of pending.entries()) {
    const hits = searches[index];
    if (!hits) continue;
    const picked = pickFuzzyMatch(probe, hits);
    if (picked) {
      await acceptDestinationHit(deps, recordingId, picked.hit, picked.method, picked.confidence);
    } else {
      await noteContradictoryHits(deps, recordingId, platform, hits);
    }
  }
}

async function runSpotifyLast(
  deps: Session,
  recordingId: string,
  isrcs: IsrcBag,
  source: TrackHit,
  tried: Set<string>,
): Promise<void> {
  if (await hasMatch(deps.db, recordingId, "spotify")) return;
  const provider = deps.providers.spotify;
  if (!provider.enabled) return;

  if (provider.supportsIsrcLookup) {
    const trusted = await firstIsrcHit(provider, isrcs.trusted(), "spotify", tried);
    if (trusted && await acceptDestinationHit(deps, recordingId, trusted, "isrc")) {
      return;
    }
    const derived = await firstIsrcHit(provider, isrcs.fuzzy(), "spotify", tried);
    if (derived && await acceptDestinationHit(deps, recordingId, derived, "isrc_from_fuzzy")) {
      return;
    }
  }

  const recording = (await deps.db.findRecordingById(recordingId))!;
  try {
    const artists = recording.artists.length ? recording.artists : source.artists;
    const probe = {
      title: recording.title || source.title,
      duration_ms: recording.duration_ms ?? source.duration_ms,
      album: source.album,
      artists,
    };
    const hits = await provider.search({
      title: probe.title,
      artists,
      duration_ms: probe.duration_ms,
      acceptHits: (candidates) =>
        pickFuzzyMatch(probe, candidates) !== null,
    });
    const picked = pickFuzzyMatch(probe, hits);
    if (picked) {
      await acceptDestinationHit(deps, recordingId, picked.hit, picked.method, picked.confidence);
    } else {
      await noteContradictoryHits(deps, recordingId, "spotify", hits);
    }
  } catch (err) {
    warn("spotify", "search", err);
  }
}

async function fillUnmatched(deps: Session, recordingId: string): Promise<void> {
  const existing = new Map((await deps.db.listLinks(recordingId)).map((link) => [link.platform, link]));
  for (const platform of PLATFORMS) {
    const current = existing.get(platform);
    if (current && !current.unmatched) continue;
    if (current?.skip_reason === "destination_mismatch") continue;
    const provider = deps.providers[platform];
    await deps.db.upsertLink({
      recordingId,
      platform,
      url: null,
      duration_ms: null,
      confidence: 0,
      method: null,
      unmatched: true,
      skip_reason:
        provider.skipReason?.() ??
        (!provider.enabled
          ? "credentials_missing"
          : deps.failures.has(platform)
            ? "provider_unavailable"
            : "unmatched"),
    });
  }
}

function collectIsrcs(hit: TrackHit): string[] {
  return uniqueIsrcs([hit.isrc, ...(hit.isrcs ?? [])]);
}

class IsrcBag {
  private readonly origins = new Map<string, IsrcOrigin>();

  get size(): number {
    return this.origins.size;
  }

  add(values: Array<string | null | undefined> | string[], origin: IsrcOrigin): void {
    for (const value of uniqueIsrcs(values)) {
      if (this.origins.get(value) === "trusted") continue;
      this.origins.set(value, origin);
    }
  }

  trusted(): string[] {
    return this.list("trusted");
  }

  fuzzy(): string[] {
    return this.list("fuzzy");
  }

  private list(origin: IsrcOrigin): string[] {
    return [...this.origins.entries()].filter(([, value]) => value === origin).map(([isrc]) => isrc);
  }
}

function uniqueIsrcs(values: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (!value) continue;
    const normalized = value.toUpperCase().replace(/[-\s]/g, "");
    if (normalized && !out.includes(normalized)) out.push(normalized);
  }
  return out;
}

async function hasMatch(db: Store, recordingId: string, platform: Platform): Promise<boolean> {
  return (await db.listLinks(recordingId)).some((link) => link.platform === platform && !link.unmatched);
}

async function firstIsrcHit(
  provider: Provider,
  isrcs: string[],
  platform: Platform,
  tried: Set<string>,
): Promise<TrackHit | null> {
  for (const isrc of isrcs) {
    const key = `${platform}:${isrc}`;
    if (tried.has(key)) continue;
    tried.add(key);
    try {
      const hit = await provider.getByIsrc(isrc);
      if (hit) return hit;
    } catch (err) {
      warn(platform, "getByIsrc", err);
    }
  }
  return null;
}

async function acceptDestinationHit(
  deps: Session,
  recordingId: string,
  hit: TrackHit,
  method: MatchMethod,
  confidence?: number,
): Promise<boolean> {
  const recording = (await deps.db.findRecordingById(recordingId))!;
  if (!destinationMatchesRecording(recording, hit, { sameRelease: method === "release_context" })) {
    noteDestination(deps, hit, false, method, 0, "destination_mismatch");
    await markUnmatched(deps.db, recordingId, hit.platform, "destination_mismatch");
    return false;
  }
  await rememberHit(deps.db, recordingId, hit, method, confidence);
  noteDestination(deps, hit, true, method, confidence);
  return true;
}

async function noteContradictoryHits(
  deps: Session,
  recordingId: string,
  platform: Platform,
  hits: TrackHit[],
): Promise<void> {
  if (hits.length === 0 || await hasMatch(deps.db, recordingId, platform)) return;
  const recording = (await deps.db.findRecordingById(recordingId))!;
  const mismatch = hits.find((candidate) => !destinationMatchesRecording(recording, candidate));
  if (!hits.some((candidate) => destinationMatchesRecording(recording, candidate))) {
    if (mismatch) noteDestination(deps, mismatch, false, "fuzzy", 0, "destination_mismatch");
    await markUnmatched(deps.db, recordingId, platform, "destination_mismatch");
  }
}


function noteDestination(
  session: Session,
  hit: TrackHit,
  accepted: boolean,
  method: MatchMethod | null,
  confidence?: number,
  reason?: string | null,
): void {
  session.destNotes.set(hit.platform, {
    platform: hit.platform,
    accepted,
    reason: reason ?? null,
    method: accepted ? method : null,
    confidence: accepted ? (confidence ?? 0) : 0,
    title: hit.title,
    artists: hit.artists,
    album: hit.album ?? null,
    duration_ms: hit.duration_ms,
    isrc: hit.isrc ?? null,
    url: hit.url,
  });
}

async function markUnmatched(db: Store, recordingId: string, platform: Platform, skipReason: string): Promise<void> {
  if (await hasMatch(db, recordingId, platform)) return;
  await db.upsertLink({
    recordingId,
    platform,
    url: null,
    duration_ms: null,
    confidence: 0,
    method: null,
    unmatched: true,
    skip_reason: skipReason,
  });
}

export interface PresentExtras {
  providers?: ProviderMap;
  commit?: string;
  recordingReused?: boolean;
  reuseVia?: ReuseVia;
  source?: TrackHit | null;
  queryMatch?: QueryMatchEvidence | null;
  destNotes?: Map<Platform, DestinationEvidence>;
}

export async function present(
  db: Store,
  recording: RecordingRow,
  cached: boolean,
  extras: PresentExtras = {},
): Promise<ResolveResponse> {
  const identifiers = (await db.listIdentifiers(recording.id)).map(({ kind, value }) => ({ kind, value }));
  const links = completeLinks(await db.listLinks(recording.id));
  return {
    recording: {
      id: recording.id,
      title: recording.title,
      artists: recording.artists,
      duration_ms: recording.duration_ms,
      mbid: recording.mbid,
    },
    recording_confidence: await recordingConfidence(db, recording),
    identifiers,
    links,
    cached,
    evidence: await buildEvidence(db, recording, links, cached, extras),
  };
}

async function buildEvidence(
  db: Store,
  recording: RecordingRow,
  links: PlatformLink[],
  cached: boolean,
  extras: PresentExtras,
): Promise<ResolveEvidence> {
  const providersEnabled = extras.providers
    ? PLATFORMS.filter((platform) => extras.providers![platform].enabled)
    : PLATFORMS.filter((platform) => {
        const link = links.find((item) => item.platform === platform);
        return link?.skip_reason !== "credentials_missing";
      });
  const credentialsSkipped = extras.providers
    ? PLATFORMS.filter((platform) => {
        const provider = extras.providers![platform];
        return provider.skipReason?.() === "credentials_missing" || !provider.enabled;
      }).length
    : links.filter((link) => link.skip_reason === "credentials_missing").length;

  const evidence: ResolveEvidence = {
    matching_rule_version: MATCHING_RULE_VERSION,
    cached,
    recording_reused: extras.recordingReused ?? false,
    reuse_via: extras.reuseVia ?? null,
    query_match: extras.queryMatch ?? queryMatchFromRecording(db, recording),
    source: extras.source ? sourceEvidenceFromHit(extras.source) : await sourceEvidenceFromRecording(db, recording),
    destinations: buildDestinations(links, extras.destNotes),
    providers_enabled: providersEnabled,
    credentials_skipped: credentialsSkipped,
  };
  if (extras.commit) evidence.commit = extras.commit;
  return evidence;
}

function sourceEvidenceFromHit(hit: TrackHit): SourceEvidence {
  return {
    platform: hit.platform,
    id: hit.id,
    title: hit.title,
    artists: hit.artists,
    album: hit.album ?? null,
    duration_ms: hit.duration_ms,
    isrc: hit.isrc ?? null,
  };
}

async function sourceEvidenceFromRecording(db: Store, recording: RecordingRow): Promise<SourceEvidence | null> {
  const identifiers = await db.listIdentifiers(recording.id);
  const links = await db.listLinks(recording.id);
  const platformId = identifiers.find((id) => id.kind !== "isrc" && id.kind !== "query");
  const isrc = identifiers.find((id) => id.kind === "isrc");
  const link =
    (platformId
      ? links.find((item) => item.platform === platformId.kind && !item.unmatched)
      : undefined) ?? links.find((item) => !item.unmatched);
  if (!platformId && !link) return null;
  return {
    platform: (platformId?.kind as Platform | undefined) ?? link!.platform,
    id: platformId?.value ?? "",
    title: recording.title,
    artists: recording.artists,
    album: null,
    duration_ms: recording.duration_ms,
    isrc: isrc?.value ?? null,
  };
}

function queryMatchFromRecording(
  _db: Store,
  _recording: RecordingRow,
  kind?: IdentifierKind,
): QueryMatchEvidence {
  if (kind === "query") {
    return { method: "fuzzy", confidence: null, reason: "reconstructed_from_cache" };
  }
  if (kind === "isrc") {
    return { method: "isrc", confidence: null, reason: "reconstructed_from_cache" };
  }
  return { method: null, confidence: null, reason: "reconstructed_from_cache" };
}

function buildDestinations(
  links: PlatformLink[],
  notes?: Map<Platform, DestinationEvidence>,
): DestinationEvidence[] {
  return PLATFORMS.map((platform) => {
    const link = links.find((item) => item.platform === platform);
    const note = notes?.get(platform);
    if (note) {
      return {
        ...note,
        accepted: link ? !link.unmatched : note.accepted,
        method: link && !link.unmatched ? link.method : note.method,
        confidence: link && !link.unmatched ? link.confidence : note.confidence,
        reason: link?.skip_reason ?? note.reason,
        duration_ms: link?.duration_ms ?? note.duration_ms,
        url: link && !link.unmatched ? link.url : (note.url ?? link?.url ?? null),
      };
    }
    return {
      platform,
      accepted: link ? !link.unmatched : false,
      reason: link?.skip_reason ?? null,
      method: link?.method ?? null,
      confidence: link?.confidence ?? 0,
      url: link?.url ?? null,
      duration_ms: link?.duration_ms ?? null,
    };
  });
}

async function recordingConfidence(db: Store, recording: RecordingRow): Promise<number> {
  if (recording.origin_confidence != null) return recording.origin_confidence;
  const identifiers = await db.listIdentifiers(recording.id);
  const links = await db.listLinks(recording.id);
  if (identifiers.some((id) => id.kind === "query")) {
    const fuzzy = links.find((link) => isFuzzyMethod(link.method) && !link.unmatched);
    return fuzzy?.confidence ?? 0.65;
  }
  const direct = identifiers.some(
    (id) =>
      id.kind !== "isrc" &&
      id.kind !== "query" &&
      links.some((link) => link.platform === id.kind && !link.unmatched && link.confidence === 1),
  );
  return direct ? 1 : 0.98;
}

function completeLinks(links: PlatformLink[]): PlatformLink[] {
  const byPlatform = new Map(links.map((link) => [link.platform, link]));
  return PLATFORMS.map((platform) => {
    const link = byPlatform.get(platform);
    if (link) return link;
    return {
      id: `missing-${platform}`,
      recording_id: links[0]?.recording_id ?? "",
      platform,
      url: null,
      duration_ms: null,
      confidence: 0,
      method: null,
      verified_at: new Date().toISOString(),
      unmatched: true,
      skip_reason: "unmatched",
    };
  });
}

function warn(platform: string, op: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  console.warn(`[whistle] ${platform}.${op} failed: ${message}`);
}
