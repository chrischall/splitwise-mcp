import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { registerImportTools } from '../../src/tools/imports.js';
import { client, OAuthRejectedError, SplitwiseClient } from '../../src/client.js';
import { createTestHarness, parseToolResult } from '../helpers.js';

// sw_list_imported_transactions and friends go through the OAuth v4 path
// (client.requestV4), so the tests stub that method rather than fetch.

const mockV4 = vi.spyOn(client, 'requestV4');
// unlogged_only also reads the user's expenses, over v3.
const mockV3 = vi.spyOn(client, 'request');

function txn(id: string, over: Record<string, unknown> = {}) {
  // The real v4 record shape (mitm capture 2026-12-21): flat, with the source
  // only as an id that resolves against the response's `included.sources`.
  return {
    id,
    amount: '42.50',
    category_id: 12,
    currency_code: 'USD',
    date: '2026-11-20',
    datetime: '2026-11-20T14:03:00Z',
    name: 'BLUE BOTTLE COFFEE',
    raw_name: 'SQ *BLUE BOTTLE #42',
    status: 'posted',
    related_resources: { source: { id: 'src-1' } },
    ...over,
  };
}

const SOURCE = {
  id: 'src-1',
  uuid: 'u-1',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  last_imported_at: '2026-12-21T00:00:00Z',
  status: 'active',
  provider: 'plaid',
  data: {
    logo_asset: 'https://example.test/logo.png',
    logo_asset_dark: 'https://example.test/logo-dark.png',
    institution_name: 'Example Bank',
    name: 'Everyday Checking',
    account_type: 'depository',
    account_subtype: 'checking',
    last_four: '1234',
  },
};

/** A v4 list response: JSON:API-style `data` + `included.sources` + `meta.page.next`. */
function page(rows: unknown[], next = 'AQfqNEXTCURSOR000000000=') {
  return { data: rows, included: { sources: [SOURCE] }, meta: { page: { next } } };
}

let harness: Awaited<ReturnType<typeof createTestHarness>>;

