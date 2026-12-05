import { defineFleetConfig } from '@chrischall/mcp-utils/test/vitest';

// The fleet preset excludes agent worktrees (.claude/**), node_modules and dist.
// Coverage is reported (npm run test:coverage), not thresholded.
export default defineFleetConfig({
  test: {
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
    },
  },
});
