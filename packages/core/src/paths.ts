import os from 'node:os';
import path from 'node:path';

/** Root of all CCHub state. Override with CCHUB_HOME (used by tests). */
export function hubHome(): string {
  return process.env.CCHUB_HOME ? path.resolve(process.env.CCHUB_HOME) : path.join(os.homedir(), '.cchub');
}

export const MARKETPLACE_NAME = 'cchub';

export const paths = {
  get home() { return hubHome(); },
  get library() { return path.join(hubHome(), 'library'); },
  get marketplaceJson() { return path.join(hubHome(), 'library', '.claude-plugin', 'marketplace.json'); },
  get plugins() { return path.join(hubHome(), 'library', 'plugins'); },
  get shared() { return path.join(hubHome(), 'library', 'shared'); },
  get mcpServers() { return path.join(hubHome(), 'library', 'mcp-servers'); },
  get sources() { return path.join(hubHome(), 'sources'); },
  get registry() { return path.join(hubHome(), 'projects.json'); },
  get backups() { return path.join(hubHome(), 'backups'); },
  get config() { return path.join(hubHome(), 'config.json'); },
};
