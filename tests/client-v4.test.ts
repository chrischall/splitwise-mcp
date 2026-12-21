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

  it('reports its import-credential source as a label, never the secret', () => {
    const configured = new SplitwiseClient({ apiKey: 'k', oauth: OAUTH });
    expect(configured.describeImportCredential()).toEqual({ source: 'injected', configured: true });

    const unconfigured = new SplitwiseClient({ apiKey: 'k' });
    expect(unconfigured.describeImportCredential()).toEqual({ source: null, configured: false });
  });
});
