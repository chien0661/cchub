import { defineConfig } from 'vitest/config';

// .claude/worktrees holds other sessions' checkouts: their copies of the tests must not run here.
export default defineConfig({ test: { exclude: ['**/node_modules/**', '**/dist/**', '.claude/**'] } });
