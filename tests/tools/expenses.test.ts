import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { flattenUsers, registerExpenseTools } from '../../src/tools/expenses.js';
import { client } from '../../src/client.js';
import { confirmedCall, createTestHarness } from '../helpers.js';
import { textOf } from '@chrischall/mcp-utils/test';

// Tool registrars use the module-level `client` singleton; spy on its `request`.
const mockRequest = vi.spyOn(client, 'request').mockResolvedValue(undefined as never);

let harness: Awaited<ReturnType<typeof createTestHarness>>;

beforeEach(() => mockRequest.mockClear());
afterAll(async () => { if (harness) await harness.close(); });

describe('expense tools', () => {
  it('setup', async () => {
    harness = await createTestHarness((server) => registerExpenseTools(server, client));
  });

  it('has all 6 expense tools', async () => {
    const tools = await harness.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('sw_list_expenses');
    expect(names).toContain('sw_get_expense');
    expect(names).toContain('sw_create_expense');
    expect(names).toContain('sw_update_expense');
    expect(names).toContain('sw_delete_expense');
    expect(names).toContain('sw_undelete_expense');
  });
});

describe('flattenUsers', () => {
  it('flattens users array to Splitwise flat-param format', () => {
    const result = flattenUsers([
      { user_id: 10, paid_share: '50.00', owed_share: '25.00' },
      { user_id: 20, paid_share: '0.00', owed_share: '25.00' },
    ]);
    expect(result).toEqual({
      'users__0__user_id': 10,
      'users__0__paid_share': '50.00',
      'users__0__owed_share': '25.00',
      'users__1__user_id': 20,
      'users__1__paid_share': '0.00',
      'users__1__owed_share': '25.00',
    });
  });
});

