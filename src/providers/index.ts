import type { Config } from "../config.ts";
import { checkedHttp, httpJson, type HttpJson } from "../http.ts";
import type { ProviderMap } from "../types.ts";
import { createAppleProvider } from "./apple.ts";
import { createDeezerProvider, deezerAbsenceAs404 } from "./deezer.ts";
import { checkedMbGate, createLocalMbGate, createMusicBrainzProvider, type MbGate } from "./musicbrainz.ts";
import { createSpotifyProvider } from "./spotify.ts";
import { createTidalProvider } from "./tidal.ts";
import { createYtmProvider } from "./ytm.ts";

export interface ProviderTransport {
  /** Outbound JSON fetch (budgeted on Workers). */
  http?: HttpJson;
  /** MusicBrainz rate gate (Durable Object on Workers). */
  mbGate?: MbGate;
}

/**
 * Providers as the resolver uses them: every transport is checked, so a
 * provider that cannot answer throws `ProviderUnavailableError` instead of
 * returning "no result". The resolver records that as a failed platform, not
 * as catalog absence. (The `create*Provider` factories take a raw transport.)
 */
export function createProviders(config: Config, transport: ProviderTransport = {}): ProviderMap {
  const raw = transport.http ?? httpJson;
  const http = checkedHttp(raw);
  const mbGate =
    transport.mbGate ??
    createLocalMbGate(config.musicbrainzUserAgent, config.musicbrainzMinIntervalMs, raw);
  return {
    // Apple reports rejected catalog credentials itself (skip reason `credentials_missing`).
    apple: createAppleProvider(config, checkedHttp(raw, [401, 403])),
    deezer: createDeezerProvider(checkedHttp(deezerAbsenceAs404(raw))),
    tidal: createTidalProvider(config, http),
    musicbrainz: createMusicBrainzProvider(checkedMbGate(mbGate)),
    spotify: createSpotifyProvider(config, http),
    ytm: createYtmProvider(config, http),
  };
}

export { createAppleProvider } from "./apple.ts";
export { createDeezerProvider } from "./deezer.ts";
export { createLocalMbGate, createMusicBrainzProvider } from "./musicbrainz.ts";
export { createSpotifyProvider } from "./spotify.ts";
export { createTidalProvider } from "./tidal.ts";
export { createYtmProvider } from "./ytm.ts";
