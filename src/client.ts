import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import {
  loadDotenvSafely,
  deferredEnv,
  createApiClient,
  ApiError,
  McpToolError,
  type ApiClient,
  type RawApiResponse,
} from '@chrischall/mcp-utils';
import { buildOAuthHeader, percentEncode, type OAuthCredentials } from './oauth.js';

// Load .env for local dev; silently skip if dotenv is unavailable (e.g. mcpb
// bundle). `loadDotenvSafely` swallows a missing dotenv module and never lets
// .env override a host-provided value.
// The try/catch guards a runtime where `import.meta.url` is undefined and
// `fileURLToPath(undefined)` would throw at module init — a sandboxed one has
// no filesystem or .env to load anyway.
try {
  const dir = dirname(fileURLToPath(import.meta.url));
  await loadDotenvSafely({ path: join(dir, '..', '.env'), override: false });
} catch {
  /* non-Node runtime: no .env to load */
}

const BASE_URL = 'https://secure.splitwise.com/api/v3.0';
/**
 * Splitwise's v4 API, home of the imported-transaction (bank/card import)
 * endpoints the iOS app uses. Unlike v3 it rejects the personal API key and a
 * web session alike, and accepts only an OAuth 1.0a signature — so it has its
 * own client and its own credentials (see {@link SplitwiseClient.requestV4}).
 */
const V4_BASE_URL = 'https://secure.splitwise.com/api/v4.0';
const SERVICE_NAME = 'Splitwise';
const SPLITWISE_DOMAIN = 'splitwise.com';

/** The four env vars that together configure the OAuth 1.0a import credential. */
const OAUTH_ENV = {
  consumerKey: 'SPLITWISE_OAUTH_CONSUMER_KEY',
  consumerSecret: 'SPLITWISE_OAUTH_CONSUMER_SECRET',
  token: 'SPLITWISE_OAUTH_TOKEN',
  tokenSecret: 'SPLITWISE_OAUTH_TOKEN_SECRET',
} as const satisfies Record<keyof OAuthCredentials, string>;

const OAUTH_HINT =
  'The imported-transaction tools need your OWN registered Splitwise OAuth 1.0a consumer (register one with Splitwise, then set ' +
  `${OAUTH_ENV.consumerKey}, ${OAUTH_ENV.consumerSecret}, ${OAUTH_ENV.token} and ${OAUTH_ENV.tokenSecret}). ` +
  'Do not use another application\'s consumer credentials.';

/** A 401 from the v4 import API. Its own class so a tool can add what it knows about its endpoint. */
export class OAuthRejectedError extends Error {
  constructor() {
    super(
      'Splitwise rejected the OAuth import credential (401). Check your SPLITWISE_OAUTH_* consumer key/secret and access token/secret.',
    );
    this.name = 'OAuthRejectedError';
  }
}

/**
 * Resolve the OAuth import credential from EXACTLY ONE source, returning either
 * the complete credential or a typed error naming what is missing — deferred
 * to request time like the API key, so the server still boots with none set.
 *
 * - `perUser` (the hosted seam: the client was built with an injected apiKey
 *   and/or oauth): only `injected` counts. The process env is never read,
 *   because on a hosted server it belongs to the operator, and falling back to
 *   it would sign every user's import calls as the operator's account.
 * - otherwise (stdio, no options): only the env counts.
 *
 * Values are never mixed across the two, and no secret appears in an error.
 */
function resolveOAuth(
  perUser: boolean,
  injected: Partial<OAuthCredentials> | undefined,
): {
  creds: OAuthCredentials | null;
  source: 'injected' | 'env' | null;
  error: McpToolError | null;
} {
  const keys = Object.keys(OAUTH_ENV) as (keyof OAuthCredentials)[];
  const source = perUser ? ('injected' as const) : ('env' as const);
  // deferredEnv keeps secrets verbatim (trim: false) and treats
  // blank/undefined/null/${...} placeholders as unset.
  const values = keys.map((k) => ({
    key: k,
    value: perUser ? injected?.[k] || undefined : deferredEnv(OAUTH_ENV[k], { trim: false }).value,
  }));

  const missing = values.filter((v) => !v.value).map((v) => OAUTH_ENV[v.key]);
  if (missing.length === keys.length) {
    return {
      creds: null,
      source: null,
      error: new McpToolError('Splitwise OAuth credentials are not configured', { kind: 'no_credential', hint: OAUTH_HINT }),
    };
  }
  if (missing.length > 0) {
    return {
      creds: null,
      source: null,
      // A misconfiguration, not a missing credential: name the gaps (never the values).
      error: new McpToolError(`Splitwise OAuth credentials are incomplete — missing ${missing.join(', ')}`, {
        kind: 'no_credential',
        hint: OAUTH_HINT,
      }),
    };
  }
  const creds = Object.fromEntries(values.map((v) => [v.key, v.value])) as unknown as OAuthCredentials;
  return { creds, source, error: null };
}