describe('sw_list_expenses', () => {
  it('calls GET /get_expenses with no params when none provided', async () => {
    mockRequest.mockResolvedValue({ expenses: [] });
    await harness.callTool('sw_list_expenses');
    expect(mockRequest).toHaveBeenCalledWith('GET', '/get_expenses');
  });

  it('appends query params when provided', async () => {
    mockRequest.mockResolvedValue({ expenses: [] });
    await harness.callTool('sw_list_expenses', { group_id: 5, limit: 10 });
    expect(mockRequest).toHaveBeenCalledWith('GET', '/get_expenses?group_id=5&limit=10');
  });

  // Splitwise treats limit=0 as "return everything" — an unbounded result the
  // host refuses — so limit is 1..200 and offset a non-negative integer.
  it.each([
    { limit: 0 },
    { limit: 201 },
    { limit: 2.5 },
    { limit: -1 },
    { offset: -1 },
    { offset: 1.5 },
  ])('rejects out-of-range pagination %o without calling Splitwise', async (args) => {
    const result = await harness.callTool('sw_list_expenses', args);
    expect(result.isError).toBe(true);
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('accepts the bounds limit:200, offset:0', async () => {
    mockRequest.mockResolvedValue({ expenses: [] });
    await harness.callTool('sw_list_expenses', { limit: 200, offset: 0 });
    expect(mockRequest).toHaveBeenCalledWith('GET', '/get_expenses?limit=200&offset=0');
  });
});

describe('sw_get_expense', () => {
  it('calls GET /get_expense/{id}', async () => {
    mockRequest.mockResolvedValue({ expense: { id: 99 } });
    await harness.callTool('sw_get_expense', { id: 99 });
    expect(mockRequest).toHaveBeenCalledWith('GET', '/get_expense/99');
  });
});

describe('sw_create_expense', () => {
  it('sends equal-split body with split_equally:true', async () => {
    mockRequest.mockResolvedValue({ expenses: [{}] });
    await confirmedCall(harness, mockRequest, 'sw_create_expense', { group_id: 1,
      description: 'Dinner',
      cost: '50.00',
      split_equally: true,
    });
    expect(mockRequest).toHaveBeenCalledWith('POST', '/create_expense', {
      group_id: 1,
      description: 'Dinner',
      cost: '50.00',
      split_equally: true,
    });
  });

  it('flattens users array for custom split', async () => {
    mockRequest.mockResolvedValue({ expenses: [{}] });
    await confirmedCall(harness, mockRequest, 'sw_create_expense', { group_id: 1,
      description: 'Dinner',
      cost: '50.00',
      users: [
        { user_id: 10, paid_share: '50.00', owed_share: '25.00' },
        { user_id: 20, paid_share: '0.00', owed_share: '25.00' },
      ],
    });
    expect(mockRequest).toHaveBeenCalledWith('POST', '/create_expense', expect.objectContaining({
      'users__0__user_id': 10,
      'users__1__user_id': 20,
    }));
  });

  it('throws if both split_equally and users are provided', async () => {
    // The guard runs before the confirmation gate, so it refuses on the first
    // call and still refuses when a confirmToken is supplied.
    const args = { group_id: 1, description: 'Dinner', cost: '50.00',
      split_equally: true,
      users: [{ user_id: 10, paid_share: '50.00', owed_share: '50.00' }],
    };
    for (const call of [args, { ...args, confirmToken: 'any-token' }]) {
      const result = await harness.callTool('sw_create_expense', call);
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain('Provide either split_equally or users, not both');
    }
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('includes optional fields when provided', async () => {
    mockRequest.mockResolvedValue({ expenses: [{}] });
    await confirmedCall(harness, mockRequest, 'sw_create_expense', { group_id: 1,
      description: 'Dinner',
      cost: '50.00',
      split_equally: true,
      currency_code: 'EUR',
      date: '2026-03-18T00:00:00Z',
      category_id: 15,
      details: 'Team dinner',
    });
    expect(mockRequest).toHaveBeenCalledWith('POST', '/create_expense', expect.objectContaining({
      currency_code: 'EUR',
      category_id: 15,
      details: 'Team dinner',
    }));
  });
});

describe('sw_update_expense', () => {
  it('calls POST /update_expense/{id} with provided fields only', async () => {
    mockRequest.mockResolvedValue({ expense: {} });
    await confirmedCall(harness, mockRequest, 'sw_update_expense', { expense_id: 42,
      description: 'Updated dinner',
      cost: '60.00',
    });
    expect(mockRequest).toHaveBeenCalledWith('POST', '/update_expense/42', {
      description: 'Updated dinner',
      cost: '60.00',
    });
  });

  it('throws if both split_equally and users provided in update', async () => {
    // The guard runs before the confirmation gate, so it refuses on the first
    // call and still refuses when a confirmToken is supplied.
    const args = { expense_id: 42,
      split_equally: true,
      users: [{ user_id: 1, paid_share: '50.00', owed_share: '50.00' }],
    };
    for (const call of [args, { ...args, confirmToken: 'any-token' }]) {
      const result = await harness.callTool('sw_update_expense', call);
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain('Provide either split_equally or users, not both');
    }
    expect(mockRequest).not.toHaveBeenCalled();
  });
});

describe('sw_delete_expense', () => {
  it('calls POST /delete_expense/{id}', async () => {
    mockRequest.mockResolvedValue({ success: true });
    const { result } = await confirmedCall(harness, mockRequest, 'sw_delete_expense', { id: 42 });
    expect(mockRequest).toHaveBeenCalledWith('POST', '/delete_expense/42');
    expect((result.content[0] as { text: string }).text).toContain('true');
  });
});

describe('sw_undelete_expense', () => {
  it('is confirm-gated: previews first, then calls POST /undelete_expense/42 with the token', async () => {
    mockRequest.mockResolvedValue({ success: true });
    const { phase1, result } = await confirmedCall(harness, mockRequest, 'sw_undelete_expense', { id: 42 });
    expect(phase1.preview).toMatchObject({ method: 'POST', path: '/undelete_expense/42' });
    expect(mockRequest).toHaveBeenCalledWith('POST', '/undelete_expense/42');
    expect(result.isError).toBeFalsy();
  });

  it('is annotated destructive: the restore notifies every participant, which no later call can undo', async () => {
    const tool = (await harness.client.listTools()).tools.find((t) => t.name === 'sw_undelete_expense');
    expect(tool!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    expect(tool!.description).toContain('confirmToken');
  });
});

describe('confirm-gate', () => {
  it('sw_delete_expense without confirmToken returns a preview and makes NO network call', async () => {
    const result = await harness.callTool('sw_delete_expense', { id: 5 });
    expect(mockRequest).not.toHaveBeenCalled();
    const body = JSON.parse(textOf(result));
    expect(body.status).toBe('confirmation-required');
    expect(body.preview).toMatchObject({ method: 'POST', path: '/delete_expense/5' });
  });

  it('sw_create_expense without confirmToken returns a preview and makes NO network call', async () => {
    const result = await harness.callTool('sw_create_expense', { group_id: 0, description: 'x', cost: '1.00', split_equally: true });
    expect(mockRequest).not.toHaveBeenCalled();
    const body = JSON.parse(textOf(result));
    expect(body.status).toBe('confirmation-required');
    expect(body.preview.willSend).toEqual({ group_id: 0, description: 'x', cost: '1.00', split_equally: true });
  });
});
