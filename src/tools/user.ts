import { z } from 'zod';
import { PERSON_VIEW_NOTE, SW_VIEWS, viewUser } from '../project.js';
import type { McpServer } from '@modelcontextprotocol/server';
import { minifiedResult, pruneUndefined, resolveView, viewParam } from '@chrischall/mcp-utils';
import type { SplitwiseClient } from '../client.js';
import { CONFIRM_FLOW_SENTENCE, confirmTokenParam, confirmWrite } from './_confirm.js';
import { moneyMeta } from './hints.js';

export function registerUserTools(server: McpServer, client: SplitwiseClient): void {
  server.registerTool(
    'sw_get_current_user',
    {
      description:
        "Get the authenticated Splitwise user's profile. Use the returned id when building custom expense splits. The compact default returns id, name (first_name + last_name joined), email and registration_status; pass view:'full' for Splitwise's raw record, which keeps first_name and last_name separate — the form sw_update_user takes.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: moneyMeta('lookup'),
      inputSchema: z.object({
        view: viewParam(SW_VIEWS, { note: PERSON_VIEW_NOTE }),
      }),
    },
    async ({ view }) => {
      const data = await client.request('GET', '/get_current_user');
      return minifiedResult(viewUser(resolveView(view, SW_VIEWS), data));
    },
  );

  server.registerTool(
    'sw_get_user',
    {
      description:
        "Get another Splitwise user's profile by id. Same shape as sw_get_current_user: the compact default merges first_name/last_name into name, and view:'full' keeps them separate.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: moneyMeta('lookup'),
      inputSchema: z.object({
        view: viewParam(SW_VIEWS, { note: PERSON_VIEW_NOTE }),
        id: z.number().describe('User ID'),
      }),
    },
    async ({ id, view }) => {
      const data = await client.request('GET', `/get_user/${id}`);
      return minifiedResult(viewUser(resolveView(view, SW_VIEWS), data));
    },
  );

  server.registerTool(
    'sw_update_user',
    {
      description:
        "Update the current user's profile fields: name, locale and default currency. id must be the current user's id. The login email and password are deliberately not settable here — account credentials are changed in the Splitwise app, not by an assistant. " + CONFIRM_FLOW_SENTENCE,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      _meta: moneyMeta('change'),
      // No `email` / `password`: changing the login email is an account
      // takeover primitive (a password reset to the new address follows), and
      // the only gate would be a model-driven confirmation that injected text from
      // comments, notifications or receipts could talk it into (fleet-audit
      // #250). z.object strips unknown keys, so a caller passing them anyway
      // has them dropped before the request is built.
      inputSchema: z.object({
        id: z.number().describe("User ID (must be the current user's id)"),
        first_name: z.string().optional(),
        last_name: z.string().optional(),
        locale: z.string().optional(),
        default_currency: z.string().optional(),
        confirmToken: confirmTokenParam,
      }),
    },
    async (args, ctx) => {
      const { id, first_name, last_name, locale, default_currency, confirmToken } = args;
      const body = pruneUndefined({
        first_name,
        last_name,
        locale,
        default_currency,
      });
      const gate = await confirmWrite(ctx, {
        tool: 'sw_update_user',
        action: 'user.update',
        summary: `Update current Splitwise user ${id} profile`,
        method: 'POST',
        path: `/update_user/${id}`,
        body,
        target: id,
        confirmToken,
        args,
      });
      if (gate) return gate;
      const data = await client.request('POST', `/update_user/${id}`, body);
      return minifiedResult(data);
    },
  );
}
