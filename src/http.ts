export interface JsonResponse<T> {
  ok: boolean;
  status: number;
  json: T | null;
  text: string;
}

export type HttpJson = <T>(
  url: string,
  init?: RequestInit & { timeoutMs?: number },
) => Promise<JsonResponse<T>>;

/**
 * Counts outbound subrequests for one Worker invocation. Workers fail the whole
 * invocation once the platform limit is hit, so callers spend from a budget and
 * degrade (skip a provider, defer a batch item) before that happens. A child
 * budget caps one resolve and also spends from its parent.
 */
export class SubrequestBudget {
  private used = 0;

  constructor(
    readonly limit: number,
    private readonly parent?: SubrequestBudget,
  ) {}

  get remaining(): number {
    const own = this.limit - this.used;
    return this.parent ? Math.min(own, this.parent.remaining) : own;
  }

  get spent(): number {
    return this.used;
  }

  /** Returns false (and spends nothing) when the budget cannot cover `n`. */
  tryTake(n = 1): boolean {
    if (this.remaining < n) return false;
    this.used += n;
    this.parent?.tryTake(n);
    return true;
  }

  /**
   * Record a call that must happen regardless (D1 reads/writes). It is
   * counted against the budget but never refused; callers keep a reserve for it.
   */
  charge(n = 1): void {
    this.used += n;
    this.parent?.charge(n);
  }

  child(limit: number): SubrequestBudget {
    return new SubrequestBudget(limit, this);
  }
}

export const BUDGET_EXHAUSTED = "subrequest_budget_exhausted";

/** `deadline` aborts every request made through the returned function (the lookup deadline). */
export function createHttpJson(budget?: SubrequestBudget, deadline?: AbortSignal): HttpJson {
  return async function request<T>(
    url: string,
    init: RequestInit & { timeoutMs?: number } = {},
  ): Promise<JsonResponse<T>> {
    if (budget && !budget.tryTake()) {
      return { ok: false, status: 0, json: null, text: BUDGET_EXHAUSTED };
    }
    const { timeoutMs = 8000, ...rest } = init;
    const own = rest.signal ?? AbortSignal.timeout(timeoutMs);
    const signal = deadline ? AbortSignal.any([own, deadline]) : own;
    try {
      const res = await fetch(url, { ...rest, signal });
      const text = await res.text();
      let json: T | null = null;
      if (text) {
        try {
          json = JSON.parse(text) as T;
        } catch {
          json = null;
        }
      }
      return { ok: res.ok, status: res.status, json, text };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, status: 0, json: null, text: message };
    }
  };
}

/**
 * A provider could not answer: auth, quota, transport, a malformed body, a
 * busy MusicBrainz gate or a spent subrequest budget. None of these is
 * evidence that a recording is absent from the catalog. Transport details stay
 * out of the message because URLs can contain API keys.
 */
export class ProviderUnavailableError extends Error {
  constructor(readonly status: number = 0) {
    super(status ? `Provider request failed (${status})` : "Provider request failed");
    this.name = "ProviderUnavailableError";
  }
}

/**
 * Separates catalog absence from provider failure. A 404 is absence (the
 * provider answered: no such item). Any other non-2xx status, an empty or
 * unparseable body, or an error envelope throws `ProviderUnavailableError`.
 * `passStatuses` lets a caller inspect specific statuses itself.
 */
export function checkedResponse<T>(response: JsonResponse<T>, passStatuses: number[] = []): JsonResponse<T> {
  if (response.status === 404) return { ...response, ok: false, json: null };
  if (passStatuses.includes(response.status)) return response;
  if (!response.ok || response.json == null) throw new ProviderUnavailableError(response.status);
  const body = response.json as Record<string, unknown>;
  if (body.error || (Array.isArray(body.errors) && body.errors.length)) {
    throw new ProviderUnavailableError(response.status);
  }
  return response;
}

export function checkedHttp(request: HttpJson, passStatuses: number[] = []): HttpJson {
  return async <T>(url: string, init?: RequestInit & { timeoutMs?: number }) =>
    checkedResponse(await request<T>(url, init), passStatuses);
}

/** Unbudgeted request helper (Node scripts, tests). */
export const httpJson: HttpJson = createHttpJson();

/** RFC 7617 Basic credentials without Node's Buffer. */
export function basicAuth(user: string, password: string): string {
  const bytes = new TextEncoder().encode(`${user}:${password}`);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