beforeAll(async () => {
  harness = await createTestHarness((server) => registerImportTools(server, client));
});
afterAll(async () => {
  await harness.close();
  mockV4.mockRestore();
  mockV3.mockRestore();
});
beforeEach(() => {
  mockV4.mockReset();
  mockV3.mockReset();
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await harness.callTool(name, args);
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  const parsed = parseToolResult<{ data?: unknown }>(result);
  return (parsed.data ?? parsed) as Record<string, unknown>;
}

describe('sw_list_imported_transactions', () => {
  it('requests only non-removed transactions by default and compacts the rows', async () => {
    mockV4.mockResolvedValue(page([txn('uuid-1')]) as never);
    const out = await call('sw_list_imported_transactions');

    expect(mockV4).toHaveBeenCalledWith('GET', '/imported_transactions', { 'filter[removed]': '0' });
    const rows = out.imported_transactions as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      id: 'uuid-1',
      date: '2026-11-20',
      name: 'BLUE BOTTLE COFFEE',
      amount: '42.50',
      currency_code: 'USD',
      status: 'posted',
      category_id: 12,
      source: { id: 'src-1', provider: 'plaid', institution: 'Example Bank', account: 'Everyday Checking', last_four: '1234' },
    });
  });

  it('resolves each row\'s source id against included.sources', async () => {
    mockV4.mockResolvedValue(page([txn('uuid-1'), txn('uuid-2', { related_resources: { source: { id: 'gone' } } })]) as never);
    const rows = (await call('sw_list_imported_transactions')).imported_transactions as Array<Record<string, unknown>>;
    expect(rows[0]!.source).toMatchObject({ institution: 'Example Bank', last_four: '1234' });
    // An id with no matching source keeps the id rather than inventing details.
    expect(rows[1]!.source).toEqual({ id: 'gone' });
  });

  it('flags transactions Splitwise will not let you split', async () => {
    mockV4.mockResolvedValue(
      page([txn('uuid-1', { unsplittable: { title: 'Not yet supported', detail: 'Pending transactions cannot be split yet.' } })]) as never,
    );
    const rows = (await call('sw_list_imported_transactions')).imported_transactions as Array<Record<string, unknown>>;
    expect(rows[0]!.unsplittable).toBe('Not yet supported: Pending transactions cannot be split yet.');
  });

  it('includes removed transactions when asked', async () => {
    mockV4.mockResolvedValue(page([]) as never);
    await call('sw_list_imported_transactions', { include_removed: true });
    expect(mockV4).toHaveBeenCalledWith('GET', '/imported_transactions', {});
  });

  it('keeps discarded_at, the only thing Splitwise says about a removed transaction', async () => {
    // Live shape 2026-12-21: a removed row is exactly {id, discarded_at}.
    const removed = { id: 'uuid-gone', discarded_at: '2026-12-01T00:00:00Z' };
    mockV4.mockResolvedValue(page([removed, txn('uuid-1')]) as never);
    const rows = (await call('sw_list_imported_transactions', { include_removed: true })).imported_transactions as Array<Record<string, unknown>>;
    expect(rows[0]).toEqual(removed);
    expect(rows[1]).not.toHaveProperty('discarded_at');
  });

  it('surfaces meta.page.next as next_cursor and sends it back as page[after]', async () => {
    mockV4.mockResolvedValue(page([txn('uuid-2')], 'AQfqCURSOR2') as never);
    const out = await call('sw_list_imported_transactions', { cursor: 'AQfqCURSOR1' });
    expect(mockV4).toHaveBeenCalledWith('GET', '/imported_transactions', {
      'filter[removed]': '0',
      'page[after]': 'AQfqCURSOR1',
    });
    expect(out.next_cursor).toBe('AQfqCURSOR2');
  });

  it('omits next_cursor when meta.page.next is absent', async () => {
    mockV4.mockResolvedValue({ data: [txn('uuid-1')], included: { sources: [SOURCE] }, meta: { page: {} } } as never);
    const out = await call('sw_list_imported_transactions');
    expect(out).not.toHaveProperty('next_cursor');
  });

  it('returns Splitwise\'s whole records and sources on view:full', async () => {
    mockV4.mockResolvedValue(page([txn('uuid-3')]) as never);
    const out = await call('sw_list_imported_transactions', { view: 'full' });
    const rows = out.imported_transactions as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ raw_name: 'SQ *BLUE BOTTLE #42', datetime: '2026-11-20T14:03:00Z' });
    expect(out.sources).toEqual([SOURCE]);
  });
});