/**
 * Client-wide cap on any body read (fleet-audit #733). Generous for the
 * largest JSON listing Splitwise returns, small enough that a broken or
 * hostile upstream cannot exhaust memory. A call can override it with
 * `maxBytes` (the receipt download does).
 */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/**
 * Whether a hostname belongs to Splitwise, and may therefore be sent the API
 * key. Receipt bytes are served either from a Splitwise host (which requires
 * the key) or from a presigned third-party URL (S3), which must never see it.
 */
export function isSplitwiseHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === SPLITWISE_DOMAIN || host.endsWith(`.${SPLITWISE_DOMAIN}`);
}

/** Parse an asset URL handed back by the API, rejecting anything not https. */
function parseAssetUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Deliberately not echoing the URL: it can carry a signed token.
    throw new Error('Splitwise returned an asset URL that could not be parsed');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing to fetch an asset over ${parsed.protocol}// — https only`);
  }
  return parsed;
}

/**
 * Strip the asset URL's signed query string out of an error message. A failed
 * `fetchRaw` names the path it requested, and a receipt URL's query carries a
 * signed, capability-bearing token that must not reach a tool result.
 *
 * Matches the exact query bytes we sent rather than a pattern for the message
 * shape: that keeps working whatever an upstream formatter does with the URL
 * (relative path today, absolute URL tomorrow), and it can't mangle an error
 * body that happens to contain a `?`.
 */
function redactAssetQuery(err: unknown, search: string): unknown {
  if (!(err instanceof Error) || !search) return err;
  const message = err.message.split(search).join('?<redacted>');
  if (message === err.message) return err;
  return err instanceof ApiError ? new ApiError(err.status, message) : new Error(message);
}

/** Flatten Splitwise's `errors` value (`{field: [msg]}`, `[msg]` or a string) into messages. */
function flattenErrors(errors: unknown): string[] {
  if (errors == null) return [];
  if (typeof errors === 'string') return errors ? [errors] : [];
  if (Array.isArray(errors)) return errors.flatMap((e) => flattenErrors(e));
  if (typeof errors === 'object') {
    return Object.entries(errors as Record<string, unknown>).flatMap(([field, value]) =>
      flattenErrors(value).map((msg) => (field === 'base' ? msg : `${field}: ${msg}`)),
    );
  }
  return [String(errors)];
}

/**
 * Splitwise answers a failed write with HTTP 200, not an error status:
 * create/update return `{expenses: [], errors: {...}}` and delete/undelete
 * return `{success: false, errors: {...}}`. `fetchJson` only throws on
 * non-2xx, so without this check a rejected write reaches the tool as an
 * ordinary result and reads as "created"/"deleted". Throwing here makes every
 * write tool report it with `isError`.
 */
function assertWriteSucceeded(data: unknown): void {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return;
  const record = data as Record<string, unknown>;
  const messages = flattenErrors(record.errors);
  if (messages.length === 0 && record.success !== false) return;
  const detail = messages.length > 0 ? messages.join('; ') : 'success: false with no error detail';
  throw new Error(`Splitwise rejected the request: ${detail}`);
}

/**
 * The missing-key error, raised at the first request rather than at boot (so
 * the install-time tools/list probe works on a server that has no key yet),
 * typed `no_credential` and carrying where to get a key.
 */
const MISSING_KEY = {
  message: 'SPLITWISE_API_KEY environment variable is required',
  hint: 'Generate an API key at https://secure.splitwise.com/apps and set SPLITWISE_API_KEY (or reconnect the connector).',
};

export class SplitwiseClient {
  private readonly apiKey: string | null;
  /** Which source supplied the API key — a LABEL, never the value. */
  private readonly credentialSource: 'injected' | 'env' | null;
  private readonly configError: McpToolError | null;
  private readonly api: ApiClient;
  /** Per-origin clients for asset hosts, built on first use by `fetchAsset`. */
  private readonly assetClients = new Map<string, ApiClient>();

  /** The v4 import base URL (overridable for the integration tests' fake). */
  private readonly v4BaseUrl: string;
  /** The OAuth 1.0a import client (no bearer token — it signs per request). */
  private readonly v4: ApiClient;
  /** The operator's own OAuth consumer credentials, or null when unconfigured. */
  private readonly oauthCreds: OAuthCredentials | null;
  /** Which source supplied the OAuth credential — a LABEL, never a value. */
  private readonly oauthSource: 'injected' | 'env' | null;
  private readonly oauthError: McpToolError | null;

