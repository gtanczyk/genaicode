import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { supportHelp } from '../support.js';
import { detectAgents } from '../agents/discovery.js';
import { isAgentUsable, type AgentAuthState, type AgentInspection } from '../agents/status.js';
import type { ArtifactStore } from '../agents/artifacts.js';
import { outputText, type McpTool } from '../agents/mcp-tools.js';
import {
  createAgentSession,
  type AgentSession,
  type AgentSessionOptions,
  type SessionState,
} from '../agents/session.js';
import {
  agentSessionSources,
  archiveKey,
  codexProjects,
  findSession,
  isDisallowedWorkspace,
  isNeutralHome,
  isSameDir,
  listSessions,
  readConversations,
  readSession,
  readTopics,
  resolveSessionWorkspace,
  resolveTopicWorkspace,
  saveConversation,
  type ConversationOrigin,
  type TopicStore,
} from '../agents/sessions/index.js';
import { isWithin, promptLine } from '../agents/sessions/files.js';
import type { SessionSource } from '../agents/sessions/types.js';
import type { TowerInbox, TowerDecision, TowerView } from '../agents/sessions/tower.js';
import {
  formatSessionUpdate,
  label,
  type SessionSendGate,
  type SessionSendTarget,
  type SessionSendUpdate,
} from '../agents/sessions/send-tool.js';
import type { ChatSessionRelay } from '../react/session-relay.js';
import type {
  AgentBudget,
  AgentMode,
  AgentTask,
  ApprovalDecision,
  CodingAgent,
  McpServer,
  QuestionAnswers,
} from '../agents/types.js';
import { parseShell, parseSlash, SLASH_COMMANDS } from './format.js';
import { formatTruncationReason } from './transcript.js';

export interface AgentChoice {
  name: string;
  command: string;
  installed: boolean;
  resume: boolean;
  steer: boolean;
  /** The store its sessions are listed from (`SessionInfo.source`), when it has one. */
  store?: string;
  /** Whether the agent can ask the person to choose (own tool, or `ask_user` over MCP). */
  canAsk?: boolean;
  /** The effort levels it takes, in its own words. Absent: none. */
  effort?: readonly string[];
  /** Model names it is known to take (`capabilities.models`). Absent: none known. */
  models?: readonly string[];
  /** Supports Plan mode (`/plan`). */
  canPlan?: boolean;
  /** Local sign-in state when inspected: `ready`, `signed-out`, or `unknown`. */
  auth?: AgentAuthState;
  /** True when the binary exists on PATH but failed to execute. */
  broken?: boolean;
  /** Resolved executable path on PATH. */
  path?: string;
  /** CLI version when reported by `--version`. */
  version?: string;
  /** Plan or auth method label reported by the CLI (e.g. `Max`, `ChatGPT`, `API key`). */
  plan?: string;
  /** Actionable note (broken binary error, duplicate installs, etc.). */
  hint?: string;
}

/** A line from the front end itself (agent switched, help...), shown after turn `afterTurn`. */
export interface Notice {
  id: number;
  afterTurn: number;
  text: string;
  tone: 'info' | 'error';
  /** Live card for a message relayed to another session via `sessions_send`. */
  relay?: ChatSessionRelay;
}

/** Metadata of the active conversation in `--home` mode. */
export interface ConversationMeta {
  recordId?: string;
  id: string;
  cwd: string;
  origin: ConversationOrigin;
  title?: string;
  topic?: { id: string; name: string };
}

export interface RecoveredDraft {
  id: string;
  prompts: string[];
}
export interface ChatView {
  recoveredDraft?: RecoveredDraft;
  session: SessionState;
  notices: Notice[];
  agents: AgentChoice[];
  /** Bark (web) or ring the terminal bell (TUI) when the agent needs you or finishes. */
  bark: boolean;
  /** Every permission request is approved without asking (`--yes`, `/auto`). */
  autoApprove: boolean;
  /**
   * Counts the conversations shown: a new one (`/clear`, another chat opened) adds one. A setting
   * meant for one conversation (`setAutoApprove`) names it by this number.
   */
  generation?: number;
  tower?: TowerView;
  /** `!commands` still running; stop() ends them. */
  shells: number;
  /** True when no agent is ready/usable yet (`genaicode ui` onboarding setup state). */
  setup?: boolean;
  /** Active conversation metadata when running in `--home` mode. */
  conversation?: ConversationMeta;
}

/** Opens the session in the browser from the terminal chat (`/web`). */
export interface WebHandoff {
  /** Start the browser UI on this session, or reuse the running one, and open it. Resolves to its URL. */
  open(): Promise<string>;
  /** Stop the browser UI. Resolves false when it was not running. */
  close(): Promise<boolean>;
}

/** Where a prompt or slash command was typed. */
export type ChatSource = 'terminal' | 'web';

export interface ChatOptions {
  chatId?: string;
  restoredConversation?: ConversationMeta;
  initialUsage?: AgentSessionOptions['initialUsage'];
  schedule?(text: string, send: () => void): void;
  cancelWaiting?(): void;
  sharedInbox?: boolean;
  /** The interactive CLI confirms SIGINT before initiating shutdown. */
  guardedInterrupt?: boolean;
  /** Saved default for a fresh project conversation. Resumed sessions keep their selected agent. */
  projectLead?(cwd: string): Promise<string | undefined>;
  agents: readonly CodingAgent[];
  /**
   * The stores the Sessions view, `/continue` and `--from` read. Default: those of `agents`. Give
   * more when `agents` is narrowed (to the ones that take MCP servers, say).
   */
  sessionSources?: readonly SessionSource[];
  /** Tools explicitly enabled by `--sessions` or `tower`, also used for local previews. */
  sessionTools?: readonly McpTool[];
  /**
   * Backs the agent's `sessions_send` tool (`sessionSendTool`): the first message to each other
   * session shows as an approval, and the answer it got as a line in the chat.
   * @deprecated The CLI and the desktop app no longer give an agent that tool: handoffs are
   * drafted by the agent and sent by the person. Kept for hosts that built on it; goes in 4.0.
   */
  sessionSend?: SessionSendGate;
  /** Operator inbox shared with the pack's proposal tool in this tower. */
  towerInbox?: TowerInbox;
  /** Show the first five waiting sessions as soon as the tower opens. */
  waitingOnStart?: boolean;
  /** Informational line shown as soon as the chat opens (e.g. auto-selected pack roster). */
  startupNotice?: string;
  /** Agent to start with. Default: the first installed one. */
  agent?: string;
  cwd: string;
  model?: string;
  effort?: string;
  mode?: AgentMode;
  resume?: string;
  env?: NodeJS.ProcessEnv;
  /** Approve every permission request without asking. */
  approveAll?: boolean;
  /** Start with the bark on. Default true; `/bark` toggles it. */
  bark?: boolean;
  onBark?(on: boolean): void;
  /** Rewrites each prompt before it reaches the agent; the transcript shows what was typed. */
  transformPrompt?(prompt: string): string;
  /** Backs `/web`. Without it, `/web` only says the browser UI is not available here. */
  web?: WebHandoff;
  task?: Omit<AgentTask, 'prompt' | 'cwd' | 'model' | 'effort' | 'mode' | 'resume' | 'signal' | 'onApproval' | 'env'>;
  /** Caps on the whole session (`AgentSessionOptions.budget`). */
  budget?: AgentBudget;
  /** Let the agent publish artifacts (`genaicode chat` and `ui` do unless `--no-artifacts`). Default true. */
  artifacts?: boolean;
  /** The running artifact channel, started by the front end (`AgentSessionOptions.artifacts`). */
  artifactChannel?: { store: ArtifactStore; mcpServer?: McpServer };
  /** The running `ask_user` channel (`AgentSessionOptions.questions`), started by the front end. */
  questionChannel?: AgentSessionOptions['questions'];
  progressChannel?: AgentSessionOptions['progress'];
  /** The running `open_project` channel (`AgentSessionOptions.openProject`), started in `--home` mode. */
  openProjectChannel?: AgentSessionOptions['openProject'];
  /** Per-conversation working directory mode (`ui --home`): starts in neutral home, resolves cwd per conversation. */
  home?: boolean;
  /** Opt-in failover: agents (by name) a turn moves to when the current one is out. `/fallback` changes it. */
  fallback?: readonly string[];
  /** Start in `setup` state when no agent CLI is installed instead of throwing `NoAgentError` (`genaicode ui`). */
  allowNoAgent?: boolean;
  /** Called when a turn fails with `failure.kind === 'auth'`, so the host can refresh agent status. */
  onAuthFailure?(agent: string): void;
  /**
   * Called when the user opens or sends to another session (`continueSession`, `sessions_send`,
   * tower inbox), so the host can allow files and artifacts from that session's directory.
   */
  onRoot?(dir: string): void;
  /**
   * Directories already known to host a chat or session (open chats, recent `/api/sessions`
   * listings), checked before scanning every session store on disk.
   */
  knownProjectDirs?(): Iterable<string | undefined>;
}

