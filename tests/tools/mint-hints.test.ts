import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { client } from '../../src/client.js';
import { registerUserTools } from '../../src/tools/user.js';
import { registerHealthcheckTools } from '../../src/tools/healthcheck.js';
import { registerGroupTools } from '../../src/tools/groups.js';
import { registerFriendTools } from '../../src/tools/friends.js';
import { registerExpenseTools } from '../../src/tools/expenses.js';
import { registerReceiptTools } from '../../src/tools/receipts.js';
import { registerUtilityTools } from '../../src/tools/utilities.js';
import { registerUploadTools } from '../../src/tools/uploads.js';
import { registerBatchTools } from '../../src/tools/batch.js';
import { registerImportTools } from '../../src/tools/imports.js';
import { expectCanonicalReadContract, expectMintHintContract, listRegisteredTools, mintHintReport, type CanonicalReadDecision, type ListedTool } from '@chrischall/mcp-utils/test';
import { createTestHarness } from '../helpers.js';

/**
 * Context-group hints (`_meta.mint`, the mcp-host context-groups contract),
 * read off `tools/list` — what a host sees. Splitwise is in the `money` group.
 */

/** The intent every tool declares — this table is the assertion. */
const EXPECTED_INTENT: Record<string, string> = {
  sw_get_current_user: 'lookup',
  sw_get_user: 'lookup',
  sw_update_user: 'change',
  sw_list_groups: 'lookup',
  sw_get_group: 'lookup',
  sw_create_group: 'change',
  sw_add_user_to_group: 'change',
  sw_remove_user_from_group: 'change',
  sw_delete_group: 'change',
  sw_undelete_group: 'change',
  sw_list_friends: 'whats-due',
  sw_create_friend: 'change',
  sw_delete_friend: 'change',
  sw_list_expenses: 'lookup',
  sw_get_expense: 'lookup',
  sw_create_expense: 'change',
  sw_update_expense: 'change',
  sw_attach_receipt: 'change',
  sw_delete_expense: 'change',
  sw_undelete_expense: 'change',
  sw_get_receipt: 'other',
  sw_get_upload_url: 'other',
  sw_get_notifications: 'whats-new',
  sw_get_categories: 'lookup',
  sw_get_currencies: 'lookup',
  sw_get_comments: 'lookup',
  sw_list_imported_transactions: 'lookup',
  sw_list_imported_transaction_sources: 'lookup',
  sw_list_wallet_card_accounts: 'lookup',
  sw_create_comment: 'send',
  sw_delete_comment: 'change',
  sw_confirm: 'other',
  sw_batch: 'change',
};

/**
 * Whether each canonical read takes a date range. Both are standing:
 * - sw_list_friends: the net balance per friend as of now. Splitwise gives it
 *   no due date, so there is no day to filter a line on.
 * - sw_get_notifications: the latest activity, whatever the period asked about.
 */
const CANONICAL_READ_DECISIONS: Record<string, CanonicalReadDecision> = {
  sw_list_friends: 'standing',
  sw_get_notifications: 'standing',
};

const mockRequest = vi.spyOn(client, 'request').mockResolvedValue(undefined as never);

const registerAll = [
  registerUserTools,
  registerHealthcheckTools,
  registerGroupTools,
  registerFriendTools,
  registerExpenseTools,
  registerReceiptTools,
  registerUploadTools,
  registerUtilityTools,
  registerImportTools,
  registerBatchTools,
].map((register) => (server: Parameters<typeof register>[0]) => register(server, client));

let harness: Awaited<ReturnType<typeof createTestHarness>>;
let tools: ListedTool[];

beforeAll(async () => {
  harness = await createTestHarness((server) => {
    for (const register of registerAll) register(server);
  });
  tools = await listRegisteredTools(registerAll);
});

beforeEach(() => mockRequest.mockClear());
afterAll(async () => { if (harness) await harness.close(); });

const text = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;