  /**
   * Defer the config error so the server can still start (and respond to the
   * host's install-time smoke test) when SPLITWISE_API_KEY isn't set yet.
   * Tool calls re-raise the error at request time.
   *
   * Optional constructor seam: a hosted per-user deployment builds one client
   * per request with that user's `apiKey` injected. The stdio path passes no
   * options, so the key resolves from the environment exactly as before —
   * byte-for-byte identical behaviour. `baseUrl` points the API at another
   * origin (the HTTP integration tests' fake Splitwise); it defaults to the
   * real API.
   *
   * `oauth` injects the OAuth 1.0a import credential per user. Unlike the API
   * key it has NO env fallback on a per-user client (any injected `apiKey` or
   * `oauth`): the env belongs to the operator — see `resolveOAuth`. Only the
   * option-less stdio client reads `SPLITWISE_OAUTH_*`. `v4BaseUrl` points the
   * import client at a fake origin for tests.
   */
  constructor(opts?: {
    apiKey?: string;
    baseUrl?: string;
    oauth?: Partial<OAuthCredentials>;
    v4BaseUrl?: string;
  }) {
    // Injected apiKey (hosted per-user path) takes precedence; otherwise fall
    // back to the env var, read through deferredEnv: it trims whitespace and
    // treats blank/`undefined`/`null`/`${...}` placeholder values as unset —
    // defends against MCP hosts that pass .mcp.json env blocks through
    // unexpanded.
    const injected = opts?.apiKey;
    const env = injected === undefined ? deferredEnv('SPLITWISE_API_KEY', MISSING_KEY) : null;
    const key = injected ?? env?.value;
    // Which source supplied it, for `sw_healthcheck`. Derived from the SAME
    // `key` and `injected` bindings the resolution above uses, so the two
    // cannot disagree. An earlier version re-tested `opts?.apiKey` for
    // TRUTHINESS while the resolution used `??`: an injected empty string is
    // not nullish, so `key` became `''` and the client reported a config error
    // while the source said `env` — the healthcheck naming a source the client
    // had not used.
    this.credentialSource = !key ? null : injected !== undefined ? 'injected' : 'env';
    if (!key) {
      this.apiKey = null;
      // An injected blank key has no env error to reuse; build the same one.
      this.configError =
        env?.error ?? new McpToolError(MISSING_KEY.message, { kind: 'no_credential', hint: MISSING_KEY.hint });
    } else {
      this.apiKey = key;
      this.configError = null;
    }

    this.api = this.buildApiClient(opts?.baseUrl ?? BASE_URL, true);

    // A client given any injected credential is a per-user client: its OAuth
    // credential may only come from `opts.oauth`, never the operator's env.
    const perUser = opts?.apiKey !== undefined || opts?.oauth !== undefined;
    const oauth = resolveOAuth(perUser, opts?.oauth);
    this.oauthCreds = oauth.creds;
    this.oauthSource = oauth.source;
    this.oauthError = oauth.error;
    this.v4BaseUrl = opts?.v4BaseUrl ?? V4_BASE_URL;
    this.v4 = this.buildV4Client();
  }

  /**
   * Which source supplied the API key, for `sw_healthcheck`. Returns a LABEL
   * or `null` — deliberately never the key, since the healthcheck result is
   * the thing people paste into a chat when something is broken.
   */
  describeCredential(): { source: string | null } {
    return { source: this.credentialSource };
  }

  /**
   * Whether the OAuth 1.0a import credential resolved, and from where — a LABEL
   * or `null`, never a secret. For a healthcheck/diagnostic of the import path,
   * which is auth'd separately from the v3 API key.
   */
  describeImportCredential(): { source: 'injected' | 'env' | null; configured: boolean } {
    return { source: this.oauthSource, configured: this.oauthCreds !== null };
  }

  /**
   * One API client per origin, sharing the fleet's retry/timeout/error policy.
   * `authenticated` decides whether the API key is attached: `getToken` defers
   * config errors to request time, and on* handlers preserve Splitwise's
   * documented 401/429 messages.
   */
  private buildApiClient(baseUrl: string, authenticated: boolean): ApiClient {
    // An anonymous asset origin isn't Splitwise, so name it accurately in
    // errors rather than blaming the Splitwise API for a third party's 429.
    const service = authenticated ? SERVICE_NAME : new URL(baseUrl).host;
    return createApiClient({
      baseUrl,
      serviceName: service,
      retry: { count: 1, delayMs: 2000 },
      timeout: 30_000,
      maxResponseBytes: MAX_RESPONSE_BYTES,
      ...(authenticated ? { getToken: () => this.requireKey() } : {}),
      onUnauthorized: () =>
        new Error(
          authenticated
            ? 'SPLITWISE_API_KEY is invalid or missing'
            : 'The asset URL was rejected (401) — presigned URLs are short-lived, so re-run to get a fresh one',
        ),
      onRateLimited: () => new Error(`Rate limited by ${authenticated ? 'Splitwise API' : service}`),
    });
  }