describe('sw_list_imported_transactions unlogged_only', () => {
  const expense = (transaction_id: string | null, over = {}) => ({ id: 1, transaction_id, deleted_at: null, ...over });
  const ids = (out: Record<string, unknown>) => (out.imported_transactions as Array<{ id: string }>).map((r) => r.id);

  it('drops the transactions a live expense is linked to and counts them', async () => {
    mockV4.mockResolvedValue(page([txn('a'), txn('b'), txn('c', { date: '2026-11-18' })], 'NEXT') as never);
    mockV3.mockResolvedValue({ expenses: [expense('b'), expense(null)] } as never);
    const out = await call('sw_list_imported_transactions', { unlogged_only: true });
    expect(ids(out)).toEqual(['a', 'c']);
    expect(out.logged_omitted).toBe(1);
    expect(out.next_cursor).toBe('NEXT');
    expect(out).not.toHaveProperty('logged_check_incomplete');
    // By update time, two weeks before the page's oldest row: an expense's own date can be edited.
    const url = new URL(mockV3.mock.calls[0]![1] as string, 'https://x.test');
    expect(url.pathname).toBe('/get_expenses');
    expect(url.searchParams.get('updated_after')).toBe('2026-11-04T00:00:00.000Z');
    expect(url.searchParams.has('dated_after')).toBe(false);
  });

  it('treats a transaction whose expense was deleted as unlogged', async () => {
    mockV4.mockResolvedValue(page([txn('a')]) as never);
    mockV3.mockResolvedValue({ expenses: [expense('a', { deleted_at: '2026-12-01T00:00:00Z' })] } as never);
    expect(ids(await call('sw_list_imported_transactions', { unlogged_only: true }))).toEqual(['a']);
  });

  it('filters view:full too', async () => {
    mockV4.mockResolvedValue(page([txn('a'), txn('b')]) as never);
    mockV3.mockResolvedValue({ expenses: [expense('a')] } as never);
    expect(ids(await call('sw_list_imported_transactions', { unlogged_only: true, view: 'full' }))).toEqual(['b']);
  });

  it('says so when it could not read every expense', async () => {
    mockV4.mockResolvedValue(page([txn('a')]) as never);
    mockV3.mockResolvedValue({ expenses: Array.from({ length: 200 }, () => expense(null)) } as never);
    const out = await call('sw_list_imported_transactions', { unlogged_only: true });
    expect(mockV3).toHaveBeenCalledTimes(5);
    expect(out.logged_check_incomplete).toContain('may already be logged');
  });

  it('fails rather than calling rows unlogged when the expenses cannot be read', async () => {
    mockV4.mockResolvedValue(page([txn('a')]) as never);
    mockV3.mockRejectedValue(new Error('boom'));
    expect((await harness.callTool('sw_list_imported_transactions', { unlogged_only: true })).isError).toBe(true);
  });

  it('reads no expenses without the flag, or when the page is empty', async () => {
    mockV4.mockResolvedValue(page([txn('a')]) as never);
    await call('sw_list_imported_transactions');
    mockV4.mockResolvedValue(page([]) as never);
    await call('sw_list_imported_transactions', { unlogged_only: true });
    expect(mockV3).not.toHaveBeenCalled();
  });
});

describe('sw_list_imported_transaction_sources', () => {
  it('compacts each source and drops the logo URLs', async () => {
    mockV4.mockResolvedValue({ data: [SOURCE] } as never);
    const out = await call('sw_list_imported_transaction_sources');
    expect(mockV4).toHaveBeenCalledWith('GET', '/imported_transaction_sources');
    expect(out.sources).toEqual([
      {
        id: 'src-1',
        provider: 'plaid',
        status: 'active',
        institution: 'Example Bank',
        account: 'Everyday Checking',
        account_type: 'depository',
        account_subtype: 'checking',
        last_four: '1234',
        last_imported_at: '2026-12-21T00:00:00Z',
      },
    ]);
  });
});

describe('sw_list_wallet_card_accounts', () => {
  it('reads the wallet card accounts endpoint', async () => {
    mockV4.mockResolvedValue({ data: [], included: [] } as never);
    await call('sw_list_wallet_card_accounts');
    expect(mockV4).toHaveBeenCalledWith('GET', '/wallet_card_accounts');
  });

  it('explains that a 401 here may be the endpoint, not the credential', async () => {
    mockV4.mockRejectedValue(new OAuthRejectedError());
    const result = await harness.callTool('sw_list_wallet_card_accounts', {});
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toContain('may not be open to your OAuth consumer');
    expect(text).toContain('sw_list_imported_transaction_sources');
  });

  it('passes any other failure through unchanged', async () => {
    mockV4.mockRejectedValue(new Error('Rate limited by Splitwise API (v4 import)'));
    const result = await harness.callTool('sw_list_wallet_card_accounts', {});
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toContain('Rate limited by Splitwise API (v4 import)');
    expect(text).not.toContain('may not be open');
  });
});

describe('a v4 401', () => {
  it('reaches the tools as OAuthRejectedError', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"errors":[{"status":"401","title":"Unauthorized"}]}', { status: 401 }),
    );
    try {
      const c = new SplitwiseClient({ oauth: { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' } });
      await expect(c.requestV4('GET', '/wallet_card_accounts')).rejects.toBeInstanceOf(OAuthRejectedError);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