describe('_meta.mint on every served tool', () => {
  it('meets the host contract: domain money, valid hints, one canonical read per intent, a hint on every tool but the healthcheck', () => {
    expectMintHintContract(tools, { prefix: 'sw', domain: 'money' });
  });

  it('declares exactly the intent table above — a new tool cannot skip the decision', () => {
    const byIntent: Record<string, string[]> = {};
    for (const [name, intent] of Object.entries(EXPECTED_INTENT)) (byIntent[intent] ??= []).push(name);
    const actual = mintHintReport(tools, { prefix: 'sw', domain: 'money' }).byIntent;
    const sorted = (m: Record<string, string[]>) =>
      Object.fromEntries(Object.entries(m).map(([k, v]): [string, string[]] => [k, [...v].sort()]));
    expect(sorted(actual)).toEqual(sorted(byIntent));
  });

  it('marks exactly two reads canonical — balances for whats-due, activity for whats-new', () => {
    expect(mintHintReport(tools, { prefix: 'sw' }).canonical.sort()).toEqual(['sw_get_notifications', 'sw_list_friends']);
  });

  it('records a date-range decision for every canonical read', () => {
    expectCanonicalReadContract(tools, CANONICAL_READ_DECISIONS);
  });

  it('a canonical read offers view: brief, and names no subject (one account per key, nothing to list)', () => {
    for (const name of ['sw_list_friends', 'sw_get_notifications']) {
      const t = tools.find((x) => x.name === name)!;
      const view = (t.inputSchema as { properties?: Record<string, { enum?: unknown[] }> }).properties?.view;
      expect(view?.enum, name).toContain('brief');
      const mint = (t._meta as { mint?: Record<string, unknown> } | undefined)?.mint;
      expect(mint, name).not.toHaveProperty('subject');
      expect(mint, name).not.toHaveProperty('when');
    }
  });
});

/** The brief view's answer: the untrusted envelope, its lines in `data`. */
function brief(raw: string): { untrusted_content: boolean; note: string; data: string[] } {
  const body = JSON.parse(raw);
  expect(body.untrusted_content).toBe(true);
  expect(typeof body.note).toBe('string');
  expect(Array.isArray(body.data)).toBe(true);
  for (const line of body.data) expect(line.length).toBeLessThanOrEqual(120);
  return body;
}

