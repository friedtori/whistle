import { afterEach, describe, expect, it, vi } from "vitest";
import type { D1Store } from "../src/db.ts";
import {
  DEFAULT_DEGRADED_RECHECK_MS as DEGRADED_MS,
  DEFAULT_UNMATCHED_RECHECK_MS as UNMATCHED_MS,
  resolveTrack,
} from "../src/pipeline.ts";
import { BLINDING_LIGHTS as track, freshStore, hit, mockProviders, stubProvider } from "./helpers.ts";

afterEach(() => vi.restoreAllMocks());

const query = { platform: "deezer", id: track.ids.deezer };
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

/** Deezer is the source; Apple answers by ISRC unless a test replaces it. */
function providers() {
  return mockProviders({
    deezer: stubProvider("deezer", {
      byId: { [track.ids.deezer]: hit("deezer") },
      byIsrc: { [track.isrc]: hit("deezer") },
    }),
    apple: stubProvider("apple", { byIsrc: { [track.isrc]: hit("apple") } }),
  });
}

async function resolutionRow(db: D1Store, kind: string, value: string) {
  return db.db.prepare("SELECT * FROM resolutions WHERE kind = ? AND value = ?").bind(kind, value).first<{
    recording_id: string;
    version: string;
    status: string;
    expires_at: number | null;
  }>();
}

const link = (result: Awaited<ReturnType<typeof resolveTrack>>, platform: string) =>
  result.links.find((item) => item.platform === platform)!;

