import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import {
  BUDGET_EXHAUSTED,
  checkedHttp,
  createHttpJson,
  ProviderUnavailableError,
  SubrequestBudget,
  type HttpJson,
  type JsonResponse,
} from "../src/http.ts";
import { createProviders } from "../src/providers/index.ts";
import { clearTokenCache } from "../src/providers/token-cache.ts";
import { resolveTrack } from "../src/pipeline.ts";
import { BLINDING_LIGHTS as track, client, freshStore, hit, mockProviders, stubProvider, testApp } from "./helpers.ts";

const respond = (status: number, json: unknown): HttpJson =>
  async <T>() => ({ ok: status >= 200 && status < 300, status, json: json as T, text: "" }) as JsonResponse<T>;

describe("provider failures are not catalog absence", () => {
  it.each([401, 403, 429, 500, 503])("rejects HTTP %s without exposing the response", async (status) => {
    const request = checkedHttp(respond(status, { secret: "body" }));
    await expect(request("https://example.test/?key=secret")).rejects.toMatchObject({
      name: "ProviderUnavailableError",
      status,
      message: `Provider request failed (${status})`,
    });
  });

  it("distinguishes absent, empty, malformed, and failed responses", async () => {
    expect(await checkedHttp(respond(404, { error: "Not Found" }))("https://example.test")).toMatchObject({
      ok: false,
      status: 404,
      json: null,
    });
    expect((await checkedHttp(respond(200, { data: [] }))("https://example.test")).json).toEqual({ data: [] });
    await expect(checkedHttp(respond(200, null))("https://example.test")).rejects.toThrow("Provider request failed");
    await expect(checkedHttp(respond(0, null))("https://example.test")).rejects.toMatchObject({ status: 0 });
  });

  it("rejects application errors even on HTTP 200", async () => {
    await expect(checkedHttp(respond(200, { error: { code: 4 } }))("https://example.test")).rejects.toThrow(
      "Provider request failed",
    );
    await expect(checkedHttp(respond(200, { errors: [{ status: "500" }] }))("https://example.test")).rejects.toThrow(
      "Provider request failed",
    );
  });

  it("treats a spent subrequest budget as a failure, not as a miss", async () => {
    const request = checkedHttp(createHttpJson(new SubrequestBudget(0)));
    await expect(request("https://example.test")).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(BUDGET_EXHAUSTED).toBe("subrequest_budget_exhausted");
  });
});

describe("providers built for the resolver", () => {
  const config = loadConfig({
    TIDAL_CLIENT_ID: "id",
    TIDAL_CLIENT_SECRET: "secret",
    APPLE_MUSIC_TOKEN: "token",
  });

  it("distinguishes Deezer's no-data response from quota errors", async () => {
    const missing = createProviders(config, { http: respond(200, { error: { type: "DataException", code: 800 } }) });
    expect(await missing.deezer.getById("0")).toBeNull();
    const limited = createProviders(config, { http: respond(200, { error: { code: 4 } }) });
    await expect(limited.deezer.getById("1")).rejects.toThrow("Provider request failed");
  });

  it("throws when a credentialed provider cannot get a token or an answer", async () => {
    clearTokenCache();
    const down = createProviders(config, { http: respond(503, null) });
    await expect(down.tidal.search({ title: "Song", artists: ["Artist"] })).rejects.toMatchObject({ status: 503 });
    clearTokenCache();
  });

  it("keeps Apple's rejected credentials as a skip reason instead of an outage", async () => {
    const rejected = createProviders(config, { http: respond(401, null) });
    expect(await rejected.apple.getByIsrc(track.isrc)).toBeNull();
    expect(rejected.apple.skipReason?.()).toBe("credentials_missing");
    const down = createProviders(config, { http: respond(500, null) });
    await expect(down.apple.getByIsrc(track.isrc)).rejects.toMatchObject({ status: 500 });
  });

  it("throws when the MusicBrainz gate is busy", async () => {
    const providers = createProviders(config, {
      http: respond(200, {}),
      mbGate: { get: async <T>() => ({ ok: false, status: 503, json: null, text: "musicbrainz_gate_busy" }) as JsonResponse<T> },
    });
    await expect(providers.musicbrainz.getByIsrc(track.isrc)).rejects.toMatchObject({ status: 503 });
  });

  it("stores a real outage as degraded end to end", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const real = createProviders(config, { http: respond(500, null) });
    const providers = mockProviders({
      deezer: stubProvider("deezer", { byId: { [track.ids.deezer]: hit("deezer") } }),
      apple: real.apple,
    });
    const result = await resolveTrack({ platform: "deezer", id: track.ids.deezer }, { db: await freshStore(), providers });
    expect(result.resolution?.status).toBe("degraded");
    expect(result.links.find((link) => link.platform === "apple")).toMatchObject({
      unmatched: true,
      skip_reason: "provider_unavailable",
    });
    vi.restoreAllMocks();
  });
});

describe("resolve API", () => {
  it("reports how far to trust the result", async () => {
    const providers = mockProviders({
      deezer: stubProvider("deezer", { byId: { [track.ids.deezer]: hit("deezer") } }),
      apple: stubProvider("apple", { byIsrc: { [track.isrc]: hit("apple") } }),
    });
    const api = client(testApp(await freshStore(), providers));
    const first = await api.get(`/v1/resolve?platform=deezer&id=${track.ids.deezer}`);
    expect(first.status).toBe(200);
    expect(first.body.resolution).toEqual({ status: "complete", expires_at: null });
    const second = await api.get(`/v1/resolve?platform=deezer&id=${track.ids.deezer}`);
    expect(second.body).toMatchObject({ cached: true, resolution: { status: "complete", expires_at: null } });
  });

  it("answers 503 with Retry-After when the source provider is down", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const providers = mockProviders();
    providers.deezer.getById = async () => { throw new ProviderUnavailableError(503); };
    const api = client(testApp(await freshStore(), providers));
    const res = await api.get(`/v1/resolve?platform=deezer&id=${track.ids.deezer}`);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("provider_unavailable");
    expect(res.headers.get("Retry-After")).toBe("30");
    vi.restoreAllMocks();
  });
});
