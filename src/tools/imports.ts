import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { asArray, asRecord } from '@chrischall/mcp-utils';
import { OAuthRejectedError, type SplitwiseClient } from '../client.js';
import { UNTRUSTED_DESCRIPTION_SUFFIX, swUntrustedResult } from './_untrusted.js';
import { moneyMeta } from './hints.js';

// Splitwise's v4 "imported transactions" — the bank/card feed the iOS app shows
// under "Add from bank". These endpoints reject the v3 personal API key and
// accept only an OAuth 1.0a signature, so they go through client.requestV4,
// which signs with the operator's OWN registered consumer (see src/oauth.ts).
//
// The payload shape is undocumented. It was read off the app's own traffic
// (mitm capture 2026-12-21, Splitwise iOS 26.12.2):
//
//   GET /imported_transactions?filter[removed]=0  (100 per page)
//   { data: [{ id, amount, category_id, currency_code, date, datetime, name,
//              raw_name, status: 'pending'|'posted',
//              related_resources: { source: { id } },
//              unsplittable?: { title, detail } }],
//     included: { sources: [<source>] },
//     meta: { page: { next: '<opaque cursor>' } } }
//
//   GET /imported_transaction_sources
//   { data: [{ id, uuid, provider, status, last_imported_at, created_at,
//              updated_at, data: { institution_name, name, account_type,
//              account_subtype, last_four, logo_asset, logo_asset_dark } }] }
//
// Records are flat (no JSON:API `attributes` nesting). Without
// `filter[removed]=0` the list also holds removed rows, which are only
// { id, discarded_at }. The cursor goes back as `page[after]`.
//
// Checked live 2026-12-21 with an operator's own consumer: the two endpoints
// above answer 200, while GET /wallet_card_accounts answers 401 to the same
// credential (reason unknown).

type Dict = Record<string, unknown>;

const pruned = (o: Dict): Dict => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** The response's `data` array (empty when absent). */
function dataOf(data: unknown): unknown[] {
  return asArray(asRecord(data)?.data) ?? [];
}

/** The opaque forward cursor, `meta.page.next`. */
function nextCursor(data: unknown): string | undefined {
  const next = asRecord(asRecord(asRecord(data)?.meta)?.page)?.next;
  return typeof next === 'string' && next !== '' ? next : undefined;
}

/** A source as a reconciliation reads it: which bank/card, never its logos. */
function compactSource(raw: unknown): Dict {
  const s = asRecord(raw) ?? {};
  const d = asRecord(s.data) ?? {};
  return pruned({
    id: s.id,
    provider: s.provider,
    status: s.status,
    institution: d.institution_name,
    account: d.name,
    account_type: d.account_type,
    account_subtype: d.account_subtype,
    last_four: d.last_four,
    last_imported_at: s.last_imported_at,
  });
}

/** The row's source: resolved from `included.sources`, or just its id when it isn't there. */
function sourceOf(t: Dict, sources: Map<unknown, unknown>): Dict | undefined {
  const id = asRecord(asRecord(t.related_resources)?.source)?.id;
  if (id === undefined) return undefined;
  const s = sources.get(id);
  if (!s) return { id };
  const c = compactSource(s);
  return pruned({ id: c.id, provider: c.provider, institution: c.institution, account: c.account, last_four: c.last_four });
}

/** One imported transaction, compacted to what a reconciliation needs. */
function compactTransaction(raw: unknown, sources: Map<unknown, unknown>): Dict {
  const t = asRecord(raw) ?? {};
  const u = asRecord(t.unsplittable);
  return pruned({
    id: t.id,
    date: t.date,
    name: t.name,
    amount: t.amount,
    currency_code: t.currency_code,
    status: t.status,
    category_id: t.category_id,
    // A removed row carries nothing but its id and this.
    discarded_at: t.discarded_at,
    source: sourceOf(t, sources),
    // Splitwise refuses to split these ("Not yet supported"): say so, so the
    // model does not try to log one.
    unsplittable: u ? [u.title, u.detail].filter((x) => typeof x === 'string' && x !== '').join(': ') : undefined,
  });
}

export function registerImportTools(server: McpServer, client: SplitwiseClient): void {
  server.registerTool(
    'sw_list_imported_transactions',
    {
      description:
        `List bank/card transactions imported into Splitwise (the iOS app's "Add from bank" feed) — the ones not yet turned into expenses included. Each row is a candidate to log with sw_create_expense (except rows marked unsplittable, which Splitwise will not split), passing imported_transaction_id to link them so Splitwise marks the transaction as used. Removed transactions are excluded unless include_removed is true. Page with cursor (pass next_cursor from the previous call). Needs the OAuth import credential (SPLITWISE_OAUTH_*); without it the tool errors explaining how to set it up. ${UNTRUSTED_DESCRIPTION_SUFFIX}`,
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: moneyMeta('lookup', {
        aliases: ['imported transactions', 'bank transactions', 'card transactions', 'transactions to log', 'add from bank'],
      }),
      inputSchema: z.object({
        view: z
          .enum(['compact', 'full'])
          .describe('compact (default) returns {id, date, name, amount, currency_code, status, category_id, source: {id, provider, institution, account, last_four}, unsplittable?} per transaction (a removed one is only {id, discarded_at}); "full" returns Splitwise\'s whole records (raw_name, datetime, related_resources) plus the sources list.')
          .optional(),
        include_removed: z
          .boolean()
          .describe('true: include transactions the user removed from the feed, which come back as only {id, discarded_at}. Default false.')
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
      const rows = dataOf(data);
      const included = asArray(asRecord(asRecord(data)?.included)?.sources) ?? [];
      const next = nextCursor(data);
      const tail = next !== undefined ? { next_cursor: next } : {};

      if (view === 'full') {
        return swUntrustedResult({ imported_transactions: rows, sources: included, ...tail });
      }
      const sources = new Map(included.map((s) => [asRecord(s)?.id, s] as const));
      return swUntrustedResult({
        imported_transactions: rows.map((r) => compactTransaction(r, sources)),
        ...tail,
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
    async () => {
      const data = await client.requestV4('GET', '/imported_transaction_sources');
      return swUntrustedResult({ sources: dataOf(data).map(compactSource) });
    },
  );

  server.registerTool(
    'sw_list_wallet_card_accounts',
    {
      description:
        `List the user's Splitwise Wallet card accounts. Needs the OAuth import credential (SPLITWISE_OAUTH_*). ${UNTRUSTED_DESCRIPTION_SUFFIX}`,
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: moneyMeta('lookup', { aliases: ['wallet cards', 'splitwise card'] }),
    },
    async () => {
      try {
        return swUntrustedResult(await client.requestV4('GET', '/wallet_card_accounts'));
      } catch (err) {
        if (!(err instanceof OAuthRejectedError)) throw err;
        throw new Error(
          'Splitwise refused the wallet card accounts endpoint (401). It may not be open to your OAuth consumer even when the credential is valid. ' +
            'Call sw_list_imported_transaction_sources: if that works, the credential is fine, and any Splitwise Wallet card is listed there with provider "wallet_card". ' +
            'If it fails too, check your SPLITWISE_OAUTH_* values.',
          { cause: err },
        );
      }
    },
  );
}
