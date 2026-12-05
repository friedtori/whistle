# Whistle

Hosted, developer-first music track resolver. Give it an ISRC, a platform track ID, a link that encodes one, or a title + artist + duration. Get back a **Recording**, `recording_confidence` (is this the right recording), and **PlatformLinks** for Apple Music, Deezer, Tidal, MusicBrainz, Spotify, and YouTube Music — each with destination `confidence` (0–1) and `method` (`isrc` | `isrc_from_fuzzy` | `mb_relation` | `fuzzy` | `user`).

Whistle is an API for apps (Gum consumes it via deep links). It is not a paste-a-link marketing page.

## Runtime

Whistle is a Cloudflare Worker (Hono) backed by D1. It is served only on its custom domain (`whistle.typetenor.com`, placeholder) with `workers_dev = false`, so zone WAF and rate-limit rules run before the Worker. First deploy steps are in [DEPLOY.md](DEPLOY.md).

## Run locally

```bash
npm install
cp .dev.vars.example .dev.vars        # optional; Deezer + MusicBrainz work with no keys
npm run db:migrate:local              # apply migrations/ to the local D1 database
npm run dev                           # wrangler dev → http://localhost:8787
```

```bash
curl 'http://localhost:8787/v1/resolve?isrc=USUG11904206'
curl 'http://localhost:8787/v1/resolve?url=https://www.deezer.com/track/916424'
curl 'http://localhost:8787/v1/resolve?platform=spotify&id=0VjIjW4GlUZAMYd2vXMi3b'
curl 'http://localhost:8787/v1/resolve?artist=The%20Weeknd&title=Blinding%20Lights&duration_ms=200040'
curl 'http://localhost:8787/v1/resolve?artist=Alanis%20Morissette&title=Ironic&album=Jagged%20Little%20Pill&duration_ms=230000'
```

```bash
npm test                        # vitest in workerd (@cloudflare/vitest-pool-workers), local D1, mocked providers
npm run typecheck
WHISTLE_LIVE_TESTS=1 npm test   # also hit public Deezer + MusicBrainz through the real Worker entry
```

`npm test` needs no Cloudflare account: Miniflare provides D1 (migrations are applied in `tests/apply-migrations.ts`) and the MusicBrainz Durable Object.

## Secrets

Set with `wrangler secret put <NAME>` in production and in `.dev.vars` locally. Never put them in `vars`. All are optional; a missing credential skips that platform and other platforms still resolve.

| Secret | Notes |
| --- | --- |
| `APPLE_PRIVATE_KEY` / `APPLE_TEAM_ID` / `APPLE_KEY_ID` | MusicKit developer token minted with `jose` (ES256, 12 h, cached per isolate). `APPLE_PRIVATE_KEY` is the `.p8` PEM (`\n` escaped or a single-line PEM is fine) |
| `APPLE_MUSIC_TOKEN` | Optional pre-built MusicKit developer JWT, used instead of minting one |
| `TIDAL_CLIENT_ID` / `TIDAL_CLIENT_SECRET` | Tidal Open API v2 client-credentials |
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | Spotify is resolved **last** and never trusted alone |
| `YOUTUBE_API_KEY` | YouTube Data API v3; YouTube Music is fuzzy-only |
| `SESSION_SECRET` | **Required for verification.** HMAC key for the `__Host-whistle` session cookie (`openssl rand -base64 32`). Without it `/auth/session` answers 503 and over-quota Gum installs cannot verify. Rotating it ends every session |

## Vars (`wrangler.jsonc`)

