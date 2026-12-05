// Context-group hints, published on each tool as `_meta.mint` (the mcp-host
// context-groups contract). The vocabulary and builder live in
// `@chrischall/mcp-utils/mint`; this file holds only Splitwise's own choices.
//
// `subject` and `when` name THIS tool's own argument names (the host fills
// them), never values; `aliases` are the words a person says — lowercase, at
// most 8, each at most 40 chars. Splitwise names no `subject` anywhere: one API
// key is one account, and nothing here is a set of subjects a person would
// name (friends and groups are counterparties, not whose-question-is-this).
//
// `_meta` goes straight into `server.registerTool`, `defineWrite`,
// `registerConfirmTool` and `registerBatchTool` — no registerTool patching.

import { mintMeta } from '@chrischall/mcp-utils/mint';

/** `_meta` for a Splitwise tool: every tool here is in the `money` group. */
export const moneyMeta = mintMeta('money');

/** The words a person says about a write that puts a charge on someone. */
export const EXPENSE_WRITE_ALIASES = ['split a bill', 'add an expense', 'log an expense', 'split the cost', 'i paid for'];