  private requireKey(): string {
    if (this.configError) throw this.configError;
    return this.apiKey!;
  }

  /**
   * The v4 import client. It attaches NO bearer token (the Authorization header
   * is a per-request OAuth 1.0a signature `requestV4` computes and passes in),
   * and it retries nothing: an OAuth nonce is single-use, so re-sending the
   * same signed request on a 429 would be rejected as a replay rather than
   * honoured. Errors name the import credential, not the v3 API key.
   */
  private buildV4Client(): ApiClient {
    return createApiClient({
      baseUrl: this.v4BaseUrl,
      serviceName: SERVICE_NAME,
      retry: { count: 0, delayMs: 0 },
      timeout: 30_000,
      maxResponseBytes: MAX_RESPONSE_BYTES,
      onUnauthorized: () => new OAuthRejectedError(),
      onRateLimited: () => new Error('Rate limited by Splitwise API (v4 import)'),
    });
  }

  private requireOAuth(): OAuthCredentials {
    if (this.oauthError) throw this.oauthError;
    return this.oauthCreds!;
  }

  /**
   * A signed GET/POST against the v4 import API. `query` params are
   * percent-encoded (RFC 3986, so JSON:API `filter[removed]` brackets survive)
   * and appended; the SAME bytes are what the OAuth signature covers, so the
   * signed URL and the sent URL match exactly. Throws the typed config error
   * when the OAuth credential is absent or incomplete.
   */
  async requestV4<T>(method: string, path: string, query?: Record<string, string>): Promise<T> {
    const creds = this.requireOAuth();
    const qs = query
      ? Object.entries(query)
          .map(([k, v]) => `${percentEncode(k)}=${percentEncode(v)}`)
          .join('&')
      : '';
    const pathWithQuery = qs ? `${path}?${qs}` : path;
    const authorization = buildOAuthHeader({
      method,
      url: `${this.v4BaseUrl}${pathWithQuery}`,
      ...creds,
    });
    return this.v4.fetchJson<T>(method, pathWithQuery, { headers: { Authorization: authorization } });
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const data = await this.api.fetchJson<T>(method, path, body !== undefined ? { body } : {});
    if (method.toUpperCase() !== 'GET') assertWriteSucceeded(data);
    return data;
  }

  /**
   * A write sent as multipart/form-data — the only encoding Splitwise accepts
   * for an expense that carries a receipt file. Same auth, retry and
   * write-rejection handling as `request`.
   */
  async requestMultipart<T>(method: string, path: string, formData: FormData): Promise<T> {
    const data = await this.api.fetchJson<T>(method, path, { formData });
    assertWriteSucceeded(data);
    return data;
  }

  /**
   * Fetch the raw bytes behind an absolute asset URL the API handed back (an
   * expense receipt). Splitwise serves receipts two ways and this covers both:
   * from its own API (`https://www.splitwise.com/api/v4.0/expenses/{id}/receipt`),
   * which 401s without the key, and from a presigned S3 URL, which carries its
   * own signature and must NOT be sent the key. `isSplitwiseHost` picks.
   *
   * A cross-origin redirect (API → S3) is safe: per the Fetch standard the
   * `Authorization` header is dropped when a redirect changes origin.
   *
   * `maxBytes` overrides the client-wide body cap for this download; over it,
   * the read is refused (`ResponseTooLargeError`, `kind: 'too_large'`).
   */
  async fetchAsset(url: string, opts: { maxBytes?: number } = {}): Promise<RawApiResponse> {
    const target = parseAssetUrl(url);
    const authenticated = isSplitwiseHost(target.hostname);
    const cacheKey = `${target.origin}|${authenticated ? 'auth' : 'anon'}`;

    let api = this.assetClients.get(cacheKey);
    if (!api) {
      api = this.buildApiClient(target.origin, authenticated);
      this.assetClients.set(cacheKey, api);
    }

    try {
      // `pathname + search` verbatim rather than the client's `query` option:
      // a presigned signature covers the exact encoding, so re-encoding it
      // would invalidate the URL.
      return await api.fetchRaw(
        'GET',
        `${target.pathname}${target.search}`,
        opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {},
      );
    } catch (err) {
      throw redactAssetQuery(err, target.search);
    }
  }
}

/**
 * Module-level singleton shared by every tool module. Constructing it here (not
 * in `index.ts`) keeps the deferred-config-error pattern: the server boots and
 * answers the host's install-time tools/list smoke test even when the API key is
 * absent — the error only surfaces on the first request.
 */
export const client = new SplitwiseClient();
