# splitwise-mcp

MCP server for Splitwise. Wraps the Splitwise REST API (`https://secure.splitwise.com/api/v3.0`) and exposes 34 tools to Claude over stdio. Built on `@chrischall/mcp-utils` (`runMcp`, `createApiClient`, `readEnvVar`, `textResult`).

## Commands

```bash
npm run build          # tsc + mcp-utils-bundle → dist/index.js + dist/bundle.js
npm test               # tsc typecheck (src + tests) + vitest run
npm run skills:check   # skills/*/SKILL.md fleet sections match their sources
npm run test:watch     # vitest watch
npm run test:coverage  # tsc typecheck + vitest run --coverage (v8 reporter, no thresholds)
```

Run locally (requires built `dist/`):
```bash
SPLITWISE_API_KEY=xxx node dist/index.js
```

## Tool naming

All tools are prefixed `sw_` (e.g. `sw_list_expenses`, `sw_create_expense`).

## Architecture

```
src/
  index.ts        # MCP server entry — calls runMcp() from @chrischall/mcp-utils
                  #   with name/version/banner + the register*Tools array
  client.ts       # SplitwiseClient (createApiClient wrapper) + exported `client`
                  #   singleton; reads SPLITWISE_API_KEY, 1× 2s retry, 30s timeout,
                  #   16 MiB response cap (receipts: 25 MiB per call). Also the v4
                  #   OAuth import path: requestV4() signs with SPLITWISE_OAUTH_*
                  #   (resolveOAuth), separate client, no retry (nonce is single-use)
  oauth.ts        # OAuth 1.0a (RFC 5849) HMAC-SHA1 signing for the v4 import API:
                  #   percentEncode, oauthSignatureBaseString, buildOAuthHeader.
                  #   Signs with the OPERATOR'S OWN consumer — no creds of its own
  tools/
    user.ts       # sw_get_current_user, sw_get_user, sw_update_user
    groups.ts     # sw_list_groups, sw_get_group, sw_create_group,
                  #   sw_delete_group, sw_undelete_group,
                  #   sw_add_user_to_group, sw_remove_user_from_group
    friends.ts    # sw_list_friends, sw_create_friend, sw_delete_friend
    expenses.ts   # sw_list_expenses, sw_get_expense, sw_create_expense,
                  #   sw_update_expense, sw_attach_receipt, sw_delete_expense,
                  #   sw_undelete_expense
    _list.ts      # sw_list_expenses' local filters, cursor scan (200/page,
                  #   1000-record budget), rows view, inline comments
    _create.ts    # create pre-flight: category by name (cached), category
                  #   inference, duplicate scan, split:"equal" resolution
    _split.ts     # equalSplit (minor-unit arithmetic) + resolveMember
    _expense-state.ts # deleted-expense pre-check, 403 explanation,
                  #   post_state, undelete verification
    uploads.ts    # sw_get_upload_url — signed PUT on mcp-host's blob store
                  #   (signing: blobStoreFromEnv from @chrischall/mcp-utils/export)
    receipts.ts   # sw_get_receipt — authenticated receipt download,
                  #   inline bytes, and PDF text extraction
    _receipt.ts   # receipt UPLOAD for create/update/attach: loadReceipt (upload_id |
                  #   sandboxed path | base64, magic-byte type check, 10 MiB cap),
                  #   buildReceiptForm, verifyReceiptStored, releaseUpload
                  #   (deletes a used upload_id after a successful write)
    utilities.ts  # sw_get_notifications, sw_get_categories, sw_get_currencies,
                  #   sw_get_comments, sw_create_comment, sw_delete_comment
    imports.ts    # v4 imported-transaction reads (OAuth-signed): sw_list_imported_
                  #   transactions, sw_list_imported_transaction_sources,
                  #   sw_list_wallet_card_accounts. Logging is sw_create_expense +
                  #   imported_transaction_id (a v3 write, not here)
    _confirm.ts   # confirmWrite(): the gate for the group/friend/user writes
    hints.ts      # _meta.mint context-group hints (group `money`): moneyMeta(),
                  #   withToolMeta() for the mcp-utils-registered writes/batch/confirm
    _brief.ts     # view:"brief" for the canonical reads (sw_list_friends = whats-due,
                  #   sw_get_notifications = whats-new): lines in the untrusted envelope
    batch.ts      # sw_confirm (registerConfirmTool) + sw_batch (registerBatchTool),
                  #   registered LAST — sw_batch lists the writes before it
```

