import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.js';
import { readJson, writeJson } from './fsutil.js';

export interface Project {
  name: string;
  path: string;
  plugins: string[];
  addedAt: string;
  /** Set when the project was migrated from a copied claude-workspace. */
  migratedFrom?: { templateVersion: string; at: string; backup: string };
}

interface RegistryFile { projects: Project[] }

function load(): RegistryFile {
  return readJson<RegistryFile>(paths.registry, { projects: [] });
}

function save(r: RegistryFile): void {
  r.projects.sort((a, b) => a.name.localeCompare(b.name));
  writeJson(paths.registry, r);
}

export function listProjects(): Project[] {
  return load().projects;
}

export function findProject(nameOrPath: string): Project | undefined {
  const abs = path.resolve(nameOrPath);
  return load().projects.find((p) => p.name === nameOrPath || p.path === abs);
}

export function upsertProject(p: Project): Project {
  const r = load();
  const i = r.projects.findIndex((x) => x.path === p.path);
  if (i < 0 && r.projects.some((x) => x.name === p.name)) {
    throw new Error(`A different project is already registered as "${p.name}". Use --name.`);
  }
  if (i >= 0) r.projects[i] = { ...r.projects[i], ...p };
  else r.projects.push(p);
  save(r);
  return p;
}

export function removeProject(nameOrPath: string): boolean {
  const r = load();
  const p = findProject(nameOrPath);
  if (!p) return false;
  r.projects = r.projects.filter((x) => x.path !== p.path);
  save(r);
  return true;
}

export function defaultProjectName(dir: string): string {
  const base = path.basename(dir);
  // ".../medizen/claude-workspace" -> "medizen"
  if (/^(claude-workspace|.*-workspace|workspace)$/.test(base) && fs.existsSync(path.dirname(dir))) {
    const parent = path.basename(path.dirname(dir));
    return base === 'claude-workspace' || base === 'workspace' ? parent : base.replace(/-workspace$/, '');
  }
  return base;
}
