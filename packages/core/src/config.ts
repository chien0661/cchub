import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { paths } from './paths.js';
import { defaultClaudeCommand } from './platform.js';
import { readJson, writeJson } from './fsutil.js';

export interface TelegramConfig {
  token?: string;
  /** Forum-enabled supergroup where each session gets a topic. */
  chatId?: number;
  /** Telegram user ids allowed to control sessions. */
  allowedUsers: number[];
  /** Seconds to wait for an Allow/Deny tap before falling back to the terminal prompt. Default 86400 (a day). */
  permissionTimeout: number;
  /** Seconds an AskUserQuestion waits for answers on Telegram before going back to the terminal. Default 86400. */
  questionTimeout?: number;
  /** Post in General when a plan limit crosses these percentages (empty = off). Default [80, 95]. */
  usageAlerts?: number[];
  /** Minutes between automatic cchub updates of every machine (git pull, build, restart when idle). 0 = off. Default 60. */
  autoUpdate?: number;
  /** Also run `claude update` on every machine with the auto update. Default true. */
  autoClaudeUpdate?: boolean;
  /** Model that rewrites long replies for the phone (/friendly). Default "haiku". */
  friendlyModel?: string;
  /**
   * A local Telegram Bot API server (telegram-bot-api --local), e.g. "http://127.0.0.1:8081".
   * Bots on api.telegram.org cannot download files over 20 MB; a local server can (up to 2 GB).
   */
  apiRoot?: string;
  /** Where the local server's files are on this machine, when it runs in Docker: { from: "/var/lib/telegram-bot-api", to: "/srv/tg-bot-api" }. */
  apiFiles?: { from: string; to: string };
}

/** This machine accepts node connections (it runs the Telegram bot for all machines). */
export interface HubServerConfig {
  /** Address to listen on, e.g. the Tailscale IP. */
  host: string;
  port: number;
  /** Allowed nodes: machine name -> sha256 of its token. */
  machines: Record<string, { tokenHash: string; addedAt: string }>;
}

/** This machine is a node of a remote hub. */
export interface LinkConfig {
  url: string;
  token: string;
}

export interface HubConfig {
  /** Name of this machine in a multi-machine setup. */
  machine: string;
  port: number;
  /** Bearer token for the daemon API and hook callbacks. */
  token: string;
  tmuxSocket: string;
  /** Command used to start Claude in a session. */
  claudeCommand: string;
  telegram: TelegramConfig;
  /** agent-bridge: max messages in one session-to-session thread (BRIDGE_MAX_TURNS). Default: the server's (100). */
  bridgeMaxTurns?: number;
  hub?: HubServerConfig;
  link?: LinkConfig;
  /** Web UI on the hub (cchub ui): port on the hub's address. 0 turns it off. Default 47823. */
  uiPort?: number;
}

export const HUB_PORT = 47822;

const DAY = 86_400;
/** 300 s was the old default, written into every config.json; it meant "the default", which is now a day. */
const OLD_DEFAULT_PERMISSION_TIMEOUT = 300;

const DEFAULTS = (): HubConfig => ({
  machine: os.hostname().split('.')[0].toLowerCase(),
  port: 47821,
  token: crypto.randomBytes(24).toString('hex'),
  tmuxSocket: 'cchub',
  claudeCommand: defaultClaudeCommand(),
  telegram: { allowedUsers: [], permissionTimeout: DAY },
});

/** Load config, creating it (mode 600) with a fresh token on first use. */
export function loadConfig(): HubConfig {
  const d = DEFAULTS();
  const file = paths.config;
  const exists = fs.existsSync(file);
  const c = readJson<Partial<HubConfig>>(file, {});
  const cfg: HubConfig = { ...d, ...c, telegram: { ...d.telegram, ...(c.telegram ?? {}) } };
  if (cfg.telegram.permissionTimeout === OLD_DEFAULT_PERMISSION_TIMEOUT) cfg.telegram.permissionTimeout = DAY;
  if (!exists || !c.token) saveConfig(cfg);
  return cfg;
}

export function saveConfig(cfg: HubConfig): void {
  writeJson(paths.config, cfg);
  fs.chmodSync(paths.config, 0o600);
}

export const hashToken = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
export const newMachineToken = () => crypto.randomBytes(32).toString('base64url');
/** Machine names end up in session keys ("<machine>:<id>") and topic titles. */
export const MACHINE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function checkMachineName(name: string): void {
  if (!MACHINE_RE.test(name)) throw new Error('machine name: lowercase letters, digits and "-", max 32 chars (e.g. win-office)');
}

/** The command a node runs to join this hub. */
export const joinCommand = (hub: HubServerConfig, name: string, token: string) => `cchub node join ws://${hub.host}:${hub.port} ${name} ${token}`;

/** Create (or replace) a machine's token on the hub. The token is returned once and only its hash is stored. */
export function addMachine(name: string): { token: string; command: string; replaced: boolean } {
  checkMachineName(name);
  const cfg = loadConfig();
  if (!cfg.hub) throw new Error('run cchub hub init first');
  if (name === cfg.machine) throw new Error(`"${name}" is this hub's own name`);
  const token = newMachineToken();
  const replaced = !!cfg.hub.machines[name];
  cfg.hub.machines[name] = { tokenHash: hashToken(token), addedAt: new Date().toISOString() };
  saveConfig(cfg);
  return { token, command: joinCommand(cfg.hub, name, token), replaced };
}

/** Revoke a machine's token. The caller drops its live link (Fleet.drop) or restarts the daemon. */
export function removeMachine(name: string): void {
  const cfg = loadConfig();
  if (!cfg.hub?.machines[name]) throw new Error(`unknown machine ${name}`);
  delete cfg.hub.machines[name];
  saveConfig(cfg);
}

/** AskUserQuestion wait on Telegram (seconds): never shorter than the Allow/Deny wait. */
export const questionTimeout = (cfg: { telegram: { permissionTimeout: number; questionTimeout?: number } }) =>
  Math.max(cfg.telegram.questionTimeout ?? 86_400, cfg.telegram.permissionTimeout);