describe("stored results", () => {
  it("keeps a complete result without looking again", async () => {
    const db = await freshStore(), p = providers();
    let now = 1000;
    const deps = { db, providers: p, now: () => now };
    const first = await resolveTrack(query, deps);
    expect(first.cached).toBe(false);
    expect(first.resolution).toEqual({ status: "complete", expires_at: null });
    const source = vi.spyOn(p.deezer, "getById");
    now += YEAR_MS;
    const later = await resolveTrack(query, deps);
    expect(later.cached).toBe(true);
    expect(later.resolution).toEqual({ status: "complete", expires_at: null });
    expect(source).not.toHaveBeenCalled();
  });

  it("does not count MusicBrainz as a missing destination, or its outage as a degraded result", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = await freshStore(), p = providers();
    p.musicbrainz.getByIsrc = async () => { throw new Error("gate busy"); };
    p.musicbrainz.search = async () => { throw new Error("gate busy"); };
    const result = await resolveTrack(query, { db, providers: p });
    expect(link(result, "musicbrainz").unmatched).toBe(true);
    expect(result.resolution).toEqual({ status: "complete", expires_at: null });
  });

  it("looks again for a missing service, then keeps the completed result", async () => {
    const db = await freshStore(), p = providers();
    let now = 1000;
    const deps = { db, providers: p, now: () => now };
    p.apple.getByIsrc = async () => null;
    const first = await resolveTrack(query, deps);
    expect(link(first, "apple")).toMatchObject({ unmatched: true, skip_reason: "unmatched" });
    expect(first.resolution).toEqual({ status: "complete", expires_at: new Date(now + UNMATCHED_MS).toISOString() });

    p.apple.getByIsrc = async () => hit("apple");
    now += UNMATCHED_MS - 1;
    expect((await resolveTrack(query, deps)).cached).toBe(true);
    now += 1;
    const second = await resolveTrack(query, deps);
    expect(second.cached).toBe(false);
    expect(second.recording.id).toBe(first.recording.id);
    expect(link(second, "apple")).toMatchObject({ unmatched: false, url: track.urls.apple });
    expect(second.resolution).toEqual({ status: "complete", expires_at: null });
    // Links found earlier are kept as they were.
    expect(link(second, "deezer")).toEqual(link(first, "deezer"));
  });

  it("does not make a temporary failure a permanent miss", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = await freshStore(), p = providers();
    let now = 1000;
    const deps = { db, providers: p, now: () => now };
    p.apple.getByIsrc = async () => { throw new Error("outage"); };
    const first = await resolveTrack(query, deps);
    expect(first.resolution).toEqual({ status: "degraded", expires_at: new Date(now + DEGRADED_MS).toISOString() });
    expect(link(first, "apple")).toMatchObject({ unmatched: true, skip_reason: "provider_unavailable" });

    p.apple.getByIsrc = async () => hit("apple");
    expect((await resolveTrack(query, deps)).cached).toBe(true);
    now += DEGRADED_MS;
    const second = await resolveTrack(query, deps);
    expect(link(second, "apple").unmatched).toBe(false);
    expect(second.resolution).toEqual({ status: "complete", expires_at: null });
  });

  it("keeps links found earlier when a later look hits an outage", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = await freshStore(), p = providers();
    p.tidal = stubProvider("tidal");
    let now = 1000;
    const deps = { db, providers: p, now: () => now };
    const first = await resolveTrack(query, deps);
    expect(link(first, "tidal")).toMatchObject({ unmatched: true, skip_reason: "unmatched" });

    const apple = vi.spyOn(p.apple, "getByIsrc");
    p.tidal.getByIsrc = async () => { throw new Error("outage"); };
    p.tidal.search = async () => { throw new Error("outage"); };
    now += UNMATCHED_MS;
    const second = await resolveTrack(query, deps);
    expect(second.resolution?.status).toBe("degraded");
    expect(link(second, "tidal")).toMatchObject({ unmatched: true, skip_reason: "provider_unavailable" });
    expect(link(second, "apple")).toEqual(link(first, "apple"));
    // A matched platform is not asked again.
    expect(apple).not.toHaveBeenCalled();
  });

  it("answers 503 when the source cannot be fetched, stores nothing, and succeeds later", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = await freshStore(), p = providers();
    p.deezer.getById = async () => { throw new Error("timeout"); };
    await expect(resolveTrack(query, { db, providers: p })).rejects.toMatchObject({
      status: 503,
      code: "provider_unavailable",
    });
    expect(await db.findRecordingByIdentifier("deezer", track.ids.deezer)).toBeNull();
    expect(await resolutionRow(db, "deezer", track.ids.deezer)).toBeNull();
    p.deezer.getById = async () => hit("deezer");
    expect((await resolveTrack(query, { db, providers: p })).cached).toBe(false);
  });

  it("still answers 404 when every provider answered and none has the track", async () => {
    const db = await freshStore(), p = providers();
    p.deezer.getById = async () => null;
    await expect(resolveTrack(query, { db, providers: p })).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("rebuilds results stored before rules were recorded, without resurrecting old links in an outage", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = await freshStore(), p = providers();
    const legacy = await db.createRecording({
      title: track.title,
      artists: track.artists,
      duration_ms: track.duration_ms,
      mbid: null,
    });
    await db.addIdentifier(legacy.id, "deezer", track.ids.deezer);
    await db.upsertLink({
      recordingId: legacy.id,
      platform: "apple",
      url: "https://wrong.invalid",
      duration_ms: track.duration_ms,
      confidence: 1,
      method: "fuzzy",
      unmatched: false,
    });
    p.apple.getByIsrc = async () => { throw new Error("outage"); };
    const result = await resolveTrack(query, { db, providers: p });
    expect(result.cached).toBe(false);
    expect(result.recording.id).toBe(legacy.id);
    expect(link(result, "apple")).toMatchObject({ unmatched: true, url: null, skip_reason: "provider_unavailable" });
  });

  it("rebuilds every link when the matching rules change", async () => {
    const db = await freshStore(), p = providers();
    const first = await resolveTrack(query, { db, providers: p });
    await db.db.prepare("UPDATE resolutions SET version = 'old-rules'").run();
    await db.db
      .prepare("UPDATE platform_links SET url = 'https://wrong.invalid' WHERE platform = 'apple'")
      .run();
    const second = await resolveTrack(query, { db, providers: p });
    expect(second.cached).toBe(false);
    expect(second.recording.id).toBe(first.recording.id);
    expect(link(second, "apple").url).toBe(track.urls.apple);
    expect((await resolveTrack(query, { db, providers: p })).cached).toBe(true);
  });

  it("looks again when a provider is switched on, keeping existing links", async () => {
    const db = await freshStore(), p = providers();
    const first = await resolveTrack(query, { db, providers: p });
    expect(link(first, "tidal")).toMatchObject({ unmatched: true, skip_reason: "credentials_missing" });
    const apple = vi.spyOn(p.apple, "getByIsrc");
    p.tidal = stubProvider("tidal", { byIsrc: { [track.isrc]: hit("tidal") } });
    const second = await resolveTrack(query, { db, providers: p });
    expect(second.cached).toBe(false);
    expect(link(second, "tidal").unmatched).toBe(false);
    expect(link(second, "apple")).toEqual(link(first, "apple"));
    expect(apple).not.toHaveBeenCalled();
  });

  it("looks again when the storefront settings change", async () => {
    const db = await freshStore(), p = providers();
    await resolveTrack(query, { db, providers: p, cacheNamespace: "us|US" });
    expect((await resolveTrack(query, { db, providers: p, cacheNamespace: "us|US" })).cached).toBe(true);
    expect((await resolveTrack(query, { db, providers: p, cacheNamespace: "gb|GB" })).cached).toBe(false);
  });

  it("shares a recording's state between the inputs that selected it", async () => {
    const db = await freshStore(), p = providers();
    let now = 1000;
    const deps = { db, providers: p, now: () => now };
    p.apple.getByIsrc = async () => null;
    const byId = await resolveTrack(query, deps);
    const byIsrc = await resolveTrack({ isrc: track.isrc }, deps);
    expect(byIsrc.recording.id).toBe(byId.recording.id);
    expect((await resolutionRow(db, "deezer", track.ids.deezer))?.expires_at).toBe(now + UNMATCHED_MS);

    p.apple.getByIsrc = async () => hit("apple");
    now += UNMATCHED_MS;
    expect((await resolveTrack({ isrc: track.isrc }, deps)).resolution).toEqual({ status: "complete", expires_at: null });
    // The other input sees the completed recording without another look.
    expect(await resolutionRow(db, "deezer", track.ids.deezer)).toMatchObject({ status: "complete", expires_at: null });
    const again = await resolveTrack(query, deps);
    expect(again.cached).toBe(true);
    expect(link(again, "apple").unmatched).toBe(false);
  });

  it("can move a query to a different recording when it is looked up again", async () => {
    const db = await freshStore(), p = providers();
    let now = 1000;
    const deps = { db, providers: p, now: () => now };
    const q = { artist: track.artists[0], title: track.title, duration_ms: track.duration_ms };
    p.apple.getByIsrc = async () => null;
    p.deezer.search = async () => [hit("deezer")];
    const first = await resolveTrack(q, deps);
    now += UNMATCHED_MS;
    p.deezer.search = async () => [
      hit("deezer", { id: "other", isrc: "USOTH0000001", url: "https://www.deezer.com/track/other" }),
    ];
    const second = await resolveTrack(q, deps);
    expect(second.recording.id).not.toBe(first.recording.id);
    expect((await resolveTrack(q, deps)).recording.id).toBe(second.recording.id);
    expect((await db.findRecordingByIdentifier("deezer", track.ids.deezer))?.id).toBe(first.recording.id);
  });
});

