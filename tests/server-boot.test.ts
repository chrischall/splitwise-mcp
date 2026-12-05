// The built artifacts boot and serve tools/list with no credentials: the npm
// bin (dist/index.js) with node_modules, and the .mcpb bundle (dist/bundle.js)
// alone in a temp dir WITHOUT them — the deferred-config-error contract a
// host's install-time smoke test relies on.
import { join } from 'node:path';
import { defineServerBootSuite } from '@chrischall/mcp-utils/test';

defineServerBootSuite({
  root: join(import.meta.dirname, '..'),
  minTools: 25, // a floor, never the exact count
  mustInclude: ['sw_healthcheck', 'sw_list_friends', 'sw_create_expense'],
  blankEnv: ['SPLITWISE_API_KEY'],
});