Every write (the two undeletes included — a restore puts charges back on other people's balances) is confirm-gated, because Splitwise writes notify other people. A client that can show a prompt is asked (unless `MCP_CONFIRM_ELICITATION=off`); one that cannot gets the two-step token flow (`MCP_CONFIRM_MODE`): the first call does nothing and returns a preview (`action`, `method`, `path`, `willSend`) plus a `confirmToken` bound to exactly that request, and only a call carrying the token writes. Validation (e.g. `split_equally` vs `users`) runs BEFORE the gate, so a bad request is refused on the first call. The gate comes from one of two places:

- **Expense and comment writes** (`sw_create_expense`, `sw_update_expense`, `sw_attach_receipt`, `sw_delete_expense`, `sw_undelete_expense`, `sw_create_comment`, `sw_delete_comment`) are `defineWrite` definitions registered with mcp-utils' `registerWrite`: `plan` (validation + pre-flight reads + the gate fields, no side effects) and `execute` (the write). `registerWrite` adds `confirmToken`, appends the confirm sentence to the description and calls mcp-utils' `confirmWrite` between the two. That split is what lets `sw_batch` run them under one gate; `sw_create_expense` `produces` `expense_id` for later ops. **A new expense-like write goes here**, so it can be batched.
- **Group, friend and user writes** call `confirmWrite(ctx, …)` from `src/tools/_confirm.ts` themselves: the tool takes `confirmToken: confirmTokenParam`, ends its description with `CONFIRM_NOTE` and calls `confirmWrite` before the request.

Either way the tool is confirmable with `sw_confirm({confirmToken})`, which replays the phase-1 arguments mcp-utils kept in memory through the tool's own gate (mcp-utils `docs/CONFIRM-TOKEN.md` §13–14), and the full-arguments repeat call still works.

Each tool file exports a `register<Domain>Tools(server, client)` function that calls `server.registerTool(name, { description, annotations, inputSchema }, handler)` (high-level `McpServer` API with zod schemas). The `SplitwiseClient` is INJECTED as the second argument rather than imported as a module singleton — a hosted per-user deployment builds one client per authenticated user, which a singleton cannot express. `index.ts` passes the register functions to `runMcp`, which builds the `McpServer`, calls each, and connects the stdio transport.

## Environment

```
SPLITWISE_API_KEY=<your key>   # Required. From https://secure.splitwise.com/apps/register
SPLITWISE_OUTPUT_DIR=<path>    # Optional. Where sw_get_receipt writes files (default: ~/Downloads/splitwise-mcp, dir 0700, files 0600)
SPLITWISE_INPUT_DIR=<path>     # Optional. The only dir receipt.path may read; unset (the hosted case) = base64 only

# Imported-transaction tools only (v4 OAuth 1.0a). All four, or the feature is off.
# Must be the OPERATOR'S OWN registered Splitwise consumer — never another app's.
SPLITWISE_OAUTH_CONSUMER_KEY=<key>
SPLITWISE_OAUTH_CONSUMER_SECRET=<secret>
SPLITWISE_OAUTH_TOKEN=<token>
SPLITWISE_OAUTH_TOKEN_SECRET=<secret>
```

Loaded via `loadDotenvSafely` (from `@chrischall/mcp-utils`) from `.env` next to `dist/`, with `override: false` so a host-provided value always wins; a missing `dotenv` module is swallowed (`mcp-utils-bundle` leaves it external, and the host provides env). `readEnvVar` (also from `@chrischall/mcp-utils`) treats blank, `"undefined"`, `"null"`, and unsubstituted `${FOO}` placeholders as unset.

## Testing

Tests live in `tests/` (vitest, `defineFleetConfig`). No real API calls — `fetch` is mocked. Contract tests (server boot, packaging, annotations, mint hints, confirm flow) use the `@chrischall/mcp-utils/test` kit; `tests/helpers.ts` adds `confirmedCall` / `writes`. Coverage is collected (v8) but no thresholds are enforced.

## Plugin / Marketplace

```
.claude-plugin/
  plugin.json       # Claude Code plugin manifest (skill + .mcp.json reference)
  marketplace.json  # Marketplace catalog entry (category: finance)
.mcp.json           # MCP server config referenced by plugin.json
manifest.json       # mcpb manifest (display name, user_config, tool list)
server.json         # MCP registry submission (modelcontextprotocol/registry)
skills/splitwise-mcp/
  SKILL.md          # Claude Code skill — teaches Claude when/how to use the tools
```

## Publishing and versioning

The fleet rules (server.json's 100-char description cap, the version-bearing files release-please bumps, never hand-bumping a version or creating a tag) live in [`chrischall/workflows` `docs/fleet-conventions.md`](https://github.com/chrischall/workflows/blob/main/docs/fleet-conventions.md); `tests/packaging.test.ts` checks them. Here the one extra version-bearing file is `src/index.ts` (`x-release-please-version`).

<!-- pr-workflow:v3 -->
## Pull requests & release notes

Fleet policy — Conventional-Commit PR titles, labels, the auto-review /
auto-merge ladder, auto-review follow-up issues, PR timing, and release PRs —
lives in `~/.claude/CLAUDE.md`. Don't restate it here; the copies drifted.

Shared technical conventions (publishing, bundling, versioning guards,
write-verification, transport archetypes, testing traps) live in
[`chrischall/workflows`](https://github.com/chrischall/workflows):
`docs/fleet-conventions.md`, plus `README.md` for the CI pipeline contract.

## Gotchas

- **ESM + NodeNext**: imports must use `.js` extensions even for `.ts` source files (e.g. `import { SplitwiseClient } from './client.js'`).
- **Rate limiting**: 429 retries once after 2s (via `createApiClient`'s `retry`), then throws `Rate limited by Splitwise API`. Splitwise rate limits are undocumented.
- **Deferred config error**: `SplitwiseClient` does **not** throw at startup when `SPLITWISE_API_KEY` is missing/blank/`"undefined"`/`"null"`/unsubstituted `${...}` — it reads the key through `deferredEnv`, stores the error, and re-raises it (a `no_credential` `McpToolError` whose hint says where to get a key) on the first tool request. This lets the server boot and answer the host's install-time `tools/list` smoke test without a key. A 401 from the API surfaces as `SPLITWISE_API_KEY is invalid or missing`.
- **Build before run**: `dist/` must exist. `npm run build` runs `tsc` (→ `dist/index.js` + per-file output) and then `mcp-utils-bundle` to `dist/bundle.js` (the mcpb manifest entry point).
- **`cost` as strings**: Splitwise wants decimal strings (`"25.00"`), not numbers — `paid_share`/`owed_share` likewise.
- **`split_equally` vs `users[]`**: mutually exclusive in `sw_create_expense` / `sw_update_expense`. `buildExpenseBody` throws if both are passed. Custom splits are flattened into `users__N__user_id` / `..._paid_share` / `..._owed_share` keys.
- **Update replaces the split**: `sw_update_expense` users array must be the FULL participant list — the API replaces, not merges.
- **Soft delete / restore**: delete tools soft-delete; pair each with the matching `*_undelete_*` tool (or the Splitwise web UI).
- **stdio transport**: server logs to **stderr** only — stdout is reserved for JSON-RPC. Same applies to anything added later.
- **Comments live in `utilities.ts`**: `sw_get_comments` / `sw_create_comment` / `sw_delete_comment` are registered by `registerUtilityTools`, not by the expense tools file.
- **Receipts need auth**: the `receipt.original` / `receipt.large` URLs on an expense 401 without the API key. `sw_get_receipt` re-fetches them through `SplitwiseClient.fetchAsset`, which builds a per-origin `createApiClient` and attaches the key **only** for `*.splitwise.com` hosts — a receipt can also be served from a presigned S3 URL, which must never see the key. Errors from that path run through `redactAssetQuery`, which scrubs the exact query bytes that were sent, so a signed query string can't land in a tool result — including when an upstream echoes the whole URL back in its error body.
- **Receipts must not depend on the filesystem**: `sw_get_receipt`'s file write is *best effort*. A hosted deployment runs from a read-only npm cache, so an unconditional write fails the whole call (`EACCES` on `<cache>/node_modules/splitwise-mcp/...`) and the caller — whose sandbox is a different filesystem anyway — can never read the path. The write is wrapped: on failure the tool reports `write_error` and still returns whatever content was asked for, and it only throws when nothing at all reached the caller (no file, no `inline`, no `text`) — with an error naming `inline:true` / `extract_text:true` as the way out. `inline` covers every type: an image block for images, an MCP embedded resource (`{type:'resource', resource:{uri, mimeType, blob}}`) for PDFs and anything else.
- **`unpdf` is lazily imported**: `extract_text` pulls a full pdf.js build (~2.4 MB in `dist/bundle.js`). It's behind `await import('unpdf')` inside the handler so no other receipt path — and no server startup — pays for it. `getDocumentProxy` detaches the buffer it's handed, so `extractPdfText` copies via `Uint8Array.from` first; without that copy the base64 and the file write would see an empty buffer.
- **Receipt upload is multipart**: when `sw_create_expense` / `sw_update_expense` get a `receipt`, the whole expense is sent as multipart/form-data via `SplitwiseClient.requestMultipart` (Splitwise only accepts files that way); without one they stay JSON. The file is loaded and validated BEFORE the confirm gate, and the preview's `willSend.receipt` is `{filename, mime_type, bytes, sha256}` — never the bytes, so a token is bound to the exact file. After the write, `verifyReceiptStored` requires `expenses[0].receipt.original` — Splitwise can 200 with the file dropped, and that must be an error naming the expense, not a success.
- **Pre-flight reads before the gate**: `sw_update_expense` / `sw_attach_receipt` / `sw_create_comment` read the expense first (refuse if deleted); `sw_create_expense` reads categories, recent group expenses (inference) and a ±1-day window (duplicates). All are advisory — a failed read never blocks the write — and everything they add to the preview is bound into the token. Tests count writes with `writes()` from `tests/helpers.ts`, which ignores GETs.
- **`receipt.upload_id`** (hosted): `sw_get_upload_url` signs a PUT for `up/<uuid>/<name>` under `MCP_BLOB_BASE_URL` with `MCP_BLOB_SIGNING_KEY` (both injected by mcp-host; absent on stdio, where the tool explains the alternatives). `loadReceipt` reads it back with a signed GET via `fetchAsset` (anonymous — not a Splitwise host). Only keys matching `UPLOAD_ID_PATTERN` are readable.
- **An upload is single use — deleted once Splitwise has it.** A receipt is financial and personal, so the blob-store copy must not sit there until the retention prune. `LoadedReceipt.uploadId` carries the key from `plan` to `execute`, and `sendExpenseWrite` calls `releaseUpload` only after `verifyReceiptStored` passed. Because the delete lives in `execute`, a direct call, `sw_confirm` and `sw_batch` all clean up, and phase 1 (the preview) never does — the user may still decline. A failed write, or a 200 that dropped the file, keeps the upload so the same `upload_id` can be retried. `releaseUpload` never throws: the expense already exists and an error would invite a duplicate, so the reply carries `upload_deleted: true`, or `false` plus `upload_delete_error` (a 404 on delete counts as deleted — e.g. one upload used by two ops in a batch). It is not `BlobStore.consume`: the read (before the gate) and the write (after it) are separate phases, possibly separate calls. Minting stays hand-rolled rather than `mintUploadSlot`, whose `uploads/<uuid>/<base64url name>` key and camelCase fields would break `UPLOAD_ID_PATTERN` and the `upload_id`/`upload_url` contract callers and the skill use.
- **`receipt.path` is sandboxed**: it reads nothing unless `SPLITWISE_INPUT_DIR` is set (a hosted runner never sets it, so a caller can't make the server upload its own files). Dir and target are both `realpath`-resolved and the target must stay inside; the bytes are read from the handle that was `stat`ed.
- **v4 imported transactions use OAuth 1.0a, not the API key**: the v4 import endpoints (`/imported_transactions`, `/imported_transaction_sources`, `/wallet_card_accounts`) reject the personal API key AND a web session — they take only an OAuth 1.0a HMAC-SHA1 signature. `client.requestV4` signs each request with the four `SPLITWISE_OAUTH_*` values (the OPERATOR'S OWN registered consumer — `src/oauth.ts` holds no credentials and must never be pointed at another app's consumer secret). The query string is built with `percentEncode` so the signed bytes and the sent bytes match exactly (JSON:API `filter[removed]` brackets included). The v4 client sets `retry.count: 0`: an OAuth nonce is single-use, so a retry of the same signed request would be rejected as a replay. All four vars are needed together; with none set the import tools throw a typed `no_credential` error and nothing else is affected. **Credential isolation:** a per-user client (any injected `apiKey`/`oauth`) takes OAuth ONLY from `opts.oauth` — never the process env, which on a hosted server is the operator's — and values are never mixed across sources (`resolveOAuth`). The v4 JSON shape is undocumented; the one in `imports.ts`'s header comment is from a 2026-12-21 mitm capture: flat records in `data`, sources in `included.sources` (rows carry `related_resources.source.id`, plus `related_resources.expense.id` once logged), cursor in `meta.page.next`, and `unsplittable` on rows Splitwise won't split. A create with `imported_transaction_id` reports `imported_transaction_linked` from the returned `transaction_id` and warns (never throws) when unlinked. **An existing expense cannot be linked, nor a transaction discarded**: every route tried live failed (listed in that header comment, with the documented workaround: a $0.01 linked "marker" expense in a group with only the user in it), so `sw_update_expense` refuses `imported_transaction_id` with an error — kept in the schema because zod would otherwise strip it and send an empty update.
- **`manifest.json` tool list**: nothing generates it. `tests/index.test.ts` (`checkManifestRoster`) asserts it matches the registered tools — add new tools in both places.
- **The `.mcpb` is an allowlist**: there is no `.mcpbignore`, so `mcp-publish` packs `manifest.json`, `package.json`, `dist/bundle.js` and `LICENSE`. The bundle is self-contained (the boot suite runs it without `node_modules`); anything else it ever needs at runtime goes in the manifest's `mcpb_include`.
- **Plugin files**: `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` are for Claude Code plugin distribution — not part of the MCP runtime.
