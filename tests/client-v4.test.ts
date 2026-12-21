import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The v4 import path signs with the operator's OWN OAuth 1.0a consumer, not the
// personal API key the v3 tools use. These tests control what fetch returns and
// assert on the request the client builds.
process.env.SPLITWISE_API_KEY = 'test-key';

const { SplitwiseClient } = await import('../src/client.js');

function jsonResponse(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), { status: 200, ...init });
}

const OAUTH = {
  consumerKey: 'ck',
  consumerSecret: 'cs',
  token: 'tok',
  tokenSecret: 'ts',
};

describe('SplitwiseClient.requestV4 (OAuth 1.0a import path)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('signs v4 requests with an OAuth (not Bearer) header against the v4 base URL', async () => {
    const mockFetch = vi.fn().mockResolvedValue(jsonResponse({ transactions: [] }));
    vi.stubGlobal('fetch', mockFetch);

    const client = new SplitwiseClient({ apiKey: 'BEARER-API-KEY-VALUE', oauth: OAUTH });
    await client.requestV4('GET', '/imported_transactions');

    const [url, init] = mockFetch.mock.calls[0];
    expect(String(url)).toBe('https://secure.splitwise.com/api/v4.0/imported_transactions');
    const auth = (init.headers as Record<string, string>).Authorization;
    expect(auth.startsWith('OAuth ')).toBe(true);
    expect(auth).toContain('oauth_consumer_key="ck"');
    expect(auth).toContain('oauth_signature=');
    // The personal API key must never ride along on the import path.
    expect(auth).not.toContain('Bearer');
    expect(auth).not.toContain('BEARER-API-KEY-VALUE');
  });

  it('encodes JSON:API bracket query params and signs the same bytes it sends', async () => {
    const mockFetch = vi.fn().mockResolvedValue(jsonResponse({ transactions: [] }));
    vi.stubGlobal('fetch', mockFetch);

    const client = new SplitwiseClient({ apiKey: 'k', oauth: OAUTH });
    await client.requestV4('GET', '/imported_transactions', { 'filter[removed]': '0', 'page[after]': 'abc' });

    const [url] = mockFetch.mock.calls[0];
    const sent = String(url);
    expect(sent).toContain('filter%5Bremoved%5D=0');
    expect(sent).toContain('page%5Bafter%5D=abc');
  });

  it('throws a typed no_credential error when OAuth is not configured', async () => {
    const client = new SplitwiseClient({ apiKey: 'k' }); // no oauth
    await expect(client.requestV4('GET', '/imported_transactions')).rejects.toMatchObject({
      kind: 'no_credential',
    });
  });

  it('names the missing variables when OAuth is only partly configured', async () => {
    const client = new SplitwiseClient({ apiKey: 'k', oauth: { consumerKey: 'ck', consumerSecret: 'cs' } });
    await expect(client.requestV4('GET', '/imported_transactions')).rejects.toThrow(/SPLITWISE_OAUTH_TOKEN/);
  });

  // A hosted deployment builds one client per user with that user's apiKey
  // injected. If the operator also set SPLITWISE_OAUTH_* in the process env for
  // themselves, a per-user client must NOT fall back to it — that would hand
  // every user the operator's bank transactions.
  describe('credential isolation', () => {
    const ENV = {
      SPLITWISE_OAUTH_CONSUMER_KEY: 'env-ck',
      SPLITWISE_OAUTH_CONSUMER_SECRET: 'env-cs',
      SPLITWISE_OAUTH_TOKEN: 'env-tok',
      SPLITWISE_OAUTH_TOKEN_SECRET: 'env-ts',
    };
    beforeEach(() => {
      for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('a per-user client (injected apiKey) never signs with the env OAuth credential', async () => {
      const mockFetch = vi.fn().mockResolvedValue(jsonResponse({ data: [] }));
      vi.stubGlobal('fetch', mockFetch);
      const client = new SplitwiseClient({ apiKey: 'user-b-key' });
      await expect(client.requestV4('GET', '/imported_transactions')).rejects.toMatchObject({ kind: 'no_credential' });
      expect(mockFetch).not.toHaveBeenCalled();
      expect(client.describeImportCredential()).toEqual({ source: null, configured: false });
    });

    it('never completes a partly injected credential from env', async () => {
      const client = new SplitwiseClient({ apiKey: 'k', oauth: { consumerKey: 'ck', consumerSecret: 'cs' } });
      await expect(client.requestV4('GET', '/imported_transactions')).rejects.toThrow(
        /missing SPLITWISE_OAUTH_TOKEN, SPLITWISE_OAUTH_TOKEN_SECRET/,
      );
    });

    it('the stdio client (no options) reads the env credential', async () => {
      const mockFetch = vi.fn().mockResolvedValue(jsonResponse({ data: [] }));
      vi.stubGlobal('fetch', mockFetch);
      const client = new SplitwiseClient();
      await client.requestV4('GET', '/imported_transactions');
      const auth = (mockFetch.mock.calls[0][1].headers as Record<string, string>).Authorization;
      expect(auth).toContain('oauth_consumer_key="env-ck"');
      expect(client.describeImportCredential()).toEqual({ source: 'env', configured: true });
    });
  });

  it('reports its import-credential source as a label, never the secret', () => {
    const configured = new SplitwiseClient({ apiKey: 'k', oauth: OAUTH });
    expect(configured.describeImportCredential()).toEqual({ source: 'injected', configured: true });

    const unconfigured = new SplitwiseClient({ apiKey: 'k' });
    expect(unconfigured.describeImportCredential()).toEqual({ source: null, configured: false });
  });
});
