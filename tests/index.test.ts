import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  annotationProblems,
  checkManifestRoster,
  listRegisteredTools,
  type ListedTool,
} from '@chrischall/mcp-utils/test';
import { client } from '../src/client.js';
import { registerUserTools } from '../src/tools/user.js';
import { registerHealthcheckTools } from '../src/tools/healthcheck.js';
import { registerGroupTools } from '../src/tools/groups.js';
import { registerFriendTools } from '../src/tools/friends.js';
import { registerExpenseTools } from '../src/tools/expenses.js';
import { registerReceiptTools } from '../src/tools/receipts.js';
import { registerUtilityTools } from '../src/tools/utilities.js';
import { registerUploadTools } from '../src/tools/uploads.js';
import { registerBatchTools } from '../src/tools/batch.js';
import { registerImportTools } from '../src/tools/imports.js';

// Verify the tool registry covers all expected tools: every registrar on one
// server, read back through `tools/list` (annotations and _meta included).

const ROOT = join(import.meta.dirname, '..');

const expected = [
  'sw_get_current_user', 'sw_get_user', 'sw_update_user',
  'sw_healthcheck',
  'sw_list_groups', 'sw_get_group', 'sw_create_group', 'sw_add_user_to_group', 'sw_remove_user_from_group',
  'sw_delete_group', 'sw_undelete_group',
  'sw_list_friends', 'sw_create_friend', 'sw_delete_friend',
  'sw_list_expenses', 'sw_get_expense', 'sw_create_expense', 'sw_update_expense', 'sw_delete_expense',
  'sw_undelete_expense', 'sw_attach_receipt', 'sw_get_receipt', 'sw_get_upload_url',
  'sw_get_notifications', 'sw_get_categories', 'sw_get_currencies',
  'sw_get_comments', 'sw_create_comment', 'sw_delete_comment',
  'sw_list_imported_transactions', 'sw_list_imported_transaction_sources', 'sw_list_wallet_card_accounts',
  'sw_confirm', 'sw_batch',
];

describe('tool registry', () => {
  let tools: ListedTool[];
  let registered: string[];

  beforeAll(async () => {
    tools = await listRegisteredTools((server) => {
      registerUserTools(server, client);
      registerGroupTools(server, client);
      registerFriendTools(server, client);
      registerExpenseTools(server, client);
      registerReceiptTools(server, client);
      registerUtilityTools(server, client);
      registerUploadTools(server, client);
      registerImportTools(server, client);
      registerHealthcheckTools(server, client);
      registerBatchTools(server, client);
    });
    registered = tools.map((t) => t.name);
  });

  it('registers exactly the expected tools', () => {
    expect([...registered].sort()).toEqual([...expected].sort());
  });

  // The mcpb manifest advertises the tool list to the host at install time, and
  // nothing regenerates it — so it silently drifts whenever a tool is added or
  // renamed. Catch that here rather than in a published bundle.
  it('matches the tool list advertised in manifest.json', () => {
    expect(checkManifestRoster({ root: ROOT, registered })).toEqual([]);
  });

  // Same drift, on the page people read first.
  it('matches the tool count and tool tables in README.md', () => {
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
    const rows = [...readme.matchAll(/^\| `(sw_\w+)` \|/gm)].map((m) => m[1]);
    expect(rows.sort()).toEqual([...registered].sort());
    expect(readme).toContain(`\n${registered.length} tools.`);
  });

  it('documents every server.json setting in README.md', () => {
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
    const { packages } = JSON.parse(readFileSync(join(ROOT, 'server.json'), 'utf8')) as {
      packages: { environmentVariables?: { name: string }[] }[];
    };
    const names = packages.flatMap((p) => p.environmentVariables ?? []).map((v) => v.name);
    expect(names).not.toEqual([]);
    expect(names.filter((n) => !readme.includes(`| \`${n}\` |`))).toEqual([]);
  });

  it('meets the fleet annotation rules', () => {
    expect(annotationProblems(tools)).toEqual([]);
  });

  // Every tool states its hints explicitly (hosts read them to decide whether
  // to prompt). Writes are readOnlyHint:false. destructiveHint follows the
  // fleet's inverse test: false only when a later call in this tool set
  // restores the prior state AND nothing reached another person; anything
  // that invites, notifies or posts to someone else is destructive even when
  // it looks reversible (an undelete cannot un-send its notification).
  // Every tool talks to the Splitwise API, so openWorldHint is true throughout.
  const writes: Record<string, boolean> = {
    sw_update_user: true,
    sw_create_group: false,
    sw_add_user_to_group: true,
    sw_remove_user_from_group: true,
    sw_delete_group: true,
    sw_undelete_group: true,
    sw_create_friend: true,
    sw_delete_friend: true,
    sw_create_expense: true,
    sw_update_expense: true,
    sw_delete_expense: true,
    sw_undelete_expense: true,
    sw_attach_receipt: true,
    sw_get_receipt: false,
    sw_create_comment: true,
    sw_delete_comment: true,
    sw_confirm: true,
    sw_batch: true,
  };

  it('annotates every tool with explicit, consistent hints', () => {
    for (const tool of tools) {
      const destructive = writes[tool.name];
      const want =
        destructive === undefined
          ? { readOnlyHint: true, openWorldHint: true }
          : { readOnlyHint: false, destructiveHint: destructive, openWorldHint: true };
      expect({ name: tool.name, annotations: tool.annotations }).toMatchObject({
        name: tool.name,
        annotations: want,
      });
    }
  });
});
