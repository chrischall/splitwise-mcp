import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { asArray, asRecord, minifiedResult } from '@chrischall/mcp-utils';
import type { SplitwiseClient } from '../client.js';
import { UNTRUSTED_DESCRIPTION_SUFFIX, swUntrustedResult } from './_untrusted.js';
import { moneyMeta } from './hints.js';

// Splitwise's v4 "imported transactions" — the bank/card feed the iOS app shows
// under "Add from bank". These endpoints reject the v3 personal API key and
// accept only an OAuth 1.0a signature, so they go through client.requestV4,
// which signs with the operator's OWN registered consumer (see src/oauth.ts).
//
// The v4 payload shape is not part of the documented API; it was mapped from
// the app's own traffic. So the extractors below are deliberately lenient:
// they read the list from whichever key carries it and the forward cursor from
// either a JSON:API `links.next` or a top-level `next_cursor`, rather than
// assuming one exact shape.

/** The keys a v4 list response might carry its array under. */
function listOf(data: unknown, keys: string[]): unknown[] {
  const record = asRecord(data) ?? {};
  for (const key of keys) {
    const value = asArray(record[key]);
    if (value) return value;
  }
  return [];
}

/** The `page[after]` cursor for the next page, from `links.next` or `next_cursor`. */
function nextCursor(data: unknown): string | undefined {
  const record = asRecord(data) ?? {};
  const links = asRecord(record.links);
  const next = links?.next ?? record.next_cursor;
  if (typeof next !== 'string' || next === '') return undefined;
  // A full URL in links.next: pull its page[after]; otherwise it is the cursor itself.
  try {
    const after = new URL(next).searchParams.get('page[after]');
    if (after) return after;
  } catch {
    /* not a URL — treat the whole string as the cursor */
  }
  return next;
}

/** One imported transaction, compacted to what a reconciliation needs. */
function compactTransaction(raw: unknown): Record<string, unknown> {
  const t = asRecord(raw) ?? {};
  const source = asRecord(asRecord(t.related_resources)?.source) ?? asRecord(t.source);
  const out: Record<string, unknown> = {
    id: t.id,
    date: t.date,
    name: t.name,
    amount: t.amount,
    currency_code: t.currency_code,
    status: t.status,
    category_id: t.category_id,
    source: source?.provider ?? source ?? undefined,
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

export function registerImportTools(server: McpServer, client: SplitwiseClient): void {
  server.registerTool(
    'sw_list_imported_transactions',
    {
      description:
        `List bank/card transactions imported into Splitwise (the iOS app's "Add from bank" feed) — the ones not yet turned into expenses included. Each row is a candidate to log with sw_create_expense, passing imported_transaction_id to link them so Splitwise marks the transaction as used. Removed transactions are excluded unless include_removed is true. Page with cursor (pass next_cursor from the previous call). Needs the OAuth import credential (SPLITWISE_OAUTH_*); without it the tool errors explaining how to set it up. ${UNTRUSTED_DESCRIPTION_SUFFIX}`,
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: moneyMeta('lookup', {
        aliases: ['imported transactions', 'bank transactions', 'card transactions', 'transactions to log', 'add from bank'],
      }),
      inputSchema: z.object({
        view: z
          .enum(['compact', 'full'])
          .describe('compact (default) returns {id, date, name, amount, currency_code, status, category_id, source} per transaction; "full" returns Splitwise\'s whole record (raw_name, datetime, related_resources).')
          .optional(),
        include_removed: z
          .boolean()
          .describe('true: include transactions the user removed from the feed. Default false.')
          .optional(),
        cursor: z
          .string()
          .describe('next_cursor from a previous call, to fetch the following page')
          .optional(),
      }),
    },
    async ({ view, include_removed, cursor }) => {
      const query: Record<string, string> = {};
      if (!include_removed) query['filter[removed]'] = '0';
      if (cursor !== undefined) query['page[after]'] = cursor;
      const data = await client.requestV4('GET', '/imported_transactions', query);

      if (view === 'full') {
        const next = nextCursor(data);
        return swUntrustedResult({
          imported_transactions: listOf(data, ['transactions', 'imported_transactions', 'data']),
          ...(next !== undefined ? { next_cursor: next } : {}),
        });
      }
      const rows = listOf(data, ['transactions', 'imported_transactions', 'data']).map(compactTransaction);
      const next = nextCursor(data);
      return swUntrustedResult({
        imported_transactions: rows,
        ...(next !== undefined ? { next_cursor: next } : {}),
      });
    },
  );

  server.registerTool(
    'sw_list_imported_transaction_sources',
    {
      description:
        `List the user's connected imported-transaction sources (Plaid bank links and Splitwise Wallet cards). Needs the OAuth import credential (SPLITWISE_OAUTH_*). ${UNTRUSTED_DESCRIPTION_SUFFIX}`,
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: moneyMeta('lookup', { aliases: ['bank connections', 'linked accounts', 'transaction sources'] }),
    },
    async () => swUntrustedResult(await client.requestV4('GET', '/imported_transaction_sources')),
  );

  server.registerTool(
    'sw_list_wallet_card_accounts',
    {
      description:
        `List the user's Splitwise Wallet card accounts. Needs the OAuth import credential (SPLITWISE_OAUTH_*).`,
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: moneyMeta('lookup', { aliases: ['wallet cards', 'splitwise card'] }),
    },
    async () => minifiedResult(await client.requestV4('GET', '/wallet_card_accounts')),
  );
}
