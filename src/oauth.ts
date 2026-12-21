import { createHmac, randomBytes } from 'crypto';

/**
 * OAuth 1.0a (RFC 5849) request signing — the only auth Splitwise's v4 import
 * endpoints accept. Every v3 tool uses a personal API key (a bearer token);
 * the v4 `imported_transactions` family rejects that key and a web session
 * alike, and takes only an OAuth 1.0a HMAC-SHA1 signature.
 *
 * This signs with the OPERATOR'S OWN registered OAuth consumer credentials
 * (consumer key/secret + access token/secret), supplied through config. It
 * contains no credentials of its own and MUST NOT be pointed at another party's
 * consumer secret: doing so would impersonate that client, which is exactly
 * what this repo does not do (see CLAUDE.md / the import config docs).
 *
 * The arithmetic is pinned to Twitter's published worked example in
 * tests/oauth.test.ts — if the base string or signing key drifts, Splitwise
 * answers 401 and nothing else explains why.
 */

/**
 * Percent-encode per RFC 3986 §2.1 as OAuth 1.0a requires: encode everything
 * but the unreserved set `A-Za-z0-9-._~`, upper-case hex, and a space as `%20`
 * (never `+`). `encodeURIComponent` already does exactly that except for the
 * five characters `!*'()`, which it leaves alone, so those are fixed up here.
 */
export function percentEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!*'()]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

/**
 * The signature base string: `METHOD&encode(base-URL)&encode(normalized-params)`.
 * The base URL is the scheme+authority+path with its query dropped; every
 * parameter — the request's query/body params plus the `oauth_*` fields — is
 * percent-encoded, sorted by encoded key (then encoded value), and joined with
 * `&`, then the whole lot percent-encoded a second time into the base string.
 */
export function oauthSignatureBaseString(
  method: string,
  url: string,
  params: Record<string, string>,
): string {
  const parsed = new URL(url);
  const baseUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;

  // Fold in any query params already on the URL, so a caller may pass them
  // either way. Explicit `params` win on a key clash (none expected).
  const all: Record<string, string> = {};
  for (const [k, v] of parsed.searchParams) all[k] = v;
  Object.assign(all, params);

  const normalized = Object.entries(all)
    .map(([k, v]) => [percentEncode(k), percentEncode(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  return `${method.toUpperCase()}&${percentEncode(baseUrl)}&${percentEncode(normalized)}`;
}

/** The user's own registered OAuth 1.0a consumer credentials. */
export interface OAuthCredentials {
  consumerKey: string;
  consumerSecret: string;
  token: string;
  tokenSecret: string;
}

export interface OAuthHeaderInput extends OAuthCredentials {
  method: string;
  /** Absolute request URL (its query string is folded into the signature). */
  url: string;
  /** Extra signed params not in the URL's query string (e.g. form-body fields). */
  params?: Record<string, string>;
  /** Fixed nonce — tests only; omit in production for a fresh random one. */
  nonce?: string;
  /** Fixed UNIX-seconds timestamp — tests only; omit for `now`. */
  timestamp?: string;
}

/**
 * Build the `Authorization: OAuth …` header for one request. The signature
 * covers the method, the URL (query included), the supplied params and the
 * `oauth_*` fields; the signing key is `encode(consumerSecret)&encode(tokenSecret)`.
 * Every rendered value is percent-encoded and double-quoted.
 */
export function buildOAuthHeader(input: OAuthHeaderInput): string {
  const oauthParams: Record<string, string> = {
    oauth_consumer_key: input.consumerKey,
    oauth_nonce: input.nonce ?? randomBytes(24).toString('base64url'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: input.timestamp ?? Math.floor(Date.now() / 1000).toString(),
    oauth_token: input.token,
    oauth_version: '1.0',
  };

  const base = oauthSignatureBaseString(input.method, input.url, {
    ...(input.params ?? {}),
    ...oauthParams,
  });
  const signingKey = `${percentEncode(input.consumerSecret)}&${percentEncode(input.tokenSecret)}`;
  const signature = createHmac('sha1', signingKey).update(base).digest('base64');

  const fields = { ...oauthParams, oauth_signature: signature };
  const rendered = Object.entries(fields)
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${percentEncode(k)}="${percentEncode(v)}"`)
    .join(', ');
  return `OAuth ${rendered}`;
}
