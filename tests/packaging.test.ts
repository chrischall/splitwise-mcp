// Publish-time invariants that otherwise only fail once a tag exists: the
// plugin manifest's `mcpServers`, `.mcp.json` launching the npm package, the
// server.json registry limits, the mcpb manifest schema, and every
// version-bearing file registered with release-please. The checks live in
// `@chrischall/mcp-utils/test`; this file only points them at the repo.
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { checkPackaging, checkReleaseFiles } from '@chrischall/mcp-utils/test';

const ROOT = join(import.meta.dirname, '..');

describe('packaging', () => {
  it('package.json, plugin.json, .mcp.json, server.json and manifest.json are publishable', () => {
    expect(checkPackaging({ root: ROOT })).toEqual([]);
  });

  it('every version-bearing file is registered with release-please and in sync', () => {
    expect(checkReleaseFiles({ root: ROOT, versionFiles: ['src/index.ts'] })).toEqual([]);
  });
});
