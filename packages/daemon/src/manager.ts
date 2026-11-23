import { EventEmitter } from 'node:events';
import {
  Tmux, launchSession, loadSessions, saveSessions, removeWorktree, findProject,
  type HubConfig, type Session, type NewSessionOptions,
} from '@cchub/core';

export interface PermissionRequest {
  sessionId: string;
  toolName: string;
  toolInput: any;
  /** Resolves the held hook request. */
  resolve: (d: PermissionDecision | undefined) => void;
}

/** updatedInput replaces the tool input, e.g. AskUserQuestion answered from Telegram ({ questions, answers }). */
export type PermissionDecision = { behavior: 'allow'; updatedInput?: Record<string, unknown> } | { behavior: 'deny'; message?: string };

/**
 * Remote approver (Telegram). Returns undefined to let Claude show its normal terminal prompt.
 * Must settle within the configured timeout.
 */
export type PermissionHandler = (s: Session, toolName: string, toolInput: any) => Promise<PermissionDecision | undefined>;

export interface ManagerEvents {
  session: [Session];
  removed: [Session];
  /** Claude finished a turn; text is its last reply. */
  reply: [Session, string];
  notification: [Session, { type?: string; message: string }];
}

export class SessionManager extends EventEmitter<ManagerEvents> {
  readonly tmux: Tmux;
  private sessions = new Map<string, Session>();
  permissionHandler?: PermissionHandler;

  constructor(readonly cfg: HubConfig) {
    super();
    this.tmux = new Tmux(cfg.tmuxSocket);
    for (const s of loadSessions()) this.sessions.set(s.id, s);
    this.reconcile();
  }