/** The conversation a window asks for (`ChatController.switchChat`). */
export type ChatSwitch =
  | { type: 'home' }
  /** `chosen`: the person picked the folder in the host's own dialog (`ChatController.startProjectChat`). */
  | { type: 'project'; cwd: string; chosen?: boolean }
  | { type: 'topic'; topic: string }
  /**
   * `source`: the store that holds the session, as two stores may hold the same id.
   * `takeover`: an explicit takeover (`/continue <id>`), as `continueSession`: in `--cwd` mode the
   * turns join the open conversation. Without it the session replaces what is shown: a chat picked
   * in the sidebar.
   */
  | { type: 'continue'; id: string; source?: string; takeover?: boolean }
  /** Keep the open conversation: only drops the requests still waiting to open another. */
  | { type: 'stay' };

/** Where a request stands among those of one window: `seq` grows with every request it makes. */
export interface SwitchOrder {
  window: string;
  seq: number;
}

/** `'refused'` comes with a notice in the chat; `'superseded'` says nothing, a later request decides. */
export type SwitchResult = 'done' | 'refused' | 'superseded';

export interface ChatController {
  recoverPrompts(prompts: string[]): void;
  setBark(on: boolean): void;
  hasShellProcesses(): boolean;
  resourcesIdle(): Promise<void>;
  get(): ChatView;
  subscribe(listener: (view: ChatView) => void): () => void;
  /** A prompt or a slash command. Returns 'quit' when the user asked to leave. Default source: terminal. */
  submit(text: string, source?: ChatSource): 'ok' | 'quit';
  /** Stop the agent's turn (dropping queued prompts) and the running `!commands`. */
  stop(): void;
  /** Show a line from the front end itself. */
  note(text: string, tone?: Notice['tone']): void;
  approve(id: string, decision: ApprovalDecision): boolean;
  /** Answer a pending question of the agent (`AgentSession.answer`). */
  answer(id: string, answers: QuestionAnswers): boolean;
  decideTower(id: string, decision: TowerDecision): Promise<boolean>;
  /** Switch agents. The conversation is handed over unless `fresh`. */
  selectAgent(name: string, options?: { fresh?: boolean }): boolean;
  /** Apply fresh local inspection results (presence, sign-in, broken binaries) and update `setup` state. */
  updateAgents(inspections: readonly AgentInspection[]): void;
  setModel(model: string | undefined): void;
  /**
   * `/auto on|off` for the conversation numbered `generation` (`ChatView.generation`): false, and
   * nothing changes, when another conversation is shown now.
   */
  setAutoApprove(on: boolean, generation: number): boolean;
  /**
   * Take over the session with this id (any agent's, or the one in the store `from.source`; in
   * this directory or below it, or anywhere in `--home` mode): its turns join the chat and the current agent continues it, resuming when
   * the session is its own and getting a handoff otherwise. Resolves false, with a notice, when it cannot.
   */
  continueSession(id: string, from?: { source?: string }): Promise<boolean>;
  /** Start a new conversation in the resolved directory of `topicId` (`--home` mode). */
  startTopicChat(topicId: string): Promise<boolean>;
  /**
   * Start a new conversation in `cwd`, an existing directory given by its absolute path (`--home`
   * mode): the sidebar's "new chat here" on a project. Resolves false, with a notice, when it cannot.
   * `chosen`: the person picked the folder in the host's own dialog, so it need not be one a
   * session already worked in.
   */
  startProjectChat(cwd: string, options?: { chosen?: boolean }): Promise<boolean>;
  /** Start a new conversation back in the neutral home (or current dir in `--cwd` mode). */
  startHomeChat(): boolean;
  /**
   * Open another conversation for a window (the browser page): what the four methods above do, with
   * `order` saying where the request stands among that window's. A request older than one already
   * received from the same window changes nothing and resolves `'superseded'`, however late it
   * arrives; so does one that another request overtook while it waited.
   */
  switchChat(target: ChatSwitch, order?: SwitchOrder, generation?: number): Promise<SwitchResult>;
  /** Move the active conversation into `target.cwd` (used by `open_project` after user confirmation). */
  moveProject(target: { cwd: string; topic?: { id: string; name: string } }): boolean;
  close(): void;
  readonly session: AgentSession;
  /** What the agent published, for the front end that serves it. */
  readonly artifacts?: ArtifactStore;
}

export class NoAgentError extends Error {
  override name = 'NoAgentError';
}