| Var | Default | Notes |
| --- | --- | --- |
| `MUSICBRAINZ_USER_AGENT` | `Whistle/1.0 ( https://github.com/friedtori/whistle )` | Descriptive UA, required by MusicBrainz |
| `APPLE_STOREFRONT` | `us` | |
| `TIDAL_COUNTRY` | `US` | |
| `SUBREQUEST_LIMIT` | `1000` | Workers subrequest limit per invocation. **Set `50` on the Workers Free plan** |
| `RESOLVE_SUBREQUEST_CAP` | `40` | Most provider calls (fetch + MusicBrainz gate) one resolve may make; further calls count as a provider failure, so the result is stored as `degraded` and the next look carries on |
| `BATCH_MAX_INPUTS` | `20` | `POST /v1/resolve/batch` input cap (max 100) |
| `MUSICBRAINZ_MIN_INTERVAL_MS` | `1100` | Spacing enforced by the MusicBrainz gate |
| `WHISTLE_GIT_COMMIT` | unset | Reported as `evidence.commit` |
| `ANON_RESOLVES_PER_HOUR` | `60` | Anonymous resolves per client network per clock hour before the 429 challenge. Batch inputs count individually |
| `VERIFIED_RESOLVES_PER_DAY` | `2000` | Resolves per verified Gum session per UTC day |
| `UNMATCHED_RECHECK_SECONDS` | `3600` | A result with an enabled listening service unmatched is looked up again after this long |
| `DEGRADED_RECHECK_SECONDS` | `30` | A result stored while a provider could not answer is looked up again after this long. Also the `Retry-After` on `503 provider_unavailable` |
| `LOOKUP_TIMEOUT_MS` | `20000` | Provider calls for one lookup stop after this long; what was found is stored as `degraded` |
| `GUM_LICENSE_PUBLIC_KEY` | `pkYYXaSz0geqU0mG5eCqr8v9QPIJffVSxpyNpH9THnU=` | Gum licence Worker's raw Ed25519 public key (base64). Public, so a var |

When MusicKit catalog auth is configured, Apple lookups use the catalog API only (iTunes Search/Lookup is not used as a fallback, which avoids dead `/song/{id}` links). Without catalog auth, Apple uses public iTunes **lookup** (`lookup?id=` / `lookup?isrc=`). There is **no** `search?term=${isrc}` first-result fallback — that path returned unrelated songs whose ISRC was not the query. Deezer and MusicBrainz need no keys.

## Workers limits

- **Subrequests.** A Worker invocation fails outright once it exceeds the platform subrequest limit (1,000 on Workers Paid, 50 on Free). Each request gets a budget of `SUBREQUEST_LIMIT`. Each resolve may spend at most `RESOLVE_SUBREQUEST_CAP` (40) on provider calls, and 8 more are reserved for D1. **`POST /v1/resolve/batch` accepts at most 20 inputs** (`BATCH_MAX_INPUTS`): 20 × (40 + 8) = 960 ≤ 1,000. If a batch item would not fit in what is left of the budget, it is returned as `{ "ok": false, "error": { "code": "subrequest_budget_exhausted" } }` without being attempted. Retry those items in a new request. On the Free plan, set `SUBREQUEST_LIMIT=50`. A single GET then still fits (40 + 8), but a batch only gets through its first input.
- **D1 round trips.** A resolve uses a per-request unit of work. Each recording is loaded once (one `batch()`), all writes are committed in one `batch()` (a single D1 transaction), and the response is re-read once. That is about 4–8 D1 calls per fresh resolve and 2 for a cached one, instead of one call per pipeline step. A resolve that throws part-way writes nothing.
- **MusicBrainz ≤ 1 req/s.** A per-isolate limiter cannot enforce a global rate on Workers, so every MusicBrainz request goes through one `MusicBrainzGate` Durable Object instance. Each call reserves the next start slot `MUSICBRAINZ_MIN_INTERVAL_MS` apart. A call that would wait more than 4 s is refused, and that resolve skips MusicBrainz rather than stalling.
- **CPU time.** Matching is string work on at most a few dozen candidates per platform. The MusicKit JWT is signed once per isolate and reused for ~11.8 h, and OAuth tokens are cached per isolate. Free-plan CPU limits (10 ms) are tight for batches; Paid is recommended.

## API

All resolve responses include `recording`, `recording_confidence`, `identifiers`, `links[]` (`confidence` + `method` on every platform, including unmatched), `cached`, and `evidence` (rule version, reuse, query_match vs destinations, `providers_enabled`, `credentials_skipped` as a count — never tokens or keys).

Resolve responses also carry `resolution: { status, expires_at }`. `status` is `complete` when every provider that mattered answered, and `degraded` when one could not, in which case an unmatched link with `skip_reason: provider_unavailable` may only be an outage. `expires_at` is when the input will be looked up again; `null` means the result is complete and is kept (see Stored results).

If the source itself cannot be fetched because a provider is down, the API answers `503 provider_unavailable` with `Retry-After` and stores nothing. `404 not_found` is returned only when the providers answered and none has the track. `504 lookup_timeout` means the lookup deadline passed before the source was known.

`recording_confidence` is input→recording certainty (the fuzzy selection score for artist+title, `0.98` for a trusted ISRC, `1` for a direct platform+id on its own platform). `links[].confidence` / `links[].method` are destination-hop certainty. Teleport should treat `recording_confidence` as “is this the right recording” and `link.confidence`/`method` as “is this hop faithful.” An ISRC expansion from a fuzzy source stays `isrc_from_fuzzy` at `0.8 × 0.98` and does **not** raise `recording_confidence`.