describe("lookup deadline", () => {
  it("answers 504 when the deadline passes before the source is known", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = await freshStore(), p = providers();
    const source = vi.spyOn(p.deezer, "getById");
    const controller = new AbortController();
    controller.abort(new Error("deadline"));
    await expect(resolveTrack(query, { db, providers: p, signal: controller.signal })).rejects.toMatchObject({
      status: 504,
      code: "lookup_timeout",
    });
    expect(source).not.toHaveBeenCalled();
    expect(await resolutionRow(db, "deezer", track.ids.deezer)).toBeNull();
  });

  it("stores what was found as degraded, and the next look carries on from there", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = await freshStore(), p = providers();
    let now = 1000;
    const controller = new AbortController();
    p.apple.getByIsrc = async () => {
      controller.abort(new Error("deadline"));
      return new Promise(() => {});
    };
    const first = await resolveTrack(query, { db, providers: p, now: () => now, signal: controller.signal });
    expect(first.resolution?.status).toBe("degraded");
    expect(link(first, "deezer").unmatched).toBe(false);
    expect(link(first, "apple")).toMatchObject({ unmatched: true, skip_reason: "provider_unavailable" });

    p.apple.getByIsrc = async () => hit("apple");
    const deezer = vi.spyOn(p.deezer, "getByIsrc");
    now += DEGRADED_MS;
    const second = await resolveTrack(query, { db, providers: p, now: () => now });
    expect(link(second, "apple").unmatched).toBe(false);
    expect(second.resolution).toEqual({ status: "complete", expires_at: null });
    expect(deezer).not.toHaveBeenCalled();
  });
});