/** Wire an `AgentSession` to the things both front ends share: agent choice, slash commands, notices. */
export function createChatController(options: ChatOptions): ChatController {
  const env = options.env ?? process.env;
  const found = detectAgents(options.agents, env);
  const canAgentAsk = (agent: CodingAgent): boolean =>
    !!agent.capabilities.questions ||
    (!!options.questionChannel && !!agent.capabilities.mcp && !agent.capabilities.remote);
  let agents: AgentChoice[] = found.map(({ agent, path }) => ({
    name: agent.name,
    command: agent.command,
    installed: path !== null,
    ...(path ? { path } : {}),
    resume: !!agent.capabilities.resume,
    steer: !!agent.capabilities.steer,
    ...(agent.sessions?.name ? { store: agent.sessions.name } : {}),
    canAsk: canAgentAsk(agent),
    ...(agent.capabilities.effort?.length ? { effort: agent.capabilities.effort } : {}),
    ...(agent.capabilities.models?.length ? { models: agent.capabilities.models } : {}),
    ...(agent.capabilities.plan ? { canPlan: true } : {}),
  }));
  const byName = new Map(options.agents.map((agent) => [agent.name, agent]));
  const explicitAgent = !!options.agent;
  let userSelectedAgent = false;
  let setup = false;
  let initial: CodingAgent | undefined;
  if (options.agent) {
    initial = byName.get(options.agent);
    if (!initial)
      throw new NoAgentError(`Unknown agent "${options.agent}". Known agents: ${[...byName.keys()].join(', ')}.`);
  } else {
    initial = found.find(({ path }) => path)?.agent;
    if (!initial) {
      if (options.allowNoAgent && options.agents.length) {
        initial = options.agents[0];
        setup = true;
      } else {
        throw new NoAgentError(
          `No supported agent CLI found on PATH. Install one of: ${options.agents.map((a) => a.command).join(', ')}.`,
        );
      }
    }
  }

  const fallbackAgents = (names: readonly string[]) => {
    const unknown = names.filter((name) => !byName.has(name));
    if (unknown.length)
      throw new NoAgentError(`Unknown agent "${unknown[0]}". Known agents: ${[...byName.keys()].join(', ')}.`);
    return [...new Set(names)].map((name) => byName.get(name)!);
  };
  /** `/auto` and the page's "Auto-approve all": for this conversation, each new one starts from `approveAll`. */
  let autoApprove = options.approveAll === true;
  let notices: Notice[] = [];
  let conversationEpoch = 0;
  let transcriptEpoch = 0;
  let switchChain: { window: string; first: number } | undefined;
  const advanceConversation = (window?: string, keepTranscript = false) => {
    switchChain = window
      ? switchChain?.window === window
        ? switchChain
        : { window, first: conversationEpoch }
      : undefined;
    conversationEpoch += 1;
    if (!keepTranscript) transcriptEpoch = conversationEpoch;
  };
  let contextEpoch = 0;
  const relayNotices = new Map<number, number>();
  const relayEpochs = new Map<number, { conversation: number; context: number }>();
  let closed = false;
  const session = createAgentSession({
    initialUsage: options.initialUsage,
    ...(options.fallback?.length ? { fallback: fallbackAgents(options.fallback) } : {}),
    agent: initial,
    cwd: options.restoredConversation?.cwd ?? options.cwd,
    model: options.model,
    effort: options.effort,
    mode: options.mode,
    resume: options.resume,
    task: { ...options.task, env },
    ...(options.budget ? { budget: options.budget } : {}),
    transformPrompt: options.transformPrompt,
    ...(options.artifactChannel ? { artifacts: options.artifactChannel } : {}),
    ...(options.questionChannel ? { questions: options.questionChannel } : {}),
    ...(options.progressChannel ? { progress: options.progressChannel } : {}),
    ...(options.openProjectChannel ? { openProject: options.openProjectChannel } : {}),
    autoApprove: () => (autoApprove ? 'approve' : undefined),
  });
  const homeMode = options.home === true;
  const homeDir = options.cwd;
  let conversation: ConversationMeta | undefined =
    options.restoredConversation ??
    (homeMode || options.chatId
      ? { id: options.chatId ?? randomUUID(), cwd: homeDir, origin: homeMode ? 'home' : 'project' }
      : undefined);
  let recoveredDraft: RecoveredDraft | undefined;
  let spent = options.initialUsage;
  let pendingSave = Promise.resolve();
  let lastSavedKey = '';
  let nextNotice = 1;
  let bark = options.bark ?? true;
  const inbox = options.towerInbox;
  const shells = new Set<ChildProcess>();
  const groups = new Map<ChildProcess, { stopping: boolean }>();
  const onShellsStopped = new Set<() => void>();
  const syncConversation = (state: SessionState) => {
    if (!conversation) return;
    let next = conversation;
    if (next.cwd !== state.cwd) next = { ...next, cwd: state.cwd };
    if (!next.title && state.turns.length) next = { ...next, title: promptLine(state.turns[0]!.prompt, 120) };
    conversation = next;
    if (setup || (!state.turns.length && !state.sessionId && !(homeMode && next.origin === 'project'))) return;
    const source = byName.get(state.agent)?.sessions?.name;
    if (state.status === 'idle') spent = { usage: state.usage, costUsd: state.costUsd };
    const key = JSON.stringify([
      spent,
      next.id,
      next.cwd,
      next.origin,
      next.title,
      next.topic?.id,
      state.agent,
      state.sessionId,
    ]);
    if (key === lastSavedKey) return;
    lastSavedKey = key;
    pendingSave = saveConversation(
      {
        usage: spent?.usage,
        costUsd: spent?.costUsd,
        id: next.recordId ?? next.id,
        cwd: next.cwd,
        origin: next.origin,
        ...(next.title ? { title: next.title } : {}),
        ...(next.topic ? { topicId: next.topic.id, topicName: next.topic.name } : {}),
        agent: state.agent,
        ...(source ? { source } : {}),
        ...(state.sessionId ? { sessionId: state.sessionId } : {}),
        updatedAt: Date.now(),
      },
      env,
    ).catch(() => undefined);
  };
  const snapshot = (): ChatView => {
    const state = session.get();
    syncConversation(state);
    return {
      session: state,
      notices,
      ...(recoveredDraft ? { recoveredDraft } : {}),
      agents,
      bark,
      autoApprove,
      generation: conversationEpoch,
      shells: shells.size,
      ...(setup ? { setup: true } : {}),
      ...(inbox ? { tower: inbox.view(state, options.chatId) } : {}),
      ...(conversation ? { conversation } : {}),
    };
  };
  let view = snapshot();
  let batching = 0;
  const listeners = new Set<(view: ChatView) => void>();
  const publish = () => {
    if (batching > 0) return;
    view = snapshot();
    for (const listener of [...listeners]) {
      try {
        listener(view);
      } catch {
        // Keep other subscribers going.
      }
    }
  };
  const reportedAuthTurns = new Set<number>();
  const unsubscribe = session.subscribe((state) => {
    publish();
    if (!options.onAuthFailure) return;
    for (const turn of state.turns) {
      if (turn.result?.failure?.kind === 'auth' && !reportedAuthTurns.has(turn.id)) {
        reportedAuthTurns.add(turn.id);
        options.onAuthFailure(turn.agent);
      }
    }
  });
  const notice = (text: string, tone: Notice['tone'] = 'info') => {
    if (closed) return;
    notices = [...notices, { id: nextNotice++, afterTurn: session.get().turns.length, text, tone }].slice(-200);
    publish();
  };

  const offInbox = inbox?.subscribe(publish);
  const refreshInbox = () => {
    void inbox?.refresh().catch(() => notice('Could not refresh the tower inbox.', 'error'));
  };
  const inboxTimer = inbox && !options.sharedInbox ? setInterval(refreshInbox, 15_000).unref() : undefined;
  if (inbox) refreshInbox();
  // Shell commands started by the operator, e.g. a dev server in this project.
  // Process groups to end on /stop and exit, while anything in them runs: a shell can exit
  // before what it started (`server &`, or on SIGTERM), so a group outlives its shell here
  // until it is empty, or until its SIGKILL once stopped.
  let sweep: ReturnType<typeof setInterval> | undefined;
  const drop = (child: ChildProcess) => {
    groups.delete(child);
    if (groups.size) return;
    for (const resolve of onShellsStopped) resolve();
    onShellsStopped.clear();
    unwatchShells(onEnd);
    clearInterval(sweep);
    sweep = undefined;
  };
  // Forget the groups whose shell exited once nothing runs in them any more.
  const prune = () => {
    for (const [child, group] of groups) {
      if (!shells.has(child) && !group.stopping && !groupAlive(child)) drop(child);
    }
  };
  /** SIGTERM, then SIGKILL for what still runs after a moment; SIGKILL at once when this process ends. */
  const stopShells = (now = false) => {
    prune();
    for (const [child, group] of groups) {
      killTree(child, now ? 'SIGKILL' : 'SIGTERM');
      if (now || group.stopping) continue;
      group.stopping = true;
      setTimeout(() => {
        killTree(child, 'SIGKILL');
        drop(child);
      }, KILL_AFTER_MS).unref();
    }
    return groups.size;
  };
  const stopAll = () => {
    options.cancelWaiting?.();
    session.stop();
    if (stopShells()) notice('Stopping the shell commands.');
  };
  const onEnd = (signal?: NodeJS.Signals) => {
    if (signal !== 'SIGINT' || !options.guardedInterrupt) stopShells(true);
  };
  const runShell = (command: string) => {
    if (!command) {
      notice('Type a command after !, e.g. !npm test.', 'error');
      return;
    }
    notice(`$ ${command}`);
    let child: ChildProcess;
    try {
      child = spawn(command, {
        cwd: session.get().cwd,
        env,
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Its own process group, so /stop also ends what it starts (npm → node).
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      notice(`Could not run it: ${errorText(error)}`, 'error');
      return;
    }
    shells.add(child);
    groups.set(child, { stopping: false });
    watchShells(onEnd);
    publish();
    let output = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Output in batches, so a chatty dev server adds a few notices, not hundreds.
    const flush = () => {
      timer = undefined;
      const lines = output.replace(ANSI, '').replace(/\s+$/, '').split('\n');
      output = '';
      if (lines.length === 1 && !lines[0]) return;
      const shown =
        lines.length > SHELL_LINES
          ? [`… ${lines.length - SHELL_LINES} more lines`, ...lines.slice(-SHELL_LINES)]
          : lines;
      notice(shown.join('\n'));
    };
    const onData = (chunk: string) => {
      output += chunk;
      timer ??= setTimeout(flush, 150);
    };
    // Decoded per stream, so a character split across chunks stays whole.
    child.stdout?.setEncoding('utf8').on('data', onData);
    child.stderr?.setEncoding('utf8').on('data', onData);
    child.on('error', (error) => notice(`Could not run it: ${errorText(error)}`, 'error'));
    child.on('close', (code, signal) => {
      shells.delete(child);
      if (!groups.get(child)?.stopping) {
        if (!groupAlive(child)) drop(child);
        else sweep ??= setInterval(prune, 1000).unref();
      }
      publish();
      if (timer) clearTimeout(timer);
      flush();
      if (signal) notice(`${command}: stopped.`);
      else notice(`${command}: exit code ${code}.`, code ? 'error' : 'info');
    });
    setTimeout(() => {
      if (shells.has(child)) notice(`${command} keeps running here; /stop ends it.`);
    }, 3000).unref?.();
  };

  const selectAgent = (name: string, selectOptions?: { fresh?: boolean }): boolean => {
    const agent = byName.get(name);
    if (!agent) {
      notice(`Unknown agent "${name}". Known agents: ${[...byName.keys()].join(', ')}.`, 'error');
      return false;
    }
    if (session.get().status === 'running') {
      notice('Stop the running turn before switching agents.', 'error');
      return false;
    }
    userSelectedAgent = true;
    if (agent.name === session.get().agent) {
      if (selectOptions?.fresh) {
        contextEpoch += 1;
        session.setAgent(agent, { handoff: false });
        notice(`Still ${name}. New agent session, no context.`);
      }
      return true;
    }
    if (selectOptions?.fresh) contextEpoch += 1;
    session.setAgent(agent, { handoff: !selectOptions?.fresh });
    const choice = agents.find((candidate) => candidate.name === name);
    const missing = choice?.installed ? '' : ` Its CLI (${agent.command}) is not on PATH.`;
    const context = selectOptions?.fresh
      ? ' New agent session, no context.'
      : session.get().turns.length
        ? ' It hears the conversation so far with your next prompt.'
        : '';
    notice(`Switched to ${name}.${missing}${context}`);
    return true;
  };

  const updateAgents = (inspections: readonly AgentInspection[]) => {
    if (closed) return;
    const byInspection = new Map(inspections.map((item) => [item.name, item]));
    agents = options.agents.map((agent) => {
      const info = byInspection.get(agent.name);
      const prev = agents.find((choice) => choice.name === agent.name);
      return {
        name: agent.name,
        command: agent.command,
        installed: info ? info.installed : (prev?.installed ?? false),
        resume: !!agent.capabilities.resume,
        steer: !!agent.capabilities.steer,
        ...(agent.sessions?.name ? { store: agent.sessions.name } : {}),
        canAsk: canAgentAsk(agent),
        ...(agent.capabilities.effort?.length ? { effort: agent.capabilities.effort } : {}),
        ...(agent.capabilities.models?.length ? { models: agent.capabilities.models } : {}),
        ...(agent.capabilities.plan ? { canPlan: true } : {}),
        ...(info ? { auth: info.auth } : prev?.auth ? { auth: prev.auth } : {}),
        ...(info?.broken ? { broken: true } : {}),
        ...(info?.path ? { path: info.path } : {}),
        ...(info?.version ? { version: info.version } : {}),
        ...(info?.plan ? { plan: info.plan } : {}),
        ...(info?.hint ? { hint: info.hint } : {}),
      };
    });
    const usable = inspections.filter(isAgentUsable);
    const wasSetup = setup;
    const nextSetup = !explicitAgent && options.allowNoAgent === true && usable.length === 0;
    const state = session.get();
    const currentInfo = byInspection.get(state.agent);
    const currentUsable = currentInfo ? isAgentUsable(currentInfo) : false;
    // Pick the first Ready agent (or installed unknown agent) when leaving setup, or before any turn starts if current is unusable.
    const preferred = usable.find((item) => item.auth === 'ready') ?? usable[0];
    setup = nextSetup;
    const shouldSwitch = wasSetup
      ? !userSelectedAgent || !currentUsable
      : state.turns.length === 0 && !explicitAgent && !userSelectedAgent && !currentUsable;
    if (preferred && state.status === 'idle' && shouldSwitch) {
      const target = byName.get(preferred.name);
      if (target && target.name !== state.agent) {
        session.setAgent(target, { handoff: state.turns.length > 0 });
        return;
      }
    }
    publish();
  };

  /**
   * Counts the requests to open another conversation. One that waited (for the stores, a saved
   * team) acts only while it is still the last asked for: a slow "new chat here" must not take the
   * window back from the chat that was opened after it.
   */
  let switchSeq = 0;

  /** `/auto`: for the conversation shown now. */
  const applyAutoApprove = (on: boolean) => {
    autoApprove = on;
    // What is waiting now gets the same answer as what comes next.
    if (autoApprove)
      for (const approval of session.get().approvals)
        if (approval.kind !== 'question') session.approve(approval.id, 'approve');
    notice(
      autoApprove
        ? 'Auto-approve on: every permission request is approved without asking. /auto off asks again.'
        : 'Auto-approve off: the agent asks again.',
    );
  };

  const openHome = (window?: string): SwitchResult => {
    switchSeq += 1;
    batching++;
    let ok = false;
    try {
      ok = session.clear(homeMode ? { cwd: homeDir } : undefined);
      if (ok) {
        advanceConversation(window);
        autoApprove = options.approveAll === true;
        contextEpoch += 1;
        relayNotices.clear();
        notices = [];
        if (conversation) {
          recoveredDraft = undefined;
          const fresh = randomUUID();
          conversation = {
            id: options.chatId ?? fresh,
            ...(options.chatId ? { recordId: fresh } : {}),
            cwd: session.get().cwd,
            origin: homeMode ? 'home' : 'project',
          };
          lastSavedKey = '';
        }
      }
    } finally {
      batching--;
    }
    if (!ok) {
      notice('A turn is running. /stop it first, then /clear.', 'error');
      return 'refused';
    }
    publish();
    return 'done';
  };

  const moveProject = (target: { cwd: string; topic?: { id: string; name: string } }): boolean => {
    batching++;
    let ok = false;
    try {
      ok = session.setCwd(target.cwd, { handoff: true });
      if (ok && homeMode) {
        conversation = {
          ...(conversation ?? { id: options.chatId ?? randomUUID(), cwd: target.cwd, origin: 'project' }),
          cwd: target.cwd,
          origin: 'project',
          ...(target.topic ? { topic: target.topic } : {}),
        };
      }
    } finally {
      batching--;
    }
    if (!ok) return false;
    publish();
    return true;
  };

  const openTopic = async (topicId: string, window?: string): Promise<SwitchResult> => {
    if (!homeMode) return 'refused';
    if (session.get().status === 'running') {
      notice('Stop the running turn before starting another chat.', 'error');
      return 'refused';
    }
    const sources = options.sessionSources ?? agentSessionSources(options.agents);
    const mine = ++switchSeq;
    try {
      const [store, listing, codex] = await Promise.all([
        readTopics(env).catch((): TopicStore => ({ topics: [], sessions: {} })),
        listSessions(sources, { env, readOnly: true, live: false }).catch(() => ({ sessions: [], errors: [] })),
        codexProjects({ env }).catch(() => []),
      ]);
      if (mine !== switchSeq) return 'superseded';
      const topic = store.topics.find((candidate) => candidate.id === topicId);
      if (!topic) {
        notice(`No topic "${topicId}" found.`, 'error');
        return 'refused';
      }
      const resolved = resolveTopicWorkspace(topic.id, listing.sessions, store, { env, codexProjects: codex });
      const savedLead = resolved.status === 'resolved' ? await options.projectLead?.(resolved.cwd) : undefined;
      const lead = savedLead ? byName.get(savedLead) : undefined;
      if (mine !== switchSeq) return 'superseded';
      batching++;
      let ok = false;
      try {
        ok = session.clear({ cwd: resolved.cwd });
        if (ok) {
          advanceConversation(window);
          autoApprove = options.approveAll === true;
          contextEpoch += 1;
          relayNotices.clear();
          if (lead) session.setAgent(lead, { handoff: false });
          notices = [];
          conversation = {
            id: options.chatId ?? randomUUID(),
            cwd: resolved.cwd,
            origin: resolved.origin,
            topic: { id: topic.id, name: topic.name },
          };
          lastSavedKey = '';
        }
      } finally {
        batching--;
      }
      if (!ok) {
        notice('Stop the running turn before starting another chat.', 'error');
        return 'refused';
      }
      publish();
      if (resolved.status === 'unresolved') {
        notice(
          `No local folder found for "${topic.name}". Mention a directory (e.g. ~/src/…) to move this conversation there.`,
        );
      }
      return 'done';
    } catch (error) {
      notice(`Could not start a chat for that topic: ${errorText(error)}`, 'error');
      return 'refused';
    }
  };

  /**
   * Whether `dir` (a real path) is a folder a chat may be started in by naming it: one a session of
   * any agent, a saved conversation or a Codex project already works in, under the rules that pick a
   * folder when a session is continued (never the filesystem root, the person's home directory or a
   * temporary one). The chat's folder is a root of the file viewer and of the artifacts, so a
   * request must not be able to make any directory of the machine one.
   */
  const isProjectDir = async (dir: string): Promise<boolean> => {
    if (isDisallowedWorkspace(dir, { env })) return false;
    const matches = (candidates: Iterable<string | undefined>): boolean => {
      for (const one of candidates) {
        if (one && !isNeutralHome(one, { env }) && !isDisallowedWorkspace(one, { env }) && isSameDir(one, dir)) {
          return true;
        }
      }
      return false;
    };
    if (matches([session.get().cwd, conversation?.cwd])) return true;
    if (options.knownProjectDirs && matches(options.knownProjectDirs())) return true;
    const [saved, codex] = await Promise.all([
      readConversations(env).catch(() => []),
      codexProjects({ env }).catch(() => []),
    ]);
    if (matches(saved.map((one) => one.cwd)) || matches(codex.flatMap((project) => project.roots))) return true;
    const sources = options.sessionSources ?? agentSessionSources(options.agents);
    // Also the chats nobody typed much into: the sidebar lists their folders too.
    const listing = await listSessions(sources, { env, readOnly: true, live: false, automated: true }).catch(() => ({
      sessions: [],
    }));
    return matches(listing.sessions.map((one) => one.cwd));
  };

  const openProject = async (
    requested: string,
    start: { chosen?: boolean } = {},
    window?: string,
  ): Promise<SwitchResult> => {
    if (!homeMode) return 'refused';
    if (isSameDir(requested, homeDir)) return openHome(window);
    const mine = ++switchSeq;
    // The real path: what a symlink names is checked, and is where the chat then runs.
    let cwd: string | undefined;
    try {
      const real = isAbsolute(requested) ? realpathSync(requested) : undefined;
      if (real && statSync(real).isDirectory()) cwd = real;
    } catch {
      cwd = undefined;
    }
    if (!cwd) {
      notice(`No folder ${requested} to start a chat in.`, 'error');
      return 'refused';
    }
    // A chosen folder comes as the real path that was checked: one that resolves elsewhere now was
    // moved under a link since, and is not what the person picked.
    if (start.chosen && cwd !== requested) {
      notice(`${requested} changed since it was chosen: choose it again.`, 'error');
      return 'refused';
    }
    // A folder the person picked in the host's own dialog is theirs to open; the unsafe ones stay closed.
    const known = start.chosen ? !isDisallowedWorkspace(cwd, { env }) : await isProjectDir(cwd);
    // Another chat was opened meanwhile: this request is dropped, and says nothing in that chat.
    if (mine !== switchSeq) return 'superseded';
    if (!known) {
      notice(
        `${requested} is not a project folder: a chat starts in a folder one of your sessions worked in. Mention another directory in a chat to move there.`,
        'error',
      );
      return 'refused';
    }
    const savedLead = await options.projectLead?.(cwd)?.catch(() => undefined);
    const lead = savedLead ? byName.get(savedLead) : undefined;
    if (mine !== switchSeq) return 'superseded';
    batching++;
    let ok = false;
    try {
      ok = session.clear({ cwd });
      if (ok) {
        advanceConversation(window);
        autoApprove = options.approveAll === true;
        contextEpoch += 1;
        relayNotices.clear();
        if (lead) session.setAgent(lead, { handoff: false });
        notices = [];
        conversation = { id: options.chatId ?? randomUUID(), cwd, origin: 'project' };
        lastSavedKey = '';
      }
    } finally {
      batching--;
    }
    if (!ok) {
      notice('Stop the running turn before starting another chat.', 'error');
      return 'refused';
    }
    publish();
    return 'done';
  };

  /**
   * `from.source`: the store the session is in, so an id two stores hold names one session.
   * `from.keepOpen`: asked for the session that is open here already, nothing changes.
   * `from.replace`: the session replaces the conversation shown, also in `--cwd` mode, where a
   * takeover adds its turns to it (`--home` mode always replaces).
   */
  const openSession = async (
    id: string,
    from: { source?: string; keepOpen?: boolean; replace?: boolean } = {},
    window?: string,
  ): Promise<SwitchResult> => {
    const sources = options.sessionSources ?? agentSessionSources(options.agents);
    const stores = from.source ? sources.filter((source) => source.name === from.source) : sources;
    const mine = ++switchSeq;
    try {
      const found = await findSession(stores, id, { env });
      if (mine !== switchSeq) return 'superseded';
      if (!found) {
        notice(`No session "${id}" found. \`genaicode sessions\` lists them.`, 'error');
        return 'refused';
      }
      const { session: theirs } = found;
      if (
        from.keepOpen &&
        session.get().sessionId === theirs.id &&
        byName.get(session.get().agent)?.sessions?.name === theirs.source
      ) {
        return 'done';
      }
      const readForAdopt = async () => {
        const maxTurns = 100;
        const reasons = new Set<'max-turns' | 'tail-bytes'>();
        let turns = await readSession(sources, theirs, {
          maxTurns: maxTurns + 1,
          onTruncated: (reason) => reasons.add(reason),
        });
        if (turns.length > maxTurns) {
          reasons.add('max-turns');
          turns = turns.slice(-maxTurns);
        }
        return { turns, truncatedReason: formatTruncationReason(reasons, maxTurns, 'loaded') };
      };
      if (!homeMode) {
        if (!theirs.cwd || !isWithin(theirs.cwd, options.cwd)) {
          const where = theirs.cwd
            ? ` It belongs to ${theirs.cwd}: start genaicode there with --from ${theirs.id}.`
            : '';
          notice(`That ${theirs.agent} session is not from this directory.${where}`, 'error');
          return 'refused';
        }
        const { turns, truncatedReason } = await readForAdopt();
        if (mine !== switchSeq) return 'superseded';
        const agent = byName.get(session.get().agent);
        // Its own store and it can resume: no handoff needed (never treat an uninstalled setup placeholder as own).
        const own = !setup && !!agent?.capabilities.resume && agent.sessions?.name === theirs.source;
        if (!turns.length && !own) {
          notice(`Nothing to read in that ${theirs.agent} session.`, 'error');
          return 'refused';
        }
        batching++;
        let ok = false;
        try {
          ok = session.adopt(turns, {
            ...(own ? { sessionId: theirs.id, mode: theirs.mode } : {}),
            ...(truncatedReason ? { truncatedReason } : {}),
            ...(from.replace ? { replace: true } : {}),
          });
          if (ok) {
            // Keep visible live relay cards updating in a retained transcript, but suppress context delivery.
            contextEpoch += 1;
            advanceConversation(window, !from.replace);
            if (from.replace) {
              // Another chat, not more of this one: nothing of the chat that is left stays on screen.
              autoApprove = options.approveAll === true;
              relayNotices.clear();
              notices = [];
            }
          }
        } finally {
          batching--;
        }
        if (!ok) {
          notice('Stop the running turn before taking over another session.', 'error');
          return 'refused';
        }
        publish();
        const name = theirs.title ?? theirs.firstPrompt ?? theirs.id;
        const count = turns.length ? ` (${turns.length} turns)` : '';
        notice(
          setup
            ? `Loaded "${name}" from ${theirs.agent}${count}. Connect an agent to continue it.`
            : own
              ? `Continuing "${name}". Your next prompt resumes that ${theirs.agent} session.`
              : `Took over "${name}" from ${theirs.agent} (${turns.length} turns). ${session.get().agent} hears it with your next prompt.`,
        );
        return 'done';
      }

      // `--home` mode: resolve working directory per conversation (A.1) across any project.
      let resolved = resolveSessionWorkspace(theirs, { env });
      if (resolved.status === 'unresolved') {
        const [listing, codex] = await Promise.all([
          listSessions(sources, { env, readOnly: true, live: false }).catch(() => ({ sessions: [], errors: [] })),
          codexProjects({ env }).catch(() => []),
        ]);
        resolved = resolveSessionWorkspace(theirs, { env, sessions: listing.sessions, codexProjects: codex });
      }
      const [{ turns, truncatedReason }, store, savedList] = await Promise.all([
        readForAdopt(),
        readTopics(env).catch((): TopicStore => ({ topics: [], sessions: {} })),
        readConversations(env).catch(() => []),
      ]);
      if (mine !== switchSeq) return 'superseded';
      const agent = byName.get(session.get().agent);
      const sameDir = resolved.status === 'resolved' && !!theirs.cwd && isSameDir(resolved.cwd, theirs.cwd);
      // Never treat an uninstalled setup placeholder as own.
      const own = !setup && sameDir && !!agent?.capabilities.resume && agent.sessions?.name === theirs.source;
      if (!turns.length && !own) {
        notice(`Nothing to read in that ${theirs.agent} session.`, 'error');
        return 'refused';
      }
      const saved = savedList.find(
        (candidate) => candidate.sessionId === theirs.id && (!candidate.source || candidate.source === theirs.source),
      );
      const topicId = store.sessions[archiveKey(theirs)] ?? saved?.topicId;
      const topicObj =
        (topicId ? store.topics.find((candidate) => candidate.id === topicId) : undefined) ??
        (saved?.topicId && saved?.topicName ? { id: saved.topicId, name: saved.topicName } : undefined);
      const name = theirs.title ?? theirs.firstPrompt ?? saved?.title ?? theirs.id;
      batching++;
      let ok = false;
      try {
        ok = session.adopt(turns, {
          ...(own ? { sessionId: theirs.id, mode: theirs.mode } : {}),
          ...(truncatedReason ? { truncatedReason } : {}),
          cwd: resolved.cwd,
          replace: true,
        });
        if (ok) {
          advanceConversation(window);
          autoApprove = options.approveAll === true;
          contextEpoch += 1;
          relayNotices.clear();
          notices = [];
          conversation = {
            id: options.chatId ?? saved?.id ?? randomUUID(),
            cwd: resolved.cwd,
            origin: resolved.origin,
            title: promptLine(name, 120),
            ...(topicObj ? { topic: { id: topicObj.id, name: topicObj.name } } : {}),
          };
          lastSavedKey = '';
        }
      } finally {
        batching--;
      }
      if (!ok) {
        notice('Stop the running turn before taking over another session.', 'error');
        return 'refused';
      }
      if (resolved.cwd) options.onRoot?.(resolved.cwd);
      if (theirs.cwd) options.onRoot?.(theirs.cwd);
      publish();
      const count = turns.length ? ` (${turns.length} turns)` : '';
      if (setup) {
        notice(`Loaded "${name}" from ${theirs.agent}${count}. Connect an agent to continue it.`);
      } else if (resolved.status === 'unresolved') {
        notice(
          `Took over "${name}" from ${theirs.agent}. ${resolved.reason ?? 'Original directory is no longer available.'} Mention a directory (e.g. ~/src/…) to move this conversation there.`,
        );
      } else {
        notice(
          own
            ? `Continuing "${name}". Your next prompt resumes that ${theirs.agent} session.`
            : `Took over "${name}" from ${theirs.agent} (${turns.length} turns). ${session.get().agent} hears it with your next prompt.`,
        );
      }
      return 'done';
    } catch (error) {
      notice(`Could not take over the session: ${errorText(error)}`, 'error');
      return 'refused';
    }
  };

  /** The highest `SwitchOrder.seq` each window sent, the window heard from last at the end. */
  const lastOrder = new Map<string, number>();
  const MAX_WINDOWS = 256;

  // Rapid choices in one window may all have been made from the same view. Let the latest
  // supersede its own earlier switches, but never a switch committed by another window.
  const switchChat = async (target: ChatSwitch, order?: SwitchOrder, generation?: number): Promise<SwitchResult> => {
    const before = conversationEpoch;
    const chain = order && switchChain?.window === order.window ? switchChain : undefined;
    if (
      generation !== undefined &&
      generation !== before &&
      !(chain && generation >= chain.first && generation < before)
    )
      return 'superseded';
    // Decided on arrival, before anything waits or changes: a request the window made before one
    // that is already here must neither open its chat nor take the window from the later one.
    if (order) {
      if (order.seq <= (lastOrder.get(order.window) ?? 0)) return 'superseded';
      lastOrder.delete(order.window);
      lastOrder.set(order.window, order.seq);
      if (lastOrder.size > MAX_WINDOWS) lastOrder.delete(lastOrder.keys().next().value!);
    }
    switch (target.type) {
      case 'home':
        return openHome(order?.window);
      case 'project':
        return openProject(target.cwd, target.chosen ? { chosen: true } : {}, order?.window);
      case 'topic':
        return openTopic(target.topic, order?.window);
      case 'continue':
        return openSession(
          target.id,
          {
            ...(target.source ? { source: target.source } : {}),
            // A takeover of the open session reads it again, as `/continue` always did.
            keepOpen: !!order && !target.takeover,
            replace: !target.takeover,
          },
          order?.window,
        );
      case 'stay':
        // Whatever still waits to open a chat is dropped; the chat that is open stays.
        switchSeq += 1;
        return 'done';
    }
  };

  const showIndex = async (
    name: 'sessions_waiting' | 'sessions_read',
    args: Record<string, unknown>,
    heading: string,
  ) => {
    const tool = options.sessionTools?.find((candidate) => candidate.name === name);
    if (!tool) {
      notice('Open genaicode tower or start the chat with --sessions to inspect other sessions.', 'error');
      return;
    }
    try {
      const result = await tool.call(args);
      notice(plainSessionText(`${heading}\n${outputText(result)}`));
    } catch (error) {
      notice(plainSessionText(`${heading}\n${errorText(error)}`), 'error');
    }
  };
  let sends = 0;
  const isLiveRelay = (item: Notice) => item.relay?.status === 'queued' || item.relay?.status === 'working';
  const upsertRelay = (update: SessionSendUpdate) => {
    if (closed) return;
    let epochs = relayEpochs.get(update.id);
    if (!epochs) {
      epochs = { conversation: transcriptEpoch, context: contextEpoch };
      relayEpochs.set(update.id, epochs);
    } else if (epochs.conversation !== transcriptEpoch) {
      return;
    }
    const reply =
      update.reply !== undefined
        ? plainSessionText(
            update.reply.length > MAX_RELAY_REPLY
              ? `${update.reply.slice(0, MAX_RELAY_REPLY).trimEnd()}\n\n… (reply truncated)`
              : update.reply,
          )
        : undefined;
    const error = update.error !== undefined ? plainSessionText(update.error) : undefined;
    const relay: ChatSessionRelay = {
      agent: plainSessionText(update.target.agent),
      sessionId: update.target.id,
      ...(update.target.title ? { title: plainSessionText(update.target.title) } : {}),
      cwd: plainSessionText(update.target.cwd),
      prompt: plainSessionText(update.text),
      status: update.status,
      startedAt: update.startedAt,
      ...(update.endedAt !== undefined ? { endedAt: update.endedAt } : {}),
      ...(update.tool ? { tool: plainSessionText(update.tool) } : {}),
      ...(update.activity ? { activity: plainSessionText(update.activity) } : {}),
      ...(reply !== undefined ? { reply } : {}),
      ...(error !== undefined ? { error } : {}),
    };
    const tone: Notice['tone'] = update.status === 'failed' ? 'error' : 'info';
    const text = relayFallbackText(update.target, relay);
    const currentTurns = session.get().turns.length;
    const settled = update.status === 'answered' || update.status === 'failed';
    if (update.status === 'answered' || update.status === 'failed') {
      if (update.target.cwd) options.onRoot?.(update.target.cwd);
      relayEpochs.delete(update.id);
      if (epochs.context === contextEpoch) {
        session.addContext(
          formatSessionUpdate({
            target: update.target,
            status: update.status,
            ...(update.reply !== undefined ? { reply: update.reply } : {}),
            ...(update.error !== undefined ? { error: update.error } : {}),
          }),
        );
      }
    }
    const existingId = relayNotices.get(update.id);
    if (existingId !== undefined) {
      const index = notices.findIndex((item) => item.id === existingId);
      if (index >= 0) {
        const prior = notices[index]!;
        // Keep settled notices append-only (Ink <Static> prints newly appended items by index)
        // and land chronologically at the bottom if turns or other settled notices came after.
        const hasSettledAfter = notices.slice(index + 1).some((item) => !isLiveRelay(item));
        const moved = settled && (currentTurns > prior.afterTurn || hasSettledAfter);
        const nextItem: Notice = {
          id: prior.id,
          afterTurn: moved ? Math.max(prior.afterTurn, currentTurns) : prior.afterTurn,
          text,
          tone,
          relay,
        };
        notices = moved
          ? [...notices.slice(0, index), ...notices.slice(index + 1), nextItem]
          : notices.map((item, i) => (i === index ? nextItem : item));
        if (settled) relayNotices.delete(update.id);
        publish();
        return;
      }
    }
    const id = nextNotice++;
    if (!settled) relayNotices.set(update.id, id);
    notices = [...notices, { id, afterTurn: currentTurns, text, tone, relay }].slice(-200);
    publish();
  };
  const offSend = options.sessionSend?.attach({
    confirm: async (target, text, { queued } = {}) => {
      const ok =
        (await session.ask({
          id: `sessions-send-${++sends}`,
          kind: 'other',
          summary: plainSessionText(
            `${queued ? 'Queue for' : 'Send to'} ${label(target)} (${target.cwd})${queued ? ', after its current turn' : ''}:\n${text}`,
          ),
          detail: { tool: 'sessions_send', target, text, ...(queued ? { queued } : {}) },
        })) === 'approve';
      if (ok && target.cwd) options.onRoot?.(target.cwd);
      return ok;
    },
    update: upsertRelay,
  });
  if (options.startupNotice) notice(options.startupNotice);
  if (options.waitingOnStart) {
    void showIndex('sessions_waiting', { limit: 5 }, 'Use /waiting [project] to refresh or /read <id> to preview.');
  }

  const web = (command: { off: boolean; invalid?: string }, source: ChatSource) => {
    if (command.invalid !== undefined) {
      notice(`Use /web or /web off (not "${command.invalid}").`, 'error');
    } else if (!options.web) {
      notice(source === 'web' ? 'This is the browser UI already.' : 'The browser UI is not available here.');
    } else if (source === 'web') {
      notice(
        command.off
          ? 'Stop the browser UI from the terminal (/web off there, or Ctrl-C).'
          : 'This is the browser UI already. The terminal shows the same session.',
      );
    } else if (command.off) {
      options.web.close().then(
        (stopped) => notice(stopped ? 'Stopped the browser UI.' : 'The browser UI is not running.'),
        (error: unknown) => notice(`Could not stop the browser UI: ${errorText(error)}`, 'error'),
      );
    } else {
      options.web.open().then(
        (url) =>
          notice(
            `Open in the browser: ${url}\nThe browser and this terminal share the session; /web off stops the server.`,
          ),
        (error: unknown) => notice(`Could not start the browser UI: ${errorText(error)}`, 'error'),
      );
    }
  };

  const sendPrompt = (text: string) => {
    if (recoveredDraft) {
      recoveredDraft = undefined;
      publish();
    }
    if (options.schedule) options.schedule(text, () => session.send(text));
    else session.send(text);
  };

  return {
    session,
    recoverPrompts(prompts) {
      if (!prompts.length) return;
      recoveredDraft = { id: randomUUID(), prompts: [...(recoveredDraft?.prompts ?? []), ...prompts] };
      publish();
    },
    get: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    submit(text, source = 'terminal') {
      const shell = parseShell(text);
      if (shell !== undefined) {
        runShell(shell);
        return 'ok';
      }
      if (text.trimStart().startsWith('!!')) {
        if (setup) {
          notice('Connect an agent to start.', 'error');
          return 'ok';
        }
        sendPrompt(text.trimStart().slice(1));
        return 'ok';
      }
      const command = parseSlash(text);
      if (!command) {
        if (setup) {
          notice('Connect an agent to start.', 'error');
          return 'ok';
        }
        sendPrompt(text.startsWith('//') ? text.slice(1) : text);
        return 'ok';
      }
      switch (command.kind) {
        case 'quit':
          return 'quit';
        case 'help':
          notice(
            [
              ...SLASH_COMMANDS.map((c) => `${c.name}${c.args ? ` ${c.args}` : ''}  ${c.help}`),
              '!command  run a shell command in the project (e.g. !npm run dev); /stop ends it, !! sends a leading !',
              'While the agent works, new prompts steer it (live agents) or wait in a queue.',
              supportHelp,
            ].join('\n'),
          );
          return 'ok';
        case 'agent':
          if (command.name) selectAgent(command.name, { fresh: command.fresh });
          else {
            notice(
              agents
                .map((a) => {
                  const status = !a.installed
                    ? ' (not installed)'
                    : a.broken
                      ? ' (broken)'
                      : a.auth === 'signed-out'
                        ? ' (not signed in)'
                        : a.canAsk === false
                          ? ' (no questions)'
                          : '';
                  return `${a.name === session.get().agent && !setup ? '●' : '○'} ${a.name}${status}`;
                })
                .join('\n'),
            );
          }
          return 'ok';
        case 'fallback':
          if (command.off) {
            session.setFallback(undefined);
            notice('Failover off.');
          } else if (command.names) {
            try {
              session.setFallback(fallbackAgents(command.names));
              notice(
                `Failover: when ${session.get().agent} runs out (quota, sign-in, missing CLI, crash), switch to ${command.names.join(', ')}.`,
              );
            } catch (error) {
              notice(errorText(error), 'error');
            }
          } else {
            const list = session.get().fallback;
            notice(
              list?.length
                ? `Failover: ${list.join(' → ')}. /fallback off turns it off.`
                : 'Failover is off. /fallback codex,gemini turns it on.',
            );
          }
          return 'ok';
        case 'model':
          session.setModel(command.model);
          notice(command.model ? `Model set to ${command.model}.` : "Model cleared; using the agent's default.");
          return 'ok';
        case 'effort': {
          const levels = byName.get(session.get().agent)?.capabilities.effort ?? [];
          if (command.effort === undefined) {
            notice(
              levels.length
                ? `Effort: ${session.get().effort ?? 'default'}. ${session.get().agent} takes ${levels.join(', ')}; /effort default clears it.`
                : `${session.get().agent} takes no effort setting.`,
            );
            return 'ok';
          }
          try {
            const effort = command.effort === 'default' ? undefined : command.effort;
            session.setEffort(effort);
            notice(
              effort ? `Effort set to ${effort}, from the next prompt.` : "Effort cleared; using the agent's default.",
            );
          } catch (error) {
            notice(errorText(error), 'error');
          }
          return 'ok';
        }
        case 'continue':
          if (command.id) void openSession(command.id);
          else notice('Use /continue <session id>. `genaicode sessions` lists them.', 'error');
          return 'ok';
        case 'waiting':
          void showIndex(
            'sessions_waiting',
            { project: command.project },
            command.project ? `/waiting ${command.project}` : '/waiting',
          );
          return 'ok';
        case 'read':
          if (command.id) void showIndex('sessions_read', { id: command.id, turns: 3 }, `/read ${command.id}`);
          else notice('Use /read <session id>. /waiting shows the IDs.', 'error');
          return 'ok';
        case 'new':
          switchSeq += 1;
          advanceConversation(undefined, true);
          contextEpoch += 1;
          session.reset();
          notice('Next prompt starts a new agent session.');
          return 'ok';
        case 'clear':
          openHome();
          return 'ok';
        case 'where': {
          const dir = session.get().cwd;
          const neutral = homeMode && isNeutralHome(dir, { env }) ? ' (neutral home)' : '';
          const topic = conversation?.topic ? ` · topic: ${conversation.topic.name}` : '';
          notice(`Working directory: ${dir}${neutral}${topic}`);
          return 'ok';
        }
        case 'stop':
          stopAll();
          return 'ok';
        case 'bark':
          if (command.invalid !== undefined) {
            notice(`Use /bark, /bark on or /bark off (not "${command.invalid}").`, 'error');
            return 'ok';
          }
          bark = command.on ?? !bark;
          options.onBark?.(bark);
          notice(bark ? '🐺 Woof. The wolf barks when the agent needs you or finishes.' : '🐺 The wolf is quiet.');
          return 'ok';
        case 'auto':
          if (command.invalid !== undefined) {
            notice(`Use /auto, /auto on or /auto off (not "${command.invalid}").`, 'error');
            return 'ok';
          }
          applyAutoApprove(command.on ?? !autoApprove);
          return 'ok';
        case 'plan': {
          if (command.invalid !== undefined) {
            notice(`Use /plan, /plan on or /plan off (not "${command.invalid}").`, 'error');
            return 'ok';
          }
          const on = command.on ?? session.get().mode !== 'plan';
          try {
            session.setMode(on ? 'plan' : 'default');
            notice(
              on
                ? 'Plan mode on: from the next prompt, the agent plans and asks without editing. /plan off leaves it.'
                : 'Plan mode off: back to normal mode from the next prompt.',
            );
          } catch (error) {
            notice(errorText(error), 'error');
          }
          return 'ok';
        }
        case 'web':
          web(command, source);
          return 'ok';
        case 'unknown':
          notice(`Unknown command ${command.name}. Type /help for the list, or // to send a leading slash.`, 'error');
          return 'ok';
      }
    },
    // Esc and the Stop button too: the agent's turn and the !commands.
    stop: stopAll,
    note: (text, tone) => notice(text, tone),
    approve: (id, decision) => session.approve(id, decision),
    answer: (id, answers) => session.answer(id, answers),
    decideTower: (id, decision) => {
      if (!inbox) return Promise.resolve(false);
      if (decision === 'send' || decision === 'approve') {
        const cwd = inbox.view(session.get(), options.chatId).items.find((item) => item.id === id)?.cwd;
        if (cwd) options.onRoot?.(cwd);
      }
      return inbox.decide(session, id, decision, options.chatId);
    },
    selectAgent,
    updateAgents,
    continueSession: async (id, from) => (await openSession(id, from)) === 'done',
    startTopicChat: async (topicId) => (await openTopic(topicId)) === 'done',
    startProjectChat: async (cwd, start) => (await openProject(cwd, start)) === 'done',
    startHomeChat: () => openHome() === 'done',
    switchChat,
    moveProject,
    setModel(model) {
      session.setModel(model || undefined);
    },
    setBark(on) {
      if (bark === on) return;
      bark = on;
      publish();
    },
    hasShellProcesses: () => groups.size > 0,
    async resourcesIdle() {
      if (groups.size) await new Promise<void>((resolve) => onShellsStopped.add(resolve));
      await pendingSave;
    },
    setAutoApprove(on, generation) {
      if (generation !== conversationEpoch) return false;
      applyAutoApprove(on);
      return true;
    },
    artifacts: options.artifactChannel?.store,
    close() {
      closed = true;
      clearInterval(inboxTimer);
      offInbox?.();
      if (!options.sharedInbox) inbox?.close();
      relayNotices.clear();
      relayEpochs.clear();
      offSend?.();
      stopShells();
      unsubscribe();
      listeners.clear();
      session.close();
    },
  };
}

const MAX_RELAY_REPLY = 16_000;

function relayFallbackText(target: SessionSendTarget, relay: ChatSessionRelay): string {
  const who = plainSessionText(label(target));
  switch (relay.status) {
    case 'queued':
      return `${who} is working: the message goes when its current turn ends.`;
    case 'working':
      return `${who} is working on the message.`;
    case 'failed':
      return `${who} did not take the message: ${relay.error ?? 'failed'}`;
    case 'answered':
      return relay.reply ? `${who} answered:\n${relay.reply}` : `${who} took the message.`;
  }
}

/** Stored transcripts may contain terminal controls. Keep only display text, tabs and newlines. */
export function plainSessionText(text: string): string {
  // eslint-disable-next-line no-control-regex
  const controls = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
  return stripVTControlCharacters(text).replace(/\r\n/g, '\n').replace(controls, '');
}

const SHELL_LINES = 40;
const KILL_AFTER_MS = 3000;
const SIGNALS: NodeJS.Signals[] = process.platform === 'win32' ? [] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

// `!commands` run in their own process groups, out of reach of the terminal's Ctrl-C or
// hangup: each controller with some running registers here, and they end with this process,
// however it ends. One listener for all controllers, so a signal keeps its default (exit)
// unless the host handles it too.
const shellOwners = new Set<(signal?: NodeJS.Signals) => void>();
const endShells = () => {
  for (const end of [...shellOwners]) end();
};
// Prepended, so it runs before the host's own listeners, one-shot ones included, and sees them.
const onShellSignal = (signal: NodeJS.Signals) => {
  for (const end of [...shellOwners]) end(process.listenerCount(signal) === 1 ? undefined : signal);
  if (process.listenerCount(signal) === 1) {
    shellOwners.clear();
    unlistenShells();
    process.kill(process.pid, signal);
  }
};
function watchShells(end: () => void) {
  if (shellOwners.has(end)) return;
  shellOwners.add(end);
  if (shellOwners.size > 1) return;
  process.on('exit', endShells);
  for (const signal of SIGNALS) process.prependListener(signal, onShellSignal);
}
function unwatchShells(end: () => void) {
  if (shellOwners.delete(end) && !shellOwners.size) unlistenShells();
}
function unlistenShells() {
  process.removeListener('exit', endShells);
  for (const signal of SIGNALS) process.removeListener(signal, onShellSignal);
}

/** Whether anything started by a `!command` still runs in its process group. */
function groupAlive(child: ChildProcess): boolean {
  if (process.platform === 'win32' || !child.pid) return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Ends a `!command` and what it started: its process group, or the process on Windows. */
function killTree(child: ChildProcess, signal: NodeJS.Signals) {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    // Already gone.
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
