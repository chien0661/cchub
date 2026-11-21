import { run, type RunResult } from './exec.js';
import { MARKETPLACE_NAME } from './paths.js';

export interface InstalledPlugin {
  id: string;
  version: string;
  scope: string;
  enabled: boolean;
  installPath?: string;
  projectPath?: string;
  errors?: string[];
}

const CLAUDE = process.env.CCHUB_CLAUDE_BIN || 'claude';

export function claudeAvailable(): boolean {
  try { return run(CLAUDE, ['--version']).code === 0; } catch { return false; }
}

function claude(args: string[], cwd?: string): RunResult {
  return run(CLAUDE, args, { cwd });
}

function must(r: RunResult, what: string): string {
  if (r.code !== 0) throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

export function marketplaceAdd(libraryDir: string, projectDir: string): void {
  must(claude(['plugin', 'marketplace', 'add', libraryDir, '--scope', 'project'], projectDir), 'claude plugin marketplace add');
}

export function marketplaceUpdate(): RunResult {
  return claude(['plugin', 'marketplace', 'update', MARKETPLACE_NAME]);
}

export function pluginInstall(plugin: string, projectDir: string): void {
  must(claude(['plugin', 'install', `${plugin}@${MARKETPLACE_NAME}`, '--scope', 'project', '-y'], projectDir), `claude plugin install ${plugin}`);
}

export function pluginUninstall(plugin: string, projectDir: string): RunResult {
  return claude(['plugin', 'uninstall', `${plugin}@${MARKETPLACE_NAME}`, '--scope', 'project'], projectDir);
}

export function pluginUpdate(plugin: string, projectDir: string): RunResult {
  return claude(['plugin', 'update', `${plugin}@${MARKETPLACE_NAME}`, '--scope', 'project', '-y'], projectDir);
}

/** Plugins as seen from a project dir (includes user-scope ones). */
export function pluginList(projectDir: string): InstalledPlugin[] {
  const r = claude(['plugin', 'list', '--json'], projectDir);
  if (r.code !== 0) return [];
  try { return JSON.parse(r.stdout) as InstalledPlugin[]; } catch { return []; }
}