Same version-family + duration is not identity by itself. In fuzzy acceptance, version-bearing titles must also agree after normalization, so two differently named remixes or live venues are rejected; two remasters with the same normalized title can still auto-match, and Teleport should still review that class. Remix vs acapella (and acapella vs the original) is rejected. Destination version keywords are read from **title + album + URL slug** (hyphens → spaces), so an Apple hit titled “Problem” whose URL/album says instrumental/cover/acoustic/karaoke is unmatched. A destination hop that contradicts the chosen recording is left unmatched with `skip_reason: destination_mismatch`.

Title normalization keeps Unicode letters and combining marks (NFKC, `\p{L}\p{M}\p{N}`); Latin-only stripping would drop Cyrillic titles (AL-90) to empty. Fuzzy acceptance does not implement transliteration: a non-Latin query title (気分上々) does not fuzzy-accept a Latin candidate (Kibun Jou Jou). The destination contradiction check, which only runs on hops whose identity already comes from an ISRC, MBID, or MusicBrainz relation, does not count a Latin/non-Latin title pair as a contradiction; artist overlap, duration, and version still apply there. Same-script unrelated titles (Pigwig vs Now We Can't Be Friends) reject in both.

`findOrCreateRecording` will not reuse an existing row found by ISRC/mbid/platform id unless `destinationMatchesRecording` passes. SYW/HandsOn must not inherit Wild Storm’s links. Write-once `origin_confidence` stays on the reused row; this query’s uncertainty lives on `evidence.query_match`. Cached resolves and `GET /v1/recordings/:id` mark `query_match.reason = reconstructed_from_cache` and leave `query_match.confidence` null — that is not a new measurement.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/v1/resolve?isrc=` or `?platform=&id=` or `?url=` or `?artist=&title=&duration_ms=` (`album` optional) | Resolve one input |
| `POST` | `/v1/resolve/batch` | Up to 20 inputs (`BATCH_MAX_INPUTS`): `{ "inputs": [ { "isrc" }, { "platform", "id" }, { "url" }, { "artist", "title", "duration_ms", "album"? } ] }` |
| `GET` | `/v1/recordings/{id}` | Cached recording + links |
| `POST` | `/v1/corrections` | Flag a link: `{ "link_id", "reason": "wrong" }` or `{ "recording_id", "platform", "reason": "missing" }` |
| `POST` | `/auth/session` | Gum verification proof → `204` + session cookie (see Verification) |
| `GET` | `/health` | Liveness |

v1 platforms: `apple`, `deezer`, `tidal`, `musicbrainz`, `spotify`, `ytm`.

## Verification (Gum heavy-use handshake)

Normal requests are anonymous. The resolve endpoints (`GET /v1/resolve`, `POST /v1/resolve/batch`) are metered:

- **Anonymous** callers are counted per client network: the `CF-Connecting-IP` address, IPv6 grouped by /64, stored only as a hash. The window is a fixed clock hour and the limit is `ANON_RESOLVES_PER_HOUR`. Past it, the response is:

  ```
  HTTP/1.1 429
  { "error": { "code": "verification_required" },
    "verification": { "nonce": "whistle.<32 chars>", "expires_at": 1793448300000, "endpoint": "/auth/session" } }
  ```

  The nonce is single use, valid for 5 minutes (`expires_at` is ms since epoch), and stored in D1 (`verification_nonces`).
- **Proof.** Gum takes the nonce to its licence Worker and `POST`s the returned envelope unchanged to `/auth/session`: `{ "payload": { "status", "days_remaining", "days_allowed", "server_time", "nonce", "activation_id"?, "device_limit"? }, "sig" }`. `sig` is base64 Ed25519 over the canonical JSON of `payload` (keys sorted, null/undefined omitted, no whitespace), checked with WebCrypto against `GUM_LICENSE_PUBLIC_KEY`. Whistle accepts only when **all** of these hold:
  - the signature verifies;
  - `status` is `trial` or `licensed` (`expired`, `revoked`, `seat_limit` and anything else are rejected);
  - `server_time` is within ±10 minutes of now (integer seconds or milliseconds);
  - the nonce was issued by Whistle, is unexpired and unused. It is marked used atomically.

  On success the response is **`204`** with `Set-Cookie: __Host-whistle=<opaque>; Secure; HttpOnly; Path=/; SameSite=Strict; Max-Age=604800` (no `Domain`). A bad proof is `403`, a malformed body is `400`, and a missing `SESSION_SECRET` is `503`. The Gum client treats every non-204 as failed. The licence Worker separately rejects a nonce replay for 24 h, so a Whistle nonce can only ever be proven once.
- **Session.** The cookie value is `<session id>.<expiry ms>.<HMAC-SHA256>` under `SESSION_SECRET`. It lasts 7 days and is validated without a D1 read. A request with a valid cookie skips the anonymous quota and is counted against `VERIFIED_RESOLVES_PER_DAY` for that session (UTC day). It **never** receives `verification_required` while the session is valid. Past the daily quota it gets `429 { "error": { "code": "rate_limited" } }` with `Retry-After`. An invalid or expired cookie is treated as anonymous.
- Every route answers at its exact path at the root: no `/api` prefix, no trailing-slash redirect. An unknown path is a JSON 404.

### Pipeline

1. Stored result for the exact input identifier (including a normalized `query` key for artist+title+duration, plus album when sent), while it is current (see Stored results)
2. ISRC lookups (Deezer, Apple, Tidal, MusicBrainz) — or, for artist+title, a Deezer/Apple/Tidal search bootstrap that must pass the fuzzy gates. Seed/input ISRCs use `method: isrc` / `0.98`; a direct platform+id match on its own platform stays `1`. ISRCs discovered via a fuzzy MusicBrainz match are tagged `isrc_from_fuzzy` at `0.8 × 0.98` and are not stored as ISRC identifiers
3. MusicBrainz sibling ISRCs on the same recording (same provenance as the MB match), then a second ISRC pass that skips already-tried `(platform, isrc)` pairs
4. MusicBrainz URL relations
5. Fuzzy title/artist search — requires positive durations within 2 seconds, title token similarity ≥0.8, and primary-artist token similarity ≥0.8 (missing credits fail closed). Collapsed titles like `HandsOn` / `Hands On` count as equal. Unicode letters and combining marks are preserved with NFKC normalization; cross-script transliteration is not an acceptance path. Version families (`live`, `remix`, `edit`, `remaster`, `acoustic`, `instrumental`, `karaoke`, `cover`, `demo`, `session`, `acapella` / `a cappella`) must agree across title + album + URL slug; a bare `mix` or `mixed` is a version in a track title only, because in an album name or URL it usually names a compilation; version-bearing titles must also agree after punctuation and spelling-alias normalization, so different named mixes or live venues are rejected. Deezer/Spotify/MusicBrainz retry a plain `artist title` query when the strict fielded search returns no **accepted** hit (not only when it returns no rows). MusicBrainz plain queries escape Lucene operators; Deezer quotes the plain query so `:` is not a field separator
   - **Destination contradiction check.** Every hop (ISRC, MusicBrainz relation, fuzzy) and every recording reuse is also checked against the chosen recording: title similarity ignoring parenthetical subtitles ≥0.5 (a Latin/non-Latin pair is not treated as a contradiction here, because the identity already comes from an identifier), version families on title + album + URL slug, duration within 2 s when both are known, and any artist overlap when both sides have artists. A hop that fails is left unmatched with `skip_reason: destination_mismatch
6. Spotify last (trusted ISRC, then `isrc_from_fuzzy`, then search). Never used as the sole authority for other platforms

Artist+title resolve is for listening-history rows that have no ISRC. **`duration_ms` is required** (or `duration` in seconds on GET). Bootstrap and all destination searches use the same fuzzy acceptance gates above. Optional `album` is a soft preference among accepted candidates: matching album titles win, and obvious compilations (`greatest hits`, `the collection`, …) are downranked unless they are the only match or the query album itself looks like a compilation. The bootstrap platform link is stored with `method: "fuzzy"` at the actual selection score. If search finds no accepted hit, the API returns `404 not_found`.

Before titles are compared, narrow presentation wrappers are removed: a trailing `(Official Video)`, a catalogue/side or `Artist - ` prefix when the prefix is the credited artist, and a trailing `Original Mix`. TIDAL's separate `version` field is folded into the title, and its linked album is read.

Artist credits are compared lead to lead (token similarity ≥0.8). Beyond that, credit formats are read: `A feat. B` against `["A", "B"]`, `A & B` against `B & A` when the complete main-credit sets agree, and a joint credit whose second name moved into a `(feat. …)` title credit. Two different leads sharing a guest are still rejected.

**Same-release recovery** runs only when ordinary fuzzy acceptance finds nothing. If the source names no version (or only `Mixed`), has an album, and exactly one track on that same album matches on base title, credits and duration, that track is accepted with `method: "release_context"` at `0.75`. It abstains when two versions on the release fit, when distinct catalog IDs lack agreeing ISRCs, for remasters, and when the source names its own version. Like `fuzzy`, its ISRCs are not trusted (`isrc_from_fuzzy` downstream). The destination contradiction check skips its version comparison for this method only.

Cross-script transliteration is not implemented. Thresholds are heuristics, not calibrated probabilities.

`npm run dump:seed-cases` resolves the named seed titles (including Oh No Now My, SYW, Pigwig, HandsOn, Dexter, Storm Mother, archive thicc, Midnight Sun, Spin Spin Sugar, AL-90) against live DSPs and prints JSON plus `evidence`. Durations default to archive values; pass `--pigwig-ms=` / `--handson-ms=` / `--dexter-ms=` etc. to override. Live-only Node script (reads `.dev.vars` when present, uses an in-memory SQLite stand-in for D1 and an in-process MusicBrainz limiter); not part of default `npm test`.

`npm run replay:seed-archive` reads archive JSONL (`--fuzzy=` / `--isrc=`, or `/tmp/whistle-seed` when present) and writes `artifacts/match-correctness/`. Default is **named cases** + `--dry-fixtures` (title floor / URL version evaluation, no DSP). Pass `--all` for the full 900+374 (pace MusicBrainz) and `--live` to call `resolveTrack`. Output includes `run_id`, timestamp, `git rev-parse HEAD`, `matching_rule_version`, `providers_enabled`, `credentials_skipped`. No secrets. See `artifacts/match-correctness/BEFORE_AFTER.md`.

### Stored results

Every resolve is stored in D1 (`resolutions`, one row per input) and reused for the next request for that input. A stored result is current while:

- it was built under the current `MATCHING_RULE_VERSION` and storefront settings (`APPLE_STOREFRONT`, `TIDAL_COUNTRY`),
- the set of enabled providers is the same, and
- it is not yet due for another look.

When it is due depends on what the lookup found:

| Result | Looked up again |
| --- | --- |
| Every enabled listening service matched | never (until the rules, storefront or provider set change) |
| An enabled listening service had no match | after `UNMATCHED_RECHECK_SECONDS` (1 h) |
| A provider could not answer (`degraded`) | after `DEGRADED_RECHECK_SECONDS` (30 s) |

MusicBrainz is evidence, not a destination: a missing MusicBrainz link does not make a result incomplete, and a MusicBrainz failure counts only while a listening service is still unmatched.

A provider that cannot answer (auth, quota, transport, a malformed body, a busy MusicBrainz gate, a spent subrequest budget) throws instead of reading as "no result", so an outage is never stored as catalog absence. A `404`, and Deezer's `DataException` 800, are absence. Apple's rejected catalog credentials stay a skip reason (`credentials_missing`).

Another look is incremental: only platforms without a match are searched, and a matched link is never replaced, so links found earlier survive an outage. A change of rules or storefront rebuilds the recording instead: its links are dropped and every platform is judged again, in the same transaction as the new result. Inputs that selected the same recording share its state. A switched-on provider triggers another look without dropping links.

Not carried over from the Express version: coalescing concurrent lookups of one input. Workers cannot share an in-flight request's I/O across requests, so two simultaneous first lookups of the same input both run.

Resolve endpoints are metered per client and per verified Gum session (see Verification); keep a coarse zone rate-limit rule in front of the custom domain as well. MusicBrainz is kept at ≤1 req/s globally by the `MusicBrainzGate` Durable Object. Review each provider ToS before commercial use.

## Entities

- **Recording**: `id`, `title`, `artists[]`, `duration_ms`, `mbid?`
- **Identifier**: `recording_id`, `kind` (`isrc` \| `spotify` \| `apple` \| `deezer` \| `tidal` \| `ytm` \| `musicbrainz` \| `query`), `value`
- **PlatformLink**: `id`, `recording_id`, `platform`, `url`, `duration_ms`, `confidence`, `method`, `verified_at`, `unmatched`, `skip_reason?` (`destination_mismatch` when a hop was found and refused; `provider_unavailable` when the provider could not answer; `credentials_missing`; `unmatched`)
- **Correction**: `link_id?`, `recording_id?`, `reason` (`wrong` \| `missing`), `submitted_at`, `status`
