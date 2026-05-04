/**
 * Vitest config — workspace-aware exclude list.
 *
 * Default vitest scans `**\/*.test.{ts,tsx}`. We exclude:
 *   - `node_modules/`, `dist/` (default but explicit for clarity)
 *   - `.claude/worktrees/` — stale local git worktrees that the maintainer
 *     uses for parallel branches; their copies of test files duplicate the
 *     primary tree but their build artifacts (e.g. studio-html.generated.ts)
 *     may be missing, breaking imports. Excluding keeps `npm test` green
 *     regardless of how many worktrees are checked out locally.
 *   - `**\/_archives/` — wiki/conversation archives, never source-of-truth
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '.claude/worktrees/**',
      '**/_archives/**',
    ],
    passWithNoTests: true,
  },
});