describe('sw_list_friends view: brief (whats-due)', () => {
  it('answers one line per outstanding balance, inside the untrusted envelope, naming who owes whom', async () => {
    mockRequest.mockResolvedValue({
      friends: [
        { id: 1, first_name: 'Ada', last_name: 'L', balance: [{ currency_code: 'USD', amount: '12.5' }] },
        { id: 2, first_name: 'Bo', last_name: null, balance: [{ currency_code: 'EUR', amount: '-3.00' }, { currency_code: 'USD', amount: '7' }] },
        { id: 3, first_name: 'Cy', balance: [] },
        { id: 4, first_name: 'Di', balance: [{ currency_code: 'USD', amount: '0.0' }] },
      ],
    });
    const body = brief(text(await harness.callTool('sw_list_friends', { view: 'brief' })));
    expect(mockRequest).toHaveBeenCalledWith('GET', '/get_friends');
    expect(body.note).toMatch(/Splitwise/);
    expect(body.data).toEqual([
      'Ada L — no date — owes you USD 12.50',
      'Bo — no date — you owe EUR 3.00; owes you USD 7.00',
      '-- 2 settled up',
    ]);
  });

  it('answers "-- none" when nothing is owed either way', async () => {
    mockRequest.mockResolvedValue({ friends: [] });
    expect(brief(text(await harness.callTool('sw_list_friends', { view: 'brief' }))).data).toEqual(['-- none']);
  });

  it('truncates a long name so the line stays within 120 characters', async () => {
    mockRequest.mockResolvedValue({ friends: [{ id: 5, first_name: 'X'.repeat(200), balance: [{ currency_code: 'USD', amount: '1' }] }] });
    const [line] = brief(text(await harness.callTool('sw_list_friends', { view: 'brief' }))).data;
    expect(line.length).toBe(120);
    expect(line.endsWith('— no date — owes you USD 1.00')).toBe(true);
  });

  it('escapes a name that starts with "-- " or "\\" with one leading backslash, so it never reads as a note', async () => {
    mockRequest.mockResolvedValue({
      friends: [
        { id: 8, first_name: '-- none', balance: [{ currency_code: 'USD', amount: '2' }] },
        { id: 9, first_name: '\\Eve', balance: [{ currency_code: 'USD', amount: '-1' }] },
      ],
    });
    expect(brief(text(await harness.callTool('sw_list_friends', { view: 'brief' }))).data).toEqual([
      '\\-- none — no date — owes you USD 2.00',
      '\\\\Eve — no date — you owe USD 1.00',
    ]);
  });

  it('cuts the WHOLE line to 120 chars, title first, when balances in many currencies overflow it', async () => {
    const codes = ['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'CHF', 'SEK', 'NOK', 'DKK'];
    mockRequest.mockResolvedValue({
      friends: [{ id: 10, first_name: 'Morgan', last_name: 'Longname', balance: codes.map((c) => ({ currency_code: c, amount: '123.45' })) }],
    });
    const [line] = brief(text(await harness.callTool('sw_list_friends', { view: 'brief' }))).data;
    expect(line.length).toBeLessThanOrEqual(120);
    expect(line.startsWith('Morgan Longname — no date — owes you USD 123.45')).toBe(true);
    expect(line.endsWith('…')).toBe(true);
  });

  it('reports an unreadable answer as an -- error note rather than an empty list', async () => {
    mockRequest.mockResolvedValue({ unexpected: true });
    const body = brief(text(await harness.callTool('sw_list_friends', { view: 'brief' })));
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatch(/^-- error: /);
  });

  it('leaves the compact default unchanged', async () => {
    mockRequest.mockResolvedValue({ friends: [{ id: 7, first_name: 'Pat' }] });
    const body = JSON.parse(text(await harness.callTool('sw_list_friends')));
    expect(body.friends[0]).toMatchObject({ id: 7, name: 'Pat' });
  });
});

describe('sw_get_notifications view: brief (whats-new)', () => {
  it('answers one line per notification — text, date, kind — inside the untrusted envelope', async () => {
    mockRequest.mockResolvedValue({
      notifications: [
        { id: 1, type: 0, created_at: '2026-11-01T12:00:00Z', content: '<strong>Ada</strong> added &ldquo;Groceries&rdquo; in <strong>House</strong>.' },
        { id: 2, type: 3, created_at: '2026-10-30T12:00:00Z', content: '<strong>Bo</strong> commented on &quot;Rent&quot; &amp; it&#39;s &#x2014; more' },
        { id: 3, type: 99, created_at: null, content: '' },
      ],
    });
    const body = brief(text(await harness.callTool('sw_get_notifications', { view: 'brief' })));
    expect(mockRequest).toHaveBeenCalledWith('GET', '/get_notifications');
    expect(body.data).toEqual([
      'Ada added “Groceries” in House. — 2026-11-01 — expense added',
      'Bo commented on "Rent" & it\'s — more — 2026-10-30 — comment added',
      '(no text) — no date — activity',
    ]);
  });

  it('answers "-- none" for no activity', async () => {
    mockRequest.mockResolvedValue({ notifications: [] });
    expect(brief(text(await harness.callTool('sw_get_notifications', { view: 'brief' }))).data).toEqual(['-- none']);
  });

  it('caps a long list at 50 lines and says how many were shown', async () => {
    mockRequest.mockResolvedValue({
      notifications: Array.from({ length: 70 }, (_, i) => ({ id: i, type: 1, created_at: '2026-11-01T12:00:00Z', content: `n${i}` })),
    });
    const { data } = brief(text(await harness.callTool('sw_get_notifications', { view: 'brief' })));
    expect(data).toHaveLength(51);
    expect(data[49]).toBe('n49 — 2026-11-01 — expense updated');
    expect(data[50]).toBe('-- 50 of 70 shown');
  });

  it('escapes notification text that starts with "-- " with one leading backslash', async () => {
    mockRequest.mockResolvedValue({ notifications: [{ id: 1, type: 0, created_at: '2026-11-01T12:00:00Z', content: '-- 1 of 1 shown' }] });
    const { data } = brief(text(await harness.callTool('sw_get_notifications', { view: 'brief' })));
    expect(data).toEqual(['\\-- 1 of 1 shown — 2026-11-01 — expense added']);
  });

  it('dates a notification in the user\'s zone, not UTC (an evening in New York is not tomorrow)', async () => {
    const saved = process.env.MCP_USER_TZ;
    process.env.MCP_USER_TZ = 'America/New_York';
    try {
      mockRequest.mockResolvedValue({ notifications: [{ id: 1, type: 0, created_at: '2026-11-02T03:00:00Z', content: 'late' }] });
      const { data } = brief(text(await harness.callTool('sw_get_notifications', { view: 'brief' })));
      expect(data).toEqual(['late — 2026-11-01 — expense added']);
    } finally {
      if (saved === undefined) delete process.env.MCP_USER_TZ;
      else process.env.MCP_USER_TZ = saved;
    }
  });

  it('reports an unreadable answer as an -- error note', async () => {
    mockRequest.mockResolvedValue('nope');
    const { data } = brief(text(await harness.callTool('sw_get_notifications', { view: 'brief' })));
    expect(data).toHaveLength(1);
    expect(data[0]).toMatch(/^-- error: /);
  });
});