  list(): Session[] {
    return [...this.sessions.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  get(id: string): Session {
    const s = this.sessions.get(id) ?? [...this.sessions.values()].find((x) => x.id.startsWith(id));
    if (!s) throw new HttpError(404, `no session ${id}`);
    return s;
  }

  private persist(): void {
    saveSessions(this.list());
  }

  private update(s: Session, patch: Partial<Session>): Session {
    Object.assign(s, patch, { updatedAt: new Date().toISOString() });
    this.persist();
    this.emit('session', s);
    return s;
  }

  create(project: string, opts: NewSessionOptions = {}): Session {
    if (!findProject(project)) throw new HttpError(404, `unknown project ${project}`);
    const s = launchSession(this.cfg, this.tmux, project, opts);
    this.sessions.set(s.id, s);
    this.persist();
    this.emit('session', s);
    return s;
  }

  async send(id: string, text: string): Promise<Session> {
    const s = this.get(id);
    if (s.status === 'exited') throw new HttpError(409, `session ${s.id} has exited (resume it first)`);
    await this.tmux.sendText(s.target, text);
    return this.update(s, { lastPrompt: text });
  }

  /** Raw keys, e.g. ["Escape"], ["Down","Enter"], ["1"]. */
  keys(id: string, keys: string[]): Session {
    const s = this.get(id);
    this.tmux.sendKeys(s.target, ...keys);
    return s;
  }

  interrupt(id: string): Session {
    return this.keys(id, ['Escape']);
  }

  screen(id: string, lines = 60): string {
    return this.tmux.capture(this.get(id).target, lines);
  }

  kill(id: string, opts: { removeWorktree?: boolean } = {}): Session {
    const s = this.get(id);
    this.tmux.killWindow(s.target);
    if (opts.removeWorktree && s.worktree) removeWorktree(s.worktree.repo, s.cwd);
    this.sessions.delete(s.id);
    this.persist();
    this.emit('removed', s);
    return s;
  }

  /** Start a new window continuing the same Claude conversation (same id, same cwd). */
  resume(id: string): Session {
    const old = this.get(id);
    if (!old.claudeSessionId) throw new HttpError(409, `session ${old.id} has no Claude session id yet`);
    if (old.status !== 'exited') throw new HttpError(409, `session ${old.id} is still running`);
    this.tmux.killWindow(old.target);
    const s = launchSession(this.cfg, this.tmux, old.project, { resume: old.claudeSessionId, title: old.title, id: old.id, cwd: old.cwd });
    const merged: Session = { ...old, target: s.target, status: 'starting', waitingFor: undefined, updatedAt: s.updatedAt };
    this.sessions.set(old.id, merged);
    this.persist();
    this.emit('session', merged);
    return merged;
  }

  /** Answer Claude's "trust this folder?" dialog with Yes. */
  trust(id: string): Session {
    const s = this.get(id);
    if (!TRUST_RE.test(this.tmux.capture(s.target, 40))) throw new HttpError(409, 'no trust prompt on screen');
    this.tmux.sendKeys(s.target, 'Down', 'Enter');
    return this.update(s, { status: 'starting', waitingFor: undefined });
  }

  /** Mark sessions whose tmux window vanished or whose process exited; detect startup dialogs. */
  reconcile(): void {
    const wins = this.tmux.windows();
    for (const s of this.sessions.values()) {
      const w = wins.get(s.target.replace(/^=/, ''));
      const gone = !w || w.dead;
      if (gone) {
        if (s.status !== 'exited') this.update(s, { status: 'exited', waitingFor: undefined });
        continue;
      }
      // Before SessionStart fires Claude may sit on the folder-trust dialog (default answer: No).
      if (s.status === 'starting' || (s.status === 'waiting' && s.waitingFor === TRUST_MSG)) {
        const screen = this.tmux.capture(s.target, 40);
        if (TRUST_RE.test(screen)) {
          if (s.waitingFor !== TRUST_MSG) {
            this.update(s, { status: 'waiting', waitingFor: TRUST_MSG });
            this.emit('notification', s, { type: 'trust_prompt', message: TRUST_MSG });
          }
        } else if (s.waitingFor === TRUST_MSG) {
          this.update(s, { status: 'starting', waitingFor: undefined });
        }
      }
    }
  }

  /** Handle a Claude hook POST. Returns the JSON body to answer the hook with. */
  async hook(event: string, sessionId: string | undefined, body: any): Promise<unknown> {
    const s = sessionId ? this.sessions.get(sessionId) : undefined;
    if (process.env.CCHUB_DEBUG) console.log(new Date().toISOString(), 'hook', event, sessionId ?? '-', body.notification_type ?? body.source ?? '');
    if (!s) return {}; // not a cchub session: ignore
    switch (event) {
      case 'SessionStart':
        this.update(s, { status: 'idle', claudeSessionId: body.session_id, transcriptPath: body.transcript_path });
        break;
      case 'UserPromptSubmit':
        this.update(s, { status: 'working', waitingFor: undefined, lastPrompt: body.prompt ?? s.lastPrompt });
        break;
      case 'Stop': {
        const text: string = body.last_assistant_message ?? '';
        this.update(s, { status: 'idle', waitingFor: undefined, lastMessage: text, claudeSessionId: body.session_id ?? s.claudeSessionId });
        if (text) this.emit('reply', s, text);
        break;
      }
      case 'Notification': {
        const type: string | undefined = body.notification_type;
        if (type === 'permission_prompt' || type === 'elicitation_dialog' || type === 'agent_needs_input') {
          // keep the detailed text from PermissionRequest (e.g. "Bash: rm -rf x") over the generic notice
          this.update(s, { status: 'waiting', waitingFor: s.status === 'waiting' && s.waitingFor ? s.waitingFor : body.message });
        } else if (type === 'idle_prompt') {
          this.update(s, { status: 'idle' });
        }
        this.emit('notification', s, { type, message: body.message ?? '' });
        break;
      }
      case 'SessionEnd':
        this.update(s, { status: 'exited', waitingFor: undefined });
        break;
      case 'PermissionRequest': {
        const what = describeTool(body.tool_name, body.tool_input);
        this.update(s, { status: 'waiting', waitingFor: what });
        if (!this.permissionHandler) return {};
        let decision: PermissionDecision | undefined;
        try {
          decision = await this.permissionHandler(s, body.tool_name, body.tool_input);
        } catch {
          decision = undefined;
        }
        this.update(s, { status: decision ? 'working' : 'waiting', waitingFor: decision ? undefined : what });
        if (!decision) return {}; // fall back to the terminal dialog
        return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
      }
    }
    return {};
  }
}

export const TRUST_MSG = 'Claude asks whether to trust this folder';
const TRUST_RE = /trust this folder/i;

export function describeTool(name: string, input: any): string {
  if (!input) return name;
  if (name === 'Bash') return `Bash: ${input.command}`;
  if (input.file_path) return `${name}: ${input.file_path}`;
  if (input.url) return `${name}: ${input.url}`;
  const s = JSON.stringify(input);
  return `${name}: ${s.length > 200 ? s.slice(0, 200) + '…' : s}`;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}
