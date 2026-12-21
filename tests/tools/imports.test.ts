import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { registerImportTools } from '../../src/tools/imports.js';
import { client } from '../../src/client.js';
import { createTestHarness, parseToolResult } from '../helpers.js';

// sw_list_imported_transactions and friends go through the OAuth v4 path
// (client.requestV4), so the tests stub that method rather than fetch.

const mockV4 = vi.spyOn(client, 'requestV4');

function txn(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    amount: '42.50',
    currency_code: 'USD',
    date: '2026-11-20',
    datetime: '2026-11-20T14:03:00Z',
    name: 'BLUE BOTTLE COFFEE',
    raw_name: 'SQ *BLUE BOTTLE #42',
    category_id: 12,
    status: 'posted',
    related_resources: { source: { provider: 'plaid' } },
    ...over,
  };
}

let harness: Awaited<ReturnType<typeof createTestHarness>>;

beforeAll(async () => {
  harness = await createTestHarness((server) => registerImportTools(server, client));
});
afterAll(async () => {
  await harness.close();
  mockV4.mockRestore();
});
beforeEach(() => {
  mockV4.mockReset();
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await harness.callTool(name, args);
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  const parsed = parseToolResult<{ data?: unknown }>(result);
  return (parsed.data ?? parsed) as Record<string, unknown>;
}

describe('sw_list_imported_transactions', () => {
  it('requests only non-removed transactions by default and compacts the rows', async () => {
    mockV4.mockResolvedValue({ transactions: [txn('uuid-1')] } as never);
    const out = await call('sw_list_imported_transactions');

    expect(mockV4).toHaveBeenCalledWith('GET', '/imported_transactions', { 'filter[removed]': '0' });
    const rows = out.imported_transactions as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'uuid-1',
      date: '2026-11-20',
      name: 'BLUE BOTTLE COFFEE',
      amount: '42.50',
      currency_code: 'USD',
      status: 'posted',
      category_id: 12,
    });
  });

  it('includes removed transactions when asked', async () => {
    mockV4.mockResolvedValue({ transactions: [] } as never);
    await call('sw_list_imported_transactions', { include_removed: true });
    expect(mockV4).toHaveBeenCalledWith('GET', '/imported_transactions', {});
  });

  it('passes a cursor through as page[after] and surfaces the next one', async () => {
    mockV4.mockResolvedValue({
      transactions: [txn('uuid-2')],
      links: { next: 'https://secure.splitwise.com/api/v4.0/imported_transactions?page%5Bafter%5D=CURSOR2' },
    } as never);
    const out = await call('sw_list_imported_transactions', { cursor: 'CURSOR1' });
    expect(mockV4).toHaveBeenCalledWith('GET', '/imported_transactions', {
      'filter[removed]': '0',
      'page[after]': 'CURSOR1',
    });
    expect(out.next_cursor).toBe('CURSOR2');
  });

  it('returns Splitwise\'s whole record on view:full', async () => {
    mockV4.mockResolvedValue({ transactions: [txn('uuid-3')] } as never);
    const out = await call('sw_list_imported_transactions', { view: 'full' });
    const rows = out.imported_transactions as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ raw_name: 'SQ *BLUE BOTTLE #42', datetime: '2026-11-20T14:03:00Z' });
  });
});

describe('sw_list_imported_transaction_sources / sw_list_wallet_card_accounts', () => {
  it('reads the sources endpoint', async () => {
    mockV4.mockResolvedValue({ imported_transaction_sources: [{ id: 1, provider: 'plaid' }] } as never);
    const out = await call('sw_list_imported_transaction_sources');
    expect(mockV4).toHaveBeenCalledWith('GET', '/imported_transaction_sources');
    expect(out).toBeTruthy();
  });

  it('reads the wallet card accounts endpoint', async () => {
    mockV4.mockResolvedValue({ wallet_card_accounts: [] } as never);
    await call('sw_list_wallet_card_accounts');
    expect(mockV4).toHaveBeenCalledWith('GET', '/wallet_card_accounts');
  });
});
