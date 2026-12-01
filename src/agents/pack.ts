import { createHash, randomUUID } from 'node:crypto';
import type { PackPool } from './pack-pool.js';
import { checkedForMerge, isPassingVerdict, replyVerdict } from './pack-verdict.js';
import { trackReply } from './reply.js';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { TokenUsage } from '../core/types.js';
import { findExecutable } from './discovery.js';
import { latestPackLimits, quotaHints, type QuotaHint, type RoutingNeeds } from './pack-routing.js';
import { limitsAgent, type KnownLimit } from './sessions/limits.js';
import { approximateSize, EventQueue } from './event-queue.js';
import { ownMcpServers } from './agent-mcp.js';
import { startLocalMcpServer } from './mcp-server.js';
import { isTurnProgressServer } from './progress.js';
import { unsupportedMode } from './prepare.js';
import { isReadOnlyApproval } from './read-only.js';
import type { McpCallContext, McpTool } from './mcp-tools.js';
import {
  addWorktree,
  applyPatch,
  patchCoversWorktree,
  removeWorktree,
  repoRoot,
  snapshotTree,
  stagedChanges,
  withSnapshot,
  worktreeChanges,
  worktreeDiff,
  worktreeStats,
} from './pack-git.js';
import {
  reviewPatch,
  watchCheckedTree,
  type PackCheckContext,
  type PackTaskChecks,
  type PackVerification,
} from './pack-checks.js';
import { addUsage, remainingBudget, tokenCount } from './usage.js';
import { decideApproval, reportReply } from './live-agent.js';
import { personText, withBriefing } from './host-text.js';
import { redactSecrets } from './redact.js';
import type {
  AgentBudget,
  AgentEvent,
  AgentFailure,
  AgentMode,
  AgentResult,
  AgentRun,
  AgentTask,
  ApprovalRequest,
  BudgetWarning,
  CodingAgent,
  InputDelivery,
  McpServer,
  RateLimit,
} from './types.js';

export interface PackOptions {
  pool?: PackPool;
  poolChat?: string;
  /** The agent that takes the prompt and hands work out. Needs `capabilities.mcp`. */
  lead: CodingAgent;
  /** Agents the lead may delegate to. The lead may be one of them. */
  members: readonly CodingAgent[];
  /** Narrow delegation to the saved team of the task's directory. No profile uses all members. */
  projectMembers?(cwd: string): Promise<readonly string[] | undefined>;
  /** Optional cross-session readings, in addition to the pack's live events. */
  readLimits?(env?: NodeJS.ProcessEnv): Promise<readonly KnownLimit[]>;
  /** Name of the combined agent. Default `pack`. */
  name?: string;
  /** Most delegated tasks running at once. Default 4. */
  maxParallel?: number;
  /** Most delegated tasks started in one lead turn. Default 25. */
  maxTasksPerTurn?: number;
  /** Let the lead draft a message for the tower operator to review. */
  sessionProposalTool?: McpTool;
  /**
   * Replaces the briefing the lead gets after the person's words on its first run, in a tagged block
   * (`<genaicode-briefing>`) that titles and previews leave out. `mcpServers` names the
   * servers the lead can pass on to a task (`delegate`'s `mcpServers`).
   */
  brief?(members: readonly PackMember[], mcpServers?: readonly string[]): string;
  /**
   * MCP servers the lead may pass on to a delegated task by name, besides the task's own
   * `mcpServers`. Default: the servers in the lead CLI's own config (`ownMcpServers`), so a
   * worker can reach what the lead reaches (Claude Code only for now).
   */
  shareableMcpServers?(cwd: string, env: NodeJS.ProcessEnv | undefined): Promise<readonly McpServer[]>;
  /** Where worktrees go, relative to the repository root. Default `.genaicode/worktrees`. */
  worktreeDir?: string;
  /**
   * Called with a new worktree before its agent starts, e.g. to link `node_modules`: a worktree
   * holds the repository's files without anything git ignores.
   */
  prepareWorktree?(dir: string, repo: string): void | Promise<void>;
  /** A fixed check the operator can run on the finished task's recorded Git tree. */
  verification?: PackVerification;
  /** Leave worktrees on the chat's task cards unless the operator asks the lead to merge. */
  operatorMerge?: boolean;
  /**
   * A delegated agent's request to run a command that only reads inside its directory
   * (`isReadOnlyCommand`): `approve` (default) without asking, or `ask` like any other.
   */
  readOnlyCommands?: 'approve' | 'ask';
}

/** What the lead learns about a member from the `agents` tool. */
export interface PackMember {
  name: string;
  installed: boolean;
  /** Delegated tasks it is running now. */
  running: number;
  steer: boolean;
  /** Can continue a finished task in its existing session (`steer` on a finished task). */
  resume?: boolean;
  /** Supports Plan mode (`AgentTask.mode: 'plan'`). */
  plan?: boolean;
  /** `effort` values `delegate` accepts for it. Absent: effort is not configurable. */
  effort?: readonly string[];
  /** The latest plan limits it reported, by window. */
  limits?: (RateLimit & { at?: number })[];
  /** Fresh exhaustion and a compatible alternative, when one is known. */
  quotaHint?: QuotaHint;
  /** How its last delegated task failed, when the agent itself was at fault. */
  lastFailure?: AgentFailure;
}

export type PackTaskStatus = 'running' | AgentResult['status'];

/** A delegated task, as the `wait` tool and `tasks()` report it. */
export interface PackTask {
  id: string;
  agent: string;
  /** A short name the lead gave the task. */
  title?: string;
  prompt: string;
  /** The model and effort the lead asked for, when it chose one. */
  model?: string;
  effort?: string;
  /** Names of the MCP servers the task got from the lead. */
  mcpServers?: string[];
  quotaHint?: QuotaHint;
  mode: 'worktree' | 'shared';
  status: PackTaskStatus;
  /** This running task accepts steering input. */
  canSteer?: boolean;
  /** Input sent to the task while it ran, oldest first. */
  steers?: PackSteer[];
  /**
   * What the task did, oldest first: its latest tool calls with the argument that names what each
   * works on and when it started and ended, its messages, edits, approval requests and errors. Only
   * the latest `PACK_STEPS_KEPT` are kept. A tool call without `endedAt` is the one running now.
   */
  steps?: PackStep[];
  /** Where the agent works: its worktree, or the lead's directory. */
  cwd: string;
  /** Root of an active worktree task (`cwd` may be a folder inside it). */
  worktree?: string;
  /** Retained working directory, including the original Git index, after merge or discard. */
  recoveryDir?: string;
  stagedOnly?: string[];
  fileStats?: Record<string, { added: number; removed: number }>;
  /** The agent's final message, or the last thing it did while running. */
  text?: string;
  error?: string;
  failure?: AgentFailure;
  /** `git diff --name-status` lines of a worktree task, once it ended. */
  changes?: string[];
  /** What became of a worktree task's changes. */
  state?: 'unmerged' | 'merged' | 'discarded';
  /** A finished shared task dismissed from the task list with `discard`. */
  dismissed?: boolean;
  checks?: PackTaskChecks;
  /** When the task started and, once it ended, when it ended (epoch milliseconds). */
  startedAt?: number;
  endedAt?: number;
  /**
   * Who stopped a stopped task: a person through `act` (`user`), the lead with its `stop` tool,
   * the lead finishing its turn while the task ran (`lead-finished`), the pack's turn being stopped
   * (`turn`), or the pack going over its budget.
   */
  stoppedBy?: PackStopCause;
  /**
   * The verdict line of the final reply ("VERDICT: LGTM"), read from the whole reply (`text` may be
   * clipped) and outside quotations and code.
   */
  verdict?: string;
  /**
   * The last GitHub pull request link of its final reply, read from the whole reply. The reply may
   * only refer to it: whether the task opened it (its worktree is on the pull request's head branch),
   * and whether it is open or merged, is the host's to look up.
   */
  pullRequest?: PackPullRequest;
}

/** A pull request a delegated task's reply links to: its address and number. */
export interface PackPullRequest {
  url: string;
  number: number;
}

export type PackStopCause = 'user' | 'lead' | 'lead-finished' | 'turn' | 'budget';

/**
 * Input sent to a running delegated task: by the lead's `steer` tool or a person through `act`.
 * `delivery` is `sending`, then `delivered` (the agent confirmed it took it), `sent` (handed over
 * without confirmation) or `dropped` (the task ended first).
 */
export interface PackSteer {
  text: string;
  from: 'lead' | 'user';
  /** When it was sent (epoch milliseconds). */
  at: number;
  delivery: Exclude<InputDelivery, 'queued'>;
  /** When `delivery` left `sending`: the agent took it, it was handed over, or it was dropped. */
  settledAt?: number;
  /** When the task's first message after a delivered one came: it answered. */
  answeredAt?: number;
}

/** How many of a task's latest steps `PackTask.steps` keeps. */
export const PACK_STEPS_KEPT = 30;

/**
 * One thing a delegated task did. `tool`: a tool call, `name` the tool and `text` the argument that
 * names what it works on (the command, path, pattern...), `endedAt` once it returned and `failed`
 * when it reported an error. `message`: what the agent said. `edit`: the files it changed.
 * `approval`: what it asked permission for. `error`: an error it reported. `text` is one line.
 */
export interface PackStep {
  kind: 'tool' | 'message' | 'edit' | 'approval' | 'error';
  name?: string;
  text?: string;
  /** When it happened, or a tool call started (epoch milliseconds). */
  at: number;
  endedAt?: number;
  failed?: boolean;
  /** A tool call that never returned: the task ended (was stopped, or crashed) while it ran. */
  interrupted?: boolean;
}

export interface SavedPackTask {
  task: PackTask;
  base: string;
  repo: string;
  start: string;
  sessionId?: string;
  reviewer?: string;
  agentMode?: AgentMode;
}

export interface Pack extends CodingAgent {
  records(): SavedPackTask[];
  recover(task: AgentTask, records: readonly SavedPackTask[]): PackControls;
  forChat(id: string, pool: PackPool): Pack;
  shutdown(): Promise<void>;
  /** Every task delegated so far, over all runs. */
  tasks(): PackTask[];
  /** Stop running tasks and remove active worktrees. Worktrees retained by merge or discard remain on disk. */
  close(): Promise<void>;
}

export type PackAction =
  | { type: 'steer'; text: string }
  | { type: 'merge'; revision?: string; checked?: true }
  | { type: 'diff'; revision?: string; path?: string }
  | { type: 'stop' | 'review' | 'verify' | 'restore' }
  /**
   * With `empty`, the discard of a task shown as having changed nothing: refused (`changed`) when its
   * worktree has changes by now, so an edit made since is not lost unseen.
   */
  | { type: 'discard'; empty?: true };

const packActionRefusals = {
  missing: 'This pack task could not be found.',
  'not-running': 'This task is no longer running.',
  'cannot-steer': 'This agent cannot take input while it runs.',
  'cannot-resume': 'This agent cannot resume a finished session.',
  input: 'A nonempty instruction is required.',
  running: 'This task is still running.',
  shared: 'This task ran in the shared directory and has no worktree.',
  merged: 'This task was already merged.',
  discarded: 'This task was already discarded.',
  unavailable: 'This task no longer has a worktree.',
  conflict: 'These changes do not apply cleanly; nothing was changed.',
  checking: 'A check is running. Wait for its result.',
  reviewer: 'This pack has no other installed agent that can review without tools.',
  verification: 'No test command is configured for this pack.',
  stale: 'The worktree changed. Open the updated diff before merging.',
  changed: 'The worktree has changes now. Open its diff first.',
  budget: 'The session has used its review budget.',
  'budget-busy': 'A turn or review is using the remaining budget. Try again when it finishes.',
  capacity: 'All pack worker slots are in use. Try the check when a slot is free.',
};

export type PackActionErrorReason = keyof typeof packActionRefusals;

// The CLI and bundled UI can load separate copies of this class in the same process.
const packActionReason = Symbol.for('genaicode.PackActionError.reason');

/** A refused pack action has a public explanation. Git, driver and filesystem exceptions may carry diagnostics. */
export class PackActionError extends Error {
  override name = 'PackActionError';

  constructor(
    readonly reason: PackActionErrorReason,
    detail?: string,
  ) {
    super(detail ?? packActionRefusals[reason]);
  }

  get publicMessage(): string {
    return packActionRefusals[this.reason];
  }

  get [packActionReason](): PackActionErrorReason {
    return this.reason;
  }
}

/** Look up the public text in this copy's table at the HTTP boundary. */
export function publicPackRefusal(error: unknown): { reason: PackActionErrorReason; message: string } | undefined {
  if (!(error instanceof Error) || !(packActionReason in error)) return;
  const reason = error[packActionReason] as PackActionErrorReason;
  if (typeof reason === 'string' && Object.hasOwn(packActionRefusals, reason))
    return { reason, message: packActionRefusals[reason] };
}

/** The same operations as the lead's tools, scoped to the tasks delegated in one run. */
export interface PackControls {
  readonly lead: string;
  readonly maxParallel: number;
  task(id: string): PackTask | undefined;
  act(id: string, action: PackAction, context?: PackCheckContext): Promise<string>;
  /** Includes operator actions and worktree edits after the lead's turn ends. */
  onTaskChange?(listener: (id: string) => void): () => void;
}

/** Events and the approval callback use the same identity in the chat's shared queue. */
export function packApproval(id: string, agent: string, request: ApprovalRequest): ApprovalRequest {
  return {
    ...request,
    id: `${id}:${request.id}`,
    subtaskId: id,
    summary: `[${agent} ${id}] ${request.summary ?? request.kind}`,
  };
}

interface Sub {
  id: string;
  agent: CodingAgent;
  title?: string;
  prompt: string;
  model?: string;
  effort?: string;
  mcpServers?: McpServer[];
  quotaHint?: QuotaHint;
  mode: 'worktree' | 'shared';
  /** Collaboration mode the delegated worker started in. */
  agentMode?: AgentMode;
  base: string;
  cwd: string;
  readOnly?: boolean;
  repo?: string;
  dir?: string;
  recoveryDir?: string;
  stagedOnly?: string[];
  fileStats?: Record<string, { added: number; removed: number }>;
  start?: string;
  /** The worker's native session/thread id, for resuming a finished task. */
  sessionId?: string;
  status: PackTaskStatus;
  startedAt: number;
  endedAt?: number;
  stoppedBy?: PackStopCause;
  run?: AgentRun;
  result?: AgentResult;
  // Saved replies are clipped, so preserve metadata originally read from the complete reply.
  recoveredReply?: Pick<PackTask, 'verdict' | 'pullRequest' | 'mcpServers'>;
  last?: string;
  steers?: PackSteer[];
  steps?: Step[];
  /**
   * The tool call `last` is about, and the line shown before it started. `edit`: `last` is an edit
   * that call announced, which stays when the call succeeds and is taken back when it fails.
   */
  tool?: { id?: string; name: string; before?: string; edit?: boolean };
  /** The worker's replies so far (`seq`), and whether the latest still streams (`open`). */
  reply?: { seq: number; open: boolean };
  usage?: TokenUsage;
  costUsd?: number;
  /** Usage accumulated across completed runs of this task (before any current resumed run). */
  pastUsage?: TokenUsage;
  pastCostUsd?: number;
  changes?: string[];
  reviewer?: CodingAgent;
  inspected?: string;
  checks?: PackTaskChecks;
  checking?: { abort: AbortController; done: Promise<string> };
  unwatch?: () => void;
  closing?: boolean;
  continuing?: boolean;
  state?: 'unmerged' | 'merged' | 'discarded';
  dismissed?: boolean;
  /** A `wait` already told the lead how it ended. */
  reported?: boolean;
  ended: Promise<void>;
}

/** What `delegate` takes besides the agent, prompt, mode and directory. */
interface TaskOptions {
  title?: string;
  model?: string;
  effort?: string;
  mcpServers?: McpServer[];
}

const CLIP = 4_000;
const MAX_DIFF = 60_000;
const DEFAULT_MAX_TASKS_PER_TURN = 25;
/** Effective cap on `wait`'s `timeoutSeconds`, safely below MCP clients' ~300 s idle timeout. */
export const MAX_WAIT_SECONDS = 240;
/** How often `wait` emits an MCP progress notification while tasks run. */
const WAIT_PROGRESS_MS = 15_000;

/** A short title derived from a task's prompt when the lead gave no explicit `title`. */
function shortTitle(prompt: string): string {
  const text = prompt
    .replace(/^\s*(task|zadanie)\s*:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  const first = /^(.+?[.!?])(\s|$)/.exec(text)?.[1] ?? text;
  const sentence = first.charAt(0).toUpperCase() + first.slice(1);
  return sentence.length > 80 ? `${sentence.slice(0, 79).trimEnd()}…` : sentence;
}

/**
 * A review clipped for showing keeps what decides it: its BLOCKER lines and its verdict line, when the
 * clip would cut them off, follow the clipped text.
 */
export const clipReview = (text: string, max = 16_000): string => {
  const kept = clip(text, max);
  if (kept === text) return kept;
  // Whole lines the clip kept; a line it cut through counts as cut off.
  const shown = new Set(kept.split('\n').slice(0, -1));
  const lines = text.split('\n');
  const cut = (line: string) => !shown.has(line);
  const blockers = lines.filter((line) => /^[\s>*_#\-\d.)]*BLOCKER\b/.test(line) && cut(line)).slice(0, 20);
  // The last verdict line decides, wherever an earlier one was quoted: it always follows.
  const verdict = [...lines].reverse().find((line) => /^[\s>*_#]*VERDICT\s*:/i.test(line));
  const deciding = [...blockers, ...(verdict && cut(verdict) ? [verdict] : [])].map((line) => clip(line, 300));
  return deciding.length ? `${kept}\n…\n${deciding.join('\n')}` : kept;
};

const clip = (text: string, max = CLIP) =>
  text.length > max ? `${text.slice(0, max)}\n[... ${text.length - max} more characters]` : text;

function projectDirectory(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    // The driver can report an unavailable project through its normal run result.
    return path.resolve(cwd);
  }
}

/** Briefing lines on what a task can be given: a model, effort and the lead's MCP servers. */
function taskBrief(mcpServers: readonly string[] = []): string[] {
  return [
    '- Before choosing a worker, call `agents` with the target cwd, model, effort and MCP servers. If it reports',
    '  fresh exhaustion, tell the person the observed window, reset time when known, and any compatible alternative.',
    '  Always pass the requested worker to delegate. The pack asks the person before starting a quota substitute.',
    '  If the person chooses to wait, leave that task unassigned. A warning or unknown quota is no reason to switch.',
    "- When the person names a model or effort for the work, pass it as `model` / `effort`; the agent's CLI decides",
    '  which model names it knows. Give each task a short `title` for its card.',
    mcpServers.length
      ? `- A task gets none of your MCP servers unless you pass them by name in \`mcpServers\`. Yours: ${mcpServers.join(', ')}.`
      : '- A task gets none of your MCP servers; give it the tools it needs in the prompt (a CLI it can run).',
  ];
}

function defaultBrief(members: readonly PackMember[], operatorMerge = false, mcpServers?: readonly string[]): string {
  const names = members.filter((member) => member.installed).map((member) => member.name);
  return [
    'You lead a pack of coding agents on this machine. Besides doing work yourself, you can hand parts of it to the',
    `others through the \`pack\` MCP tools. Agents available: ${names.join(', ') || 'none'}.`,
    '- `agents` lists them with their limits. `delegate` starts a task on one and returns at once, so several can run',
    '  in parallel. Give each a complete, self-contained prompt: it sees none of this conversation.',
    '- By default a delegated task works in its own git worktree, a copy of the current files. Nothing it does',
    '  reaches your directory until you `merge` it (`diff` shows it first, `discard` drops it). Use mode `shared`',
    '  for read-only work such as a review, which then runs in your directory (`discard` dismisses a finished one).',
    '- Reuse an existing worker with `steer` instead of delegating a new task: while it runs, `steer` sends live',
    '  input; once it finished, `steer` continues its session in the same worktree/cwd (`resume` in `agents`).',
    '- `wait` blocks until tasks finish (or its timeout passes, capped at 240s; call it again). Tasks still running when you finish are stopped.',
    operatorMerge
      ? '- Leave finished worktrees on their task cards for the operator to review, test and merge. Merge or discard them when the operator requests it.'
      : '- Wait for, and then merge or discard, every task before you finish.',
    '- Use `review` for an independent read-only review of a finished worker’s exact patch when requested.',
    ...taskBrief(mcpServers),
    '- Delegate what gains from it: independent pieces in parallel, a second opinion or review from a different',
    '  agent, or work for an agent that still has quota when another ran out. Small tasks are faster done yourself.',
  ].join('\n');
}

/**
 * A short briefing for an agent that works by itself and may hand work to others, as in
 * `genaicode ui --delegate`: the pack tools are there when the person asks for another agent.
 */
export function delegationBrief(members: readonly PackMember[], mcpServers?: readonly string[]): string {
  const names = members.filter((member) => member.installed).map((member) => member.name);
  return [
    `Other coding agents on this machine (${names.join(', ') || 'none'}) are available through the \`pack\` MCP tools.`,
    'When asked to involve another agent (a second opinion, a review, a parallel piece of work), use `delegate`',
    'and `wait`, never its CLI from a shell: started from a shell it cannot ask for approval, so it gets nothing done.',
    'The request is the go-ahead: delegate right away instead of asking to confirm a plan, and ask only when you cannot',
    'tell what the person wants. If the named agent is unavailable, let the person choose whether to change it.',
    'Give `delegate` a complete prompt and, for work in another directory, its `cwd`. Use mode `shared` for read-only',
    'work (`discard` dismisses a finished one); a `worktree` task stays on its card for the person to review and merge.',
    'For follow-up rounds on a finished task, call `steer` on its task id to resume the same session and worktree',
    'instead of delegating a new task.',
    ...taskBrief(mcpServers),
  ].join('\n');
}

/** `agent.run(task)`, with a driver that throws on start turned into a run that failed. */
function startRun(agent: CodingAgent, task: AgentTask): AgentRun {
  try {
    return agent.run(task);
  } catch (error) {
    const result: AgentResult = {
      status: 'failed',
      ok: false,
      exitCode: null,
      signal: null,
      error: error instanceof Error ? error.message : String(error),
    };
    return {
      result: Promise.resolve(result),
      abort() {},
      async *[Symbol.asyncIterator]() {
        yield { type: 'done', result } satisfies AgentEvent;
      },
    };
  }
}

/** Aborts a running task, remembering the first reason it was stopped for. */
function halt(sub: Sub, cause: PackStopCause): void {
  if (!sub.run) return;
  sub.stoppedBy ??= cause;
  sub.run.abort();
}

const TOOL_INPUT_KEYS = [
  'command',
  'commands',
  'cmd',
  'file_path',
  'filePath',
  'path',
  'pattern',
  'query',
  'url',
  'description',
];

/** The one argument worth showing (credentials hidden) for a tool call (its command, path, pattern...), on one line. */
function toolInputSummary(input: unknown): string {
  const value =
    typeof input === 'string'
      ? input
      : input && typeof input === 'object' && !Array.isArray(input)
        ? TOOL_INPUT_KEYS.map((key) => (input as Record<string, unknown>)[key]).find(
            (field) => typeof field === 'string' || Array.isArray(field),
          )
        : undefined;
  // An array is shown only when it holds strings alone (`commands: ['npm test']`); else the tool name.
  const words = Array.isArray(value) && value.every((item) => typeof item === 'string') ? value.join(' ') : value;
  // Credentials go before the clip: a secret cut by it would keep its start.
  const text = redactSecrets(typeof words === 'string' ? words : '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

/** A short line on what a running task is doing, from its latest event. */
function describe(event: AgentEvent): string | undefined {
  switch (event.type) {
    case 'message':
      return clip(event.text, 300);
    case 'tool-start': {
      const argument = toolInputSummary(event.input);
      return argument ? `tool ${event.name}: ${argument}` : `tool ${event.name}`;
    }
    case 'file-change':
      return `edited ${event.paths.join(', ')}`;
    case 'approval-request':
      return `waiting for approval: ${redactSecrets(event.request.summary ?? event.request.kind)}`;
    case 'error':
      return `error: ${clip(event.message, 300)}`;
    default:
      return undefined;
  }
}

/** `describe`, which never throws: an event it cannot read is shown by its tool name, or not at all. */
function activity(event: AgentEvent): string | undefined {
  try {
    return describe(event);
  } catch {
    return event.type === 'tool-start' && typeof event.name === 'string' ? `tool ${event.name}` : undefined;
  }
}

/**
 * A step with the id of its tool call, which its `tool-end` names, or for an edit announced before
 * its call returned, that call's id (`toolId`): the edit is dropped when the call fails.
 */
type Step = PackStep & { id?: string; toolId?: string };

/** A tool call that has not returned (and was not cut short by the task's end). */
function isOpenCall(step: PackStep): boolean {
  return step.kind === 'tool' && step.endedAt === undefined;
}

/** When a step last moved: a returned tool call when it returned, anything else when it happened. */
function recency(step: PackStep): number {
  return step.kind === 'tool' && step.endedAt !== undefined ? step.endedAt : step.at;
}

/** One line of at most `max` characters. */
function oneLine(text: string, max = 200): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The step an event adds to a task's activity, if any. Never throws. */
function stepOf(event: AgentEvent, at: number): Step | undefined {
  try {
    switch (event.type) {
      case 'message': {
        const text = oneLine(event.text, 300);
        return text ? { kind: 'message', text, at } : undefined;
      }
      case 'tool-start': {
        const text = toolInputSummary(event.input);
        return {
          kind: 'tool',
          name: String(event.name),
          ...(text ? { text } : {}),
          at,
          ...(event.id !== undefined ? { id: event.id } : {}),
        };
      }
      case 'file-change':
        return event.paths.length
          ? {
              kind: 'edit',
              text: oneLine(event.paths.join(', ')),
              at,
              ...(event.toolId !== undefined ? { toolId: event.toolId } : {}),
            }
          : undefined;
      case 'approval-request':
        return { kind: 'approval', text: oneLine(redactSecrets(event.request.summary ?? event.request.kind)), at };
      case 'error':
        return { kind: 'error', text: oneLine(event.message, 300), at };
      default:
        return undefined;
    }
  } catch {
    return undefined;
  }
}

/** The reply (`Sub.reply.seq`) that was the latest when a steer was taken. */
const steerTakenIn = new WeakMap<PackSteer, number>();

/** Keeps `PackTask.steps`: adds the event's step, or closes the tool call a `tool-end` names. */
function trackSteps(sub: Sub, event: AgentEvent, at: number): void {
  // A reply begins with its first delta, or with its message when it streamed none, and ends with
  // its message or with the next thing the worker does.
  const reply = (sub.reply ??= { seq: 0, open: false });
  trackReply(reply, event);
  if (event.type === 'tool-end') {
    const open = (sub.steps ?? []).filter((step) => step.kind === 'tool' && step.endedAt === undefined);
    // By id when both have one; else the latest open call of that name (any, when the end names none).
    const found =
      (event.id !== undefined ? open.find((item) => item.id === event.id) : undefined) ??
      open.findLast(
        (item) =>
          (item.id === undefined || event.id === undefined) && (event.name === undefined || event.name === item.name),
      );
    if (!found) return;
    found.endedAt = at;
    if (event.isError) {
      found.failed = true;
      // An edit announced when the call started did not happen.
      if (found.id !== undefined) sub.steps = sub.steps?.filter((step) => step.toolId !== found.id);
    }
    return;
  }
  if (event.type === 'message') {
    // The first message of a reply begun after a steer was taken is its answer; the reply that
    // streamed when it was taken began before it.
    for (const steer of sub.steers ?? []) {
      const takenIn = steerTakenIn.get(steer);
      if (steer.answeredAt === undefined && takenIn !== undefined && reply.seq > takenIn) steer.answeredAt = at;
    }
  }
  const step = stepOf(event, at);
  if (!step) return;
  const steps = [...(sub.steps ?? []), step];
  // The least recent go first (a call that returned counts from its end, so one that just failed
  // stays), but never a tool call that still runs: its end is yet to be told.
  while (steps.length > PACK_STEPS_KEPT) {
    let drop = -1;
    steps.forEach((item, index) => {
      if (isOpenCall(item)) return;
      if (drop < 0 || recency(item) < recency(steps[drop]!)) drop = index;
    });
    steps.splice(drop < 0 ? 0 : drop, 1);
  }
  sub.steps = steps;
}

/**
 * Follows what a running task is doing: its latest activity line and the tool call that line is
 * about, so the call's `tool-end` takes the line back to what was shown before the call. Its steps
 * are kept beside it (`PackTask.steps`).
 */
function track(sub: Sub, event: AgentEvent): void {
  trackSteps(sub, event, Date.now());
  if (event.type === 'approval-resolved') {
    sub.last = undefined;
    sub.tool = undefined;
    return;
  }
  if (event.type === 'tool-end') {
    const tool = sub.tool;
    const same =
      event.id !== undefined && tool?.id !== undefined
        ? event.id === tool.id
        : event.name === undefined || event.name === tool?.name;
    if (tool && same) {
      // An edit the call announced happened only when the call succeeded.
      if (!tool.edit || event.isError) sub.last = tool.before;
      sub.tool = undefined;
    }
    return;
  }
  const line = activity(event);
  if (line === undefined) return;
  if (event.type === 'file-change' && event.toolId !== undefined) {
    // Announced as its call started: tied to that call, so its failure takes the line back.
    const call = sub.tool?.id === event.toolId ? sub.tool : undefined;
    sub.tool = {
      id: event.toolId,
      name: call?.name ?? 'edit',
      before: call ? call.before : sub.tool ? sub.tool.before : sub.last,
      edit: true,
    };
    sub.last = line;
    return;
  }
  sub.tool =
    event.type === 'tool-start'
      ? {
          ...(event.id !== undefined ? { id: event.id } : {}),
          name: event.name,
          before: sub.tool ? sub.tool.before : sub.last,
        }
      : undefined;
  sub.last = line;
}

/**
 * The last link to a GitHub pull request in a reply. A task told to open a pull request reports its
 * address last, after any it only refers to; a reply that only refers to one has it here too.
 */
export function replyPullRequest(text: string): PackPullRequest | undefined {
  const found = [...text.matchAll(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)/g)].at(-1);
  return found ? { url: found[0], number: Number(found[1]) } : undefined;
}

/**
 * One `CodingAgent` over the agents on a machine: `lead` gets the prompt plus MCP tools to
 * delegate parts of it to `members` (in parallel, each in its own git worktree), follow them, and
 * merge what they did. Routing is the lead's judgement; genaicode adds the tools, not a loop.
 *
 * Events are the lead's, plus `subtask-start`, `subtask` and `subtask-update` for delegated work.
 * `usage` events and the result's usage add up the lead and every delegated task, and
 * `task.budget` caps that sum. Delegated tasks inherit `env`, `permissions` and `onApproval`
 * (request ids are prefixed with the task id). `resume`, `steer()` and the session id are the lead's.
 */
export function pack(options: PackOptions): Pack {
  const { lead, members } = options;
  const maxParallel = options.maxParallel ?? 4;
  const maxTasksPerTurn = options.maxTasksPerTurn ?? DEFAULT_MAX_TASKS_PER_TURN;
  const subs = new Map<string, Sub>();
  const limits = new Map<string, KnownLimit>();
  const models = new Map<string, Set<string>>();
  const lastFailure = new Map<string, AgentFailure>();
  const listeners = new Set<(sub: Sub) => void>();
  const notify = (sub: Sub) => {
    for (const listener of listeners) {
      try {
        listener(sub);
      } catch {
        /* Observers do not control a check. */
      }
    }
  };
  // Lead and chat share one queue: a discard cannot remove a worktree while a patch is being read or applied.
  let worktreeQueue: Promise<unknown> = Promise.resolve();
  const withWorktree = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = worktreeQueue.then(operation);
    worktreeQueue = next.catch(() => {});
    return next;
  };
  let nextId = 1;
  // Delegations still setting up their worktree: they hold a `maxParallel` slot already.
  let starting = 0;
  const occupied = () => starting + [...subs.values()].filter((sub) => sub.status === 'running' || sub.checking).length;

  const limitKey = (agent: string, window: string, name?: string) => JSON.stringify([limitsAgent(agent), name, window]);
  const noteLimit = (agent: string, limit: RateLimit) => {
    const reading = { ...limit, agent, at: Date.now() };
    limits.set(limitKey(agent, limit.window, limit.name), reading);
    return reading;
  };
  const observeAgent = (agent: string, event: AgentEvent, model?: string) => {
    if (event.type === 'rate-limit') {
      const limit = event.limit;
      // A generic refusal applies to the model the task requested.
      return noteLimit(agent, limit.window === 'quota' && !limit.name && model ? { ...limit, name: model } : limit);
    }
    if (event.type === 'session' && event.model) {
      let seen = models.get(agent);
      if (!seen) models.set(agent, (seen = new Set()));
      seen.add(event.model);
    }
  };

  const describeMembers = async (
    roster: readonly CodingAgent[],
    env: NodeJS.ProcessEnv | undefined,
    needs: RoutingNeeds = {},
  ): Promise<PackMember[]> => {
    const stored = (await options.readLimits?.(env).catch(() => [])) ?? [];
    const now = Date.now();
    const readings = latestPackLimits([...stored, ...limits.values()], now).filter(
      (r) => !(r.window === 'quota' && r.status === 'ok' && r.usedPercent === undefined),
    );
    const candidates = roster.map((member) => ({
      name: member.name,
      capabilities: member.capabilities,
      models: models.get(member.name),
      installed: findExecutable(member.command, env) !== null,
    }));
    const hints = quotaHints(
      candidates.filter((c) => !['auth', 'unavailable'].includes(lastFailure.get(c.name)?.kind ?? '')),
      readings,
      needs,
      now,
    );
    return candidates.map((candidate) => {
      const { name, installed, capabilities } = candidate;
      const known = readings.filter((r) => limitsAgent(r.agent) === limitsAgent(name));
      const failure = lastFailure.get(name);
      return {
        name,
        installed,
        running: [...subs.values()].filter(
          (sub) =>
            (sub.agent.name === name && sub.status === 'running') ||
            (sub.reviewer?.name === name && sub.checks?.review?.status === 'running'),
        ).length,
        steer: !!capabilities.steer,
        ...(capabilities.resume ? { resume: true } : {}),
        ...(capabilities.plan ? { plan: true } : {}),
        ...(capabilities.effort?.length ? { effort: capabilities.effort } : {}),
        ...(known.length ? { limits: known } : {}),
        ...(hints.has(name) ? { quotaHint: hints.get(name) } : {}),
        ...(failure ? { lastFailure: failure } : {}),
      };
    });
  };

  const verdictOf = (text: string) => {
    const verdict = replyVerdict(text);
    const pullRequest = replyPullRequest(text);
    return { ...(verdict ? { verdict } : {}), ...(pullRequest ? { pullRequest } : {}) };
  };
  // A tool call the task never ended (it was stopped, or crashed) ended with the task, interrupted.
  const reportStep = (step: Step, sub: Sub): PackStep => {
    const copy: Step = { ...step };
    delete copy.id;
    delete copy.toolId;
    if (isOpenCall(copy) && sub.endedAt !== undefined) {
      copy.endedAt = sub.endedAt;
      copy.interrupted = true;
    }
    return copy;
  };
  const report = (sub: Sub): PackTask => ({
    id: sub.id,
    agent: sub.agent.name,
    ...(sub.title ? { title: sub.title } : {}),
    prompt: sub.prompt,
    ...(sub.model ? { model: sub.model } : {}),
    ...(sub.effort ? { effort: sub.effort } : {}),
    ...(sub.mcpServers?.length
      ? { mcpServers: sub.mcpServers.map((server) => server.name) }
      : sub.recoveredReply?.mcpServers
        ? { mcpServers: sub.recoveredReply.mcpServers }
        : {}),
    ...(sub.quotaHint ? { quotaHint: sub.quotaHint } : {}),
    mode: sub.mode,
    status: sub.status,
    ...(sub.run?.steer ? { canSteer: true } : {}),
    ...(sub.steers?.length ? { steers: sub.steers.map((steer) => ({ ...steer })) } : {}),
    ...(sub.steps?.length ? { steps: sub.steps.map((step) => reportStep(step, sub)) } : {}),
    cwd: sub.cwd,
    ...(sub.mode === 'worktree' && sub.dir ? { worktree: sub.dir } : {}),
    ...(sub.result?.text !== undefined
      ? { text: clip(sub.result.text), ...(sub.recoveredReply ?? verdictOf(sub.result.text)) }
      : sub.status === 'running' && sub.last
        ? { text: sub.last }
        : {}),
    ...(sub.result?.error ? { error: clip(sub.result.error) } : {}),
    ...(sub.result?.failure ? { failure: sub.result.failure } : {}),
    ...(sub.recoveryDir ? { recoveryDir: sub.recoveryDir } : {}),
    ...(sub.fileStats ? { fileStats: sub.fileStats } : {}),
    ...(sub.stagedOnly?.length ? { stagedOnly: sub.stagedOnly } : {}),
    ...(sub.changes ? { changes: sub.changes } : {}),
    ...(sub.state ? { state: sub.state } : {}),
    ...(sub.dismissed ? { dismissed: true } : {}),
    ...(sub.checks ? { checks: { ...sub.checks } } : {}),
    startedAt: sub.startedAt,
    ...(sub.endedAt !== undefined ? { endedAt: sub.endedAt } : {}),
    ...(sub.stoppedBy && sub.status === 'aborted' ? { stoppedBy: sub.stoppedBy } : {}),
  });

  const reportedPrompts = new Map<string, Set<Sub>>();

  /** Task view returned by `wait`: full prompt on first report, short title afterwards. */
  const waitReport = (sub: Sub, prompts: Set<Sub>): Omit<PackTask, 'prompt'> & { prompt?: string } => {
    const full = report(sub);
    if (!prompts.has(sub)) {
      prompts.add(sub);
      return full;
    }
    const copy: Omit<PackTask, 'prompt'> & { prompt?: string } = {
      ...full,
      title: sub.title ?? shortTitle(sub.prompt),
    };
    delete copy.prompt;
    return copy;
  };

  const inRepo = <T>(repo: string, op: () => Promise<T>) => (options.pool ? options.pool.inRepo(repo, op) : op());
  const drop = async (sub: Sub) => {
    sub.unwatch?.();
    sub.unwatch = undefined;
    if (sub.repo && sub.dir) await inRepo(sub.repo, () => removeWorktree(sub.repo!, sub.dir!));
    sub.dir = undefined;
  };

  // Keep the original registered worktree intact. Moving one with initialized submodules can
  // break their relative gitdir links. close() only removes active worktrees.
  const retain = (sub: Sub) => {
    sub.unwatch?.();
    sub.unwatch = undefined;
    sub.recoveryDir = sub.dir;
    sub.dir = undefined;
    notify(sub);
  };

  const team: Pack & { run(task: AgentTask, recovered?: readonly SavedPackTask[]): AgentRun } = {
    forChat: (id, pool) =>
      pack({
        ...options,
        pool,
        poolChat: id,
        worktreeDir: path.join(
          options.worktreeDir ?? '.genaicode/worktrees',
          createHash('sha256')
            .update(JSON.stringify([id, options.name ?? 'pack']))
            .digest('hex'),
        ),
      }),
    async shutdown() {
      const all = [...subs.values()];
      for (const sub of all) {
        sub.closing = true;
        halt(sub, 'turn');
        sub.checking?.abort.abort();
      }
      await Promise.allSettled(all.flatMap((sub) => [sub.ended, sub.checking?.done]));
      for (const sub of all) sub.unwatch?.();
    },
    name: options.name ?? 'pack',
    command: lead.command,
    capabilities: lead.capabilities,
    ...(lead.runText
      ? { runText: (task: Parameters<NonNullable<CodingAgent['runText']>>[0]) => lead.runText!(task) }
      : {}),
    // A pack turn is a session of its lead.
    ...(lead.sessions !== undefined ? { sessions: lead.sessions } : {}),
    tasks: () => [...subs.values()].filter((sub) => !sub.dismissed).map(report),
    async close() {
      const all = [...subs.values()];
      for (const sub of all) sub.closing = true;
      await withWorktree(async () => {});
      for (const sub of all) {
        halt(sub, 'turn');
        sub.checking?.abort.abort();
      }
      await Promise.allSettled(all.flatMap((sub) => [sub.ended, sub.checking?.done]));
      await withWorktree(async () => {
        for (const sub of all) {
          if (sub.dir && sub.state === 'unmerged') sub.state = 'discarded';
          await drop(sub);
        }
      });
    },
    recover: (task, records) => team.run(task, records).pack!,
    records: () =>
      [...subs.values()].flatMap((sub) =>
        sub.dir && sub.repo && sub.start && sub.state === 'unmerged'
          ? [
              {
                task: report(sub),
                repo: sub.repo,
                start: sub.start,
                base: sub.base,
                sessionId: sub.sessionId,
                reviewer: sub.reviewer?.name,
                agentMode: sub.agentMode,
              },
            ]
          : [],
      ),
    run(task: AgentTask, recovered?: readonly SavedPackTask[]): AgentRun {
      // Keep the lead's physical location for later actions even if its symlink moves.
      const leadCwd = projectDirectory(task.cwd);
      const events = new EventQueue<AgentEvent>(approximateSize);
      const ended = new AbortController();
      const prompts = (task.resume && reportedPrompts.get(task.resume)) || new Set<Sub>();
      let delegated = 0;
      const mine = new Set<Sub>();
      for (const record of recovered ?? []) {
        const saved = record.task;
        if (
          !saved.worktree ||
          !/^t[0-9]+$/.test(saved.id) ||
          !statSync(saved.worktree, { throwIfNoEntry: false })?.isDirectory()
        )
          continue;
        const agent = members.find((candidate) => candidate.name === saved.agent);
        if (!agent) continue;
        let sub = subs.get(saved.id);
        if (!sub) {
          const status = saved.status === 'running' ? 'aborted' : saved.status;
          sub = {
            id: saved.id,
            result: {
              status,
              ok: status === 'completed',
              exitCode: null,
              signal: null,
              text: saved.text,
              error: saved.error,
              failure: saved.failure,
            },
            recoveredReply: { verdict: saved.verdict, pullRequest: saved.pullRequest, mcpServers: saved.mcpServers },
            fileStats: saved.fileStats,
            stagedOnly: saved.stagedOnly,
            steps: saved.steps,
            steers: saved.steers,
            stoppedBy: saved.stoppedBy,
            quotaHint: saved.quotaHint,
            agent,
            title: saved.title,
            prompt: saved.prompt,
            model: saved.model,
            effort: saved.effort,
            sessionId: record.sessionId,
            agentMode: record.agentMode,
            mode: 'worktree',
            state: 'unmerged',
            base: record.base,
            cwd: saved.cwd,
            repo: record.repo,
            dir: saved.worktree,
            start: record.start,
            changes: saved.changes,
            reviewer: [lead, ...members].find((candidate) => candidate.name === record.reviewer),
            checks: saved.checks,
            status,
            startedAt: saved.startedAt ?? Date.now(),
            endedAt: saved.endedAt,
            ended: Promise.resolve(),
          };
          subs.set(saved.id, sub);
          nextId = Math.max(nextId, Number(saved.id.slice(1)) + 1);
        }
        mine.add(sub);
      }
      // Tasks started or continued during this lead turn: stopped and drained when this turn ends.
      const turnSubs = new Set<Sub>();
      // Only an explicit leading @worker can pin a worker from the person's text. An agent's
      // name in prose, a path or a host briefing may just be the subject of the task.
      const mention = /^@([\w-]+)(?=$|[\s,:])/u.exec(personText(task.prompt))?.[1]?.toLowerCase();
      const pinned =
        members.find(({ name }) => mention === name.toLowerCase()) ??
        members.find(
          ({ name }) => mention === limitsAgent(name).toLowerCase() || (name === 'antigravity' && mention === 'agy'),
        );
      // A declined proposal remains declined on retries for that assignment in this turn.
      const heldAssignments = new Map<string, string>();
      // Usage of each worker run started or continued during this turn.
      const turnRuns: Array<{ usage?: TokenUsage; costUsd?: number }> = [];
      // Delegations in this turn still setting up: counted toward `maxTasksPerTurn` immediately.
      let turnStarting = 0;
      const settingUp = new Set<Promise<string>>();
      let observers = 0;
      const directory = (where: unknown) => {
        if (where === undefined) return leadCwd;
        if (typeof where !== 'string' || !where.trim()) throw new Error('`cwd` is a directory path.');
        const base = projectDirectory(path.resolve(leadCwd, where));
        if (base !== leadCwd && !statSync(base, { throwIfNoEntry: false })?.isDirectory())
          throw new Error(`${where} is not a directory.`);
        return base;
      };
      const rosterAt = async (cwd: string) => {
        const names = await options.projectMembers?.(cwd);
        return names ? members.filter((member) => names.includes(member.name)) : members;
      };
      // What the lead may pass on to a task: the servers it was given, then those of its own config.
      const shareable: Promise<McpServer[]> = (async () => {
        const own = await (options.shareableMcpServers ?? ((cwd, env) => ownMcpServers(lead.name, cwd, env)))(
          leadCwd,
          task.env,
        ).catch(() => []);
        const byName = new Map<string, McpServer>();
        for (const server of [...own, ...(task.mcpServers ?? [])])
          if (server.name !== 'pack' && !isTurnProgressServer(server)) byName.set(server.name, server);
        return [...byName.values()];
      })();
      let leadRun: AgentRun | undefined;
      let stopped = false;
      // Tracks the lead's effective mode: explicit `task.mode`, or Plan inherited via its `session` event.
      let effectiveMode: AgentMode | undefined = task.mode;
      let leadUsage: TokenUsage | undefined;
      let leadCost: number | undefined;
      let reviewUsage: TokenUsage | undefined;
      let reviewCost: number | undefined;
      const leadReviews = new AbortController();
      let reviewBudgetReserved = false;
      let overBudget: string | undefined;
      const warned = new Set<BudgetWarning['kind']>();

      const total = (): { usage?: TokenUsage; costUsd?: number } => {
        let usage = leadUsage;
        let costUsd = leadCost;
        if (reviewUsage) usage = addUsage(usage ?? {}, reviewUsage);
        if (reviewCost !== undefined) costUsd = (costUsd ?? 0) + reviewCost;
        for (const runStats of turnRuns) {
          if (runStats.usage) usage = usage ? addUsage(usage, runStats.usage) : runStats.usage;
          if (runStats.costUsd !== undefined) costUsd = (costUsd ?? 0) + runStats.costUsd;
        }
        return { ...(usage ? { usage } : {}), ...(costUsd !== undefined ? { costUsd } : {}) };
      };

      const budgetLeft = () => {
        const used = total();
        return remainingBudget(task.budget, used.usage ?? {}, used.costUsd);
      };

      const stopAll = (cause: PackStopCause) => {
        leadRun?.abort();
        leadReviews.abort();
        for (const sub of turnSubs) halt(sub, cause);
      };

      /** Report the pack's usage so far and enforce `task.budget` against it. */
      const usageChanged = () => {
        const { usage, costUsd } = total();
        if (!usage && costUsd === undefined) return;
        events.push({ type: 'usage', usage: usage ?? {}, ...(costUsd !== undefined ? { costUsd } : {}) });
        const budget = task.budget;
        if (!budget || overBudget) return;
        const checks: BudgetWarning[] = [];
        if (budget.maxTokens !== undefined)
          checks.push({ kind: 'tokens', used: usage ? tokenCount(usage) : 0, limit: budget.maxTokens });
        if (budget.maxCostUsd !== undefined && costUsd !== undefined)
          checks.push({ kind: 'cost', used: costUsd, limit: budget.maxCostUsd });
        for (const check of checks) {
          if (check.used > check.limit) {
            overBudget =
              check.kind === 'tokens'
                ? `The pack went over its token budget (${check.used} of ${check.limit}).`
                : `The pack went over its cost budget ($${check.used.toFixed(4)} of $${check.limit}).`;
            events.push({ type: 'error', message: overBudget });
            stopAll('budget');
            return;
          }
          if (check.used >= check.limit * (budget.warnAt ?? 0.8) && !warned.has(check.kind)) {
            warned.add(check.kind);
            events.push({ type: 'budget-warning', warning: check });
          }
        }
      };

      const find = (id: unknown): Sub => {
        const sub = typeof id === 'string' ? subs.get(id) : undefined;
        if (!sub)
          throw new PackActionError(
            'missing',
            `No task ${String(id)}. Known: ${[...subs.keys()].join(', ') || 'none'}.`,
          );
        return sub;
      };

      const callSignal = (context?: McpCallContext) =>
        context?.signal ? AbortSignal.any([ended.signal, context.signal]) : ended.signal;
      const acquireWorker = (signal: AbortSignal, context?: McpCallContext) =>
        options.pool?.acquire(
          signal,
          () => context?.progress?.(0, undefined, 'Waiting for a pack worker'),
          options.poolChat,
        );

      const selectWorker = async (
        agent: CodingAgent,
        prompt: string,
        base: string,
        roster: readonly CodingAgent[],
        extra: TaskOptions,
        signal: AbortSignal,
      ): Promise<{ worker: CodingAgent; hint?: QuotaHint }> => {
        const eligible = effectiveMode === 'plan' ? roster.filter((member) => member.capabilities.plan) : roster;
        const snapshot = await describeMembers(eligible, task.env, {
          model: extra.model,
          effort: extra.effort,
          mcp: !!extra.mcpServers?.length,
        });
        signal.throwIfAborted();
        const selected = snapshot.find((member) => member.name === agent.name)!;
        const assignment = JSON.stringify([base, prompt]);
        const held = heldAssignments.get(assignment);
        if (held) throw new Error(`The operator chose to wait for ${held}. Leave this task unassigned.`);
        const original = pinned ? snapshot.find((member) => member.name === pinned.name) : selected;
        if (!original) throw new Error(`Requested worker ${pinned!.name} is unavailable for this delegation.`);
        const hint = original.quotaHint;

        if (original !== selected && hint?.alternative !== selected.name) {
          throw new Error(`Delegate to the requested worker ${original.name} to check its quota options.`);
        }
        if (hint?.alternative && (task.onQuestion || original !== selected)) {
          const alternate = eligible.find((member) => member.name === hint.alternative)!;
          const choice = `Switch to ${alternate.name}`;
          const reset =
            hint.resetsAt === undefined
              ? ''
              : ` Resets ${new Date(hint.resetsAt).toLocaleString(undefined, { timeZoneName: 'short' })}.`;
          const summary = `${original.name} has exhausted its ${hint.window} quota.${reset} Send “${extra.title ?? shortTitle(prompt)}” to ${alternate.name}?`;
          const request: ApprovalRequest = {
            id: `pack-switch-${randomUUID()}`,
            kind: 'question',
            scope: 'once',
            summary,
            detail: { from: original.name, to: alternate.name, prompt, cwd: base, quota: hint },
            questions: [
              {
                id: 'worker',
                header: 'Worker quota',
                question: summary,
                options: [{ label: choice }, { label: `Wait for ${original.name}` }],
              },
            ],
          };
          const outcome = await reportReply(
            (event) => events.push(event),
            request,
            signal,
            () => decideApproval(task, request, signal),
          );
          signal.throwIfAborted();
          if (outcome.answers?.worker?.[0] !== choice) {
            heldAssignments.set(assignment, original.name);
            throw new Error(`Worker substitution was not approved. Leave this task with ${original.name} for later.`);
          }
          return { worker: alternate };
        }
        return { worker: agent, hint };
      };

      const delegate = async (args: Record<string, unknown>, context?: McpCallContext): Promise<string> => {
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
        if (!prompt) throw new Error('`prompt` is required.');
        const base = directory(args.cwd);
        const roster = await rosterAt(base);
        const agent = roster.find((member) => member.name === args.agent);
        if (!agent)
          throw new Error(`No agent ${String(args.agent)}. Available: ${roster.map((m) => m.name).join(', ')}.`);
        if (findExecutable(agent.command, task.env) === null) throw new Error(`${agent.name} is not installed.`);
        if (effectiveMode === 'plan' && !agent.capabilities.plan) {
          const capable = members.filter((member) => member.capabilities.plan).map((member) => member.name);
          throw new Error(
            capable.length
              ? `${agent.name} does not support Plan mode. Plan-capable agents: ${capable.join(', ')}.`
              : `${agent.name} does not support Plan mode.`,
          );
        }
        if (ended.signal.aborted) throw new Error('The run has ended.');
        if (delegated + turnStarting >= maxTasksPerTurn)
          throw new Error(
            `This turn has reached the limit of ${maxTasksPerTurn} delegated tasks. ` +
              'Reuse an existing worker with `steer` (on a running or finished task) instead of delegating a new one, ' +
              'or stop and ask the person how to proceed.',
          );
        const running = occupied();
        if (running >= maxParallel)
          throw new Error(`${running} tasks are running already (the most allowed). Wait for one to finish.`);
        // Reserve immediately after the capacity checks, before starting asynchronous setup.
        starting += 1;
        turnStarting += 1;
        let registered = false;
        const releaseTurnSlot = () => {
          if (registered) return;
          registered = true;
          turnStarting -= 1;
        };
        const reserve = async () => {
          const signal = callSignal(context);
          const extra = await taskOptions(agent, args);
          const { worker, hint } = await selectWorker(agent, prompt, base, roster, extra, signal);
          const release = await acquireWorker(signal, context);
          try {
            signal.throwIfAborted();
            return await start(worker, prompt, args.mode, extra, hint, base, roster, releaseTurnSlot, signal, release);
          } catch (error) {
            release?.();
            throw error;
          }
        };
        const setup = reserve().finally(() => {
          starting -= 1;
          releaseTurnSlot();
          settingUp.delete(setup);
        });
        settingUp.add(setup);
        return setup;
      };

      const taskOptions = async (agent: CodingAgent, args: Record<string, unknown>): Promise<TaskOptions> => {
        const text = (key: string) => {
          const value = args[key];
          if (value === undefined || value === null || value === '') return undefined;
          if (typeof value !== 'string') throw new Error(`\`${key}\` is a string.`);
          return value.trim() || undefined;
        };
        const title = text('title')?.replace(/\s+/g, ' ').slice(0, 80);
        const model = text('model');
        const effort = text('effort');
        const levels = agent.capabilities.effort ?? [];
        if (effort && !levels.includes(effort))
          throw new Error(
            levels.length
              ? `${agent.name} takes effort ${levels.join(', ')}.`
              : `${agent.name} has no configurable effort; leave \`effort\` out.`,
          );
        const names = args.mcpServers ?? [];
        if (!Array.isArray(names) || names.some((name) => typeof name !== 'string'))
          throw new Error('`mcpServers` is a list of server names.');
        let mcpServers: McpServer[] | undefined;
        if (names.length) {
          if (!agent.capabilities.mcp) throw new Error(`${agent.name} cannot attach MCP servers.`);
          const available = await shareable;
          mcpServers = (names as string[]).map((name) => {
            const server = available.find((candidate) => candidate.name === name);
            if (!server)
              throw new Error(
                `No MCP server ${name} to pass on. Available: ${available.map((s) => s.name).join(', ') || 'none'}.`,
              );
            return server;
          });
        }
        return { title, model, effort, mcpServers };
      };

      const launchWorker = (
        sub: Sub,
        workerPrompt: string,
        roster: readonly CodingAgent[],
        resumeSessionId?: string,
        workerBudget?: AgentBudget,
      ) => {
        let settle!: () => void;
        sub.ended = new Promise<void>((resolve) => (settle = resolve));
        const advice = async () =>
          (
            await describeMembers(roster, task.env, {
              model: sub.model,
              effort: sub.effort,
              mcp: !!sub.mcpServers?.length,
            })
          ).find((member) => member.name === sub.agent.name)?.quotaHint;
        const onApproval = task.onApproval;
        const onQuestion = task.onQuestion;
        const readOnly = sub.readOnly ?? false;
        // A successful retry supersedes a generic refusal for this model. Keep independent
        // vendor windows and refusals that another concurrent task reports after dispatch.
        const refusalKey = limitKey(sub.agent.name, 'quota', sub.model);
        let priorRefusal = limits.get(refusalKey);
        let reportedExhaustion = false;
        const runStats: { usage?: TokenUsage; costUsd?: number } = {};
        turnRuns.push(runStats);
        const passModel = sub.model && (!resumeSessionId || !sub.agent.capabilities.remote);
        const passEffort = sub.effort && (!resumeSessionId || !sub.agent.capabilities.effortAtStart);
        const run = startRun(sub.agent, {
          prompt: workerPrompt,
          threadHistory: 'archive',
          cwd: sub.cwd,
          ...(workerBudget ? { budget: workerBudget } : {}),
          ...(resumeSessionId ? { resume: resumeSessionId } : {}),
          ...(passModel ? { model: sub.model } : {}),
          ...(passEffort ? { effort: sub.effort } : {}),
          ...(sub.agentMode !== undefined ? { mode: sub.agentMode } : {}),
          ...(sub.mcpServers?.length ? { mcpServers: sub.mcpServers } : {}),
          ...(task.env ? { env: task.env } : {}),
          ...(task.permissions !== undefined ? { permissions: task.permissions } : {}),
          ...(onApproval
            ? {
                onApproval: (request, signal) =>
                  readOnly && isReadOnlyApproval(request, sub.cwd, task.env ?? process.env)
                    ? 'approve'
                    : onApproval(packApproval(sub.id, sub.agent.name, request), signal),
              }
            : {}),
          ...(onQuestion
            ? { onQuestion: (request, signal) => onQuestion(packApproval(sub.id, sub.agent.name, request), signal) }
            : {}),
        });
        sub.run = run;
        turnSubs.add(sub);
        if (stopped || ended.signal.aborted) halt(sub, stopped ? 'turn' : 'lead-finished');
        void (async () => {
          let result: AgentResult;
          try {
            for await (const event of run) {
              track(sub, event);
              if (event.type === 'session' && event.sessionId) sub.sessionId = event.sessionId;
              const reading = observeAgent(sub.agent.name, event, sub.model);
              if (reading?.window === 'quota' && reading.name === sub.model) priorRefusal = reading;
              if (
                event.type === 'rate-limit' &&
                (event.limit.status === 'exceeded' || (event.limit.usedPercent ?? 0) >= 100)
              )
                reportedExhaustion = true;
              if (event.type === 'usage') {
                runStats.usage = event.usage;
                if (event.costUsd !== undefined) runStats.costUsd = event.costUsd;
                sub.usage = sub.pastUsage ? addUsage(sub.pastUsage, event.usage) : event.usage;
                if (event.costUsd !== undefined) sub.costUsd = (sub.pastCostUsd ?? 0) + event.costUsd;
                usageChanged();
              }
              if (event.type !== 'done' && event.type !== 'raw' && event.type !== 'stderr') {
                events.push({ type: 'subtask', id: sub.id, agent: sub.agent.name, event });
                await events.room();
              }
            }
            result = await run.result;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            result = { status: 'failed', ok: false, exitCode: null, signal: null, error: message };
          }
          if (result.sessionId) sub.sessionId = result.sessionId;
          if (result.usage) {
            runStats.usage = result.usage;
            sub.usage = sub.pastUsage ? addUsage(sub.pastUsage, result.usage) : result.usage;
          }
          if (result.costUsd !== undefined) {
            runStats.costUsd = result.costUsd;
            sub.costUsd = (sub.pastCostUsd ?? 0) + result.costUsd;
          }
          sub.pastUsage = sub.usage;
          sub.pastCostUsd = sub.costUsd;
          if (result.failure?.kind === 'quota') {
            if (!reportedExhaustion) {
              noteLimit(sub.agent.name, {
                window: 'quota',
                status: 'exceeded',
                resetsAt: result.failure.resetsAt,
                ...(sub.model ? { name: sub.model } : {}),
              });
            }
            sub.quotaHint = await advice();
          } else if (
            result.ok &&
            priorRefusal?.status === 'exceeded' &&
            priorRefusal.usedPercent === undefined &&
            limits.get(refusalKey) === priorRefusal
          ) {
            // A newer observation also supersedes an older copy in the persisted readings.
            noteLimit(sub.agent.name, { window: 'quota', status: 'ok', ...(sub.model ? { name: sub.model } : {}) });
            sub.quotaHint = await advice();
          }
          if (result.failure) lastFailure.set(sub.agent.name, result.failure);
          else if (result.ok) lastFailure.delete(sub.agent.name);
          if (sub.dir && sub.start) {
            const revision = await snapshotTree(sub.dir).catch(() => undefined);
            sub.changes = revision ? await listChanges(sub, revision) : undefined;
            if (sub.checks && revision) sub.checks.revision = revision;
          }
          sub.result = result;
          sub.status = result.status;
          sub.endedAt = Date.now();
          sub.run = undefined;
          if (sub.dir) observe(sub);
          events.push({ type: 'subtask', id: sub.id, agent: sub.agent.name, event: { type: 'done', result } });
          notify(sub);
          usageChanged();
          if (!overBudget && result.failure?.kind === 'budget') {
            overBudget = result.error ?? `The pack reached its budget (${sub.agent.name}).`;
            events.push({ type: 'error', message: overBudget });
            stopAll('budget');
          }
          settle();
        })();
      };

      const start = async (
        agent: CodingAgent,
        prompt: string,
        wanted: unknown,
        extra: TaskOptions,
        quotaHint: QuotaHint | undefined,
        base: string,
        roster: readonly CodingAgent[],
        releaseTurnSlot: () => void,
        signal: AbortSignal,
        release?: () => void,
      ): Promise<string> => {
        if (ended.signal.aborted) throw new Error('The run has ended.');
        const initialBudget = budgetLeft();
        if (overBudget || initialBudget?.spent) throw new PackActionError('budget', overBudget ?? initialBudget!.spent);
        const repo = await repoRoot(base);
        const mode = wanted === 'shared' ? 'shared' : wanted === undefined || wanted === 'worktree' ? 'worktree' : null;
        if (!mode) throw new Error('`mode` is `worktree` or `shared`.');
        if (mode === 'worktree' && !repo)
          throw new Error(
            'The working directory is not a git repository, so there are no worktrees. Use mode `shared`.',
          );

        signal.throwIfAborted();
        const id = `t${nextId++}`;
        // Only inside a repository the lead named, never `/` or the home folder as a whole.
        const readOnly =
          options.readOnlyCommands !== 'ask' &&
          !!repo &&
          repo !== path.parse(repo).root &&
          repo !== projectDirectory(homedir());
        const sub: Sub = {
          id,
          agent,
          prompt,
          ...(quotaHint ? { quotaHint } : {}),
          ...(extra.title ? { title: extra.title } : {}),
          ...(extra.model ? { model: extra.model } : {}),
          ...(extra.effort ? { effort: extra.effort } : {}),
          ...(extra.mcpServers?.length ? { mcpServers: extra.mcpServers } : {}),
          mode,
          ...(effectiveMode !== undefined ? { agentMode: effectiveMode } : {}),
          base,
          cwd: base === leadCwd ? task.cwd : base,
          readOnly,
          status: 'running',
          startedAt: Date.now(),
          ended: Promise.resolve(),
        };
        if (mode === 'worktree' && repo) {
          const relativeCwd = path.relative(repo, base);
          if (relativeCwd === '..' || relativeCwd.startsWith('..' + path.sep) || path.isAbsolute(relativeCwd))
            throw new Error('The working directory is outside the Git worktree.');
          const dir = path.join(
            repo,
            options.worktreeDir ?? path.join('.genaicode', 'worktrees'),
            `${id}-${Date.now().toString(36)}`,
          );
          sub.start = await inRepo(repo, () => addWorktree(repo, dir));
          sub.repo = repo;
          sub.dir = dir;
          sub.state = 'unmerged';
          sub.reviewer = [lead, ...roster].find(
            (candidate) =>
              candidate.name !== agent.name &&
              candidate.runText &&
              findExecutable(candidate.command, task.env) !== null,
          );
          sub.checks = { reviewer: sub.reviewer?.name, command: options.verification?.label };
          sub.cwd = path.join(dir, relativeCwd);
          try {
            mkdirSync(sub.cwd, { recursive: true });
            await options.prepareWorktree?.(dir, repo);
            // The lead finished while the worktree was being set up: nobody would follow the task.
            signal.throwIfAborted();
          } catch (error) {
            await drop(sub);
            throw error;
          }
        }
        const workerLeft = budgetLeft();
        if (overBudget || workerLeft?.spent) {
          await drop(sub);
          throw new PackActionError('budget', overBudget ?? workerLeft!.spent);
        }
        subs.set(id, sub);
        mine.add(sub);
        delegated += 1;
        releaseTurnSlot();
        events.push({ type: 'subtask-start', id, agent: agent.name, prompt, cwd: sub.cwd, mode });
        launchWorker(sub, prompt, roster, undefined, workerLeft?.budget);
        if (release) void sub.ended.then(release, release);
        return JSON.stringify({ id, agent: agent.name, mode, cwd: sub.cwd, ...(quotaHint ? { quotaHint } : {}) });
      };

      const wait = async (args: Record<string, unknown>, context?: McpCallContext): Promise<string> => {
        const ids = Array.isArray(args.ids) && args.ids.length ? args.ids : null;
        // By default: what still runs, and what ended since the lead last heard of it (dismissed shared tasks excluded).
        const chosen = ids
          ? ids.map(find)
          : [...subs.values()].filter((sub) => !sub.dismissed && (sub.status === 'running' || !sub.reported));
        const rawTimeout = args.timeoutSeconds;
        const seconds =
          typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
            ? Math.min(Math.max(rawTimeout, 0), MAX_WAIT_SECONDS)
            : 45;
        const pending = chosen.filter((sub) => sub.status === 'running').map((sub) => sub.ended);
        if (pending.length && seconds > 0) {
          let timer: NodeJS.Timeout | undefined;
          let progressTimer: NodeJS.Timeout | undefined;
          let tick = 0;
          let onAbort: (() => void) | undefined;
          const onEnd = new Promise<void>((resolve) => {
            onAbort = () => resolve();
            ended.signal.addEventListener('abort', onAbort, { once: true });
          });
          if (context?.progress) {
            const progressEveryMs = Math.min(WAIT_PROGRESS_MS, Math.max(50, Math.floor((seconds * 1000) / 3)));
            progressTimer = setInterval(() => {
              const running = chosen.filter((sub) => sub.status === 'running');
              if (!running.length) return;
              const summary = running
                .map((sub) => (sub.last ? `${sub.id}: ${sub.last}` : `${sub.id} (${sub.agent.name})`))
                .join('; ');
              context.progress!(
                ++tick,
                undefined,
                `Waiting on ${running.length} running ${running.length === 1 ? 'task' : 'tasks'}: ${clip(summary, 300)}`,
              );
            }, progressEveryMs);
            progressTimer.unref?.();
          }
          try {
            await Promise.race([
              args.until === 'any' ? Promise.race(pending) : Promise.all(pending),
              new Promise<void>((resolve) => (timer = setTimeout(resolve, seconds * 1000))),
              onEnd,
            ]);
          } finally {
            clearTimeout(timer);
            clearInterval(progressTimer);
            if (onAbort) ended.signal.removeEventListener('abort', onAbort);
          }
        }
        for (const sub of chosen) if (sub.status !== 'running') sub.reported = true;
        return JSON.stringify(
          chosen.map((sub) => waitReport(sub, prompts)),
          null,
          1,
        );
      };

      const worktreeReason = (sub: Sub): PackActionErrorReason =>
        sub.mode !== 'worktree'
          ? 'shared'
          : sub.state === 'merged'
            ? 'merged'
            : sub.state === 'discarded'
              ? 'discarded'
              : 'unavailable';

      // A new revision and its file list go together, wherever it is seen: the list is what Merge
      // locally then takes.
      // What a worktree holds beyond its start, as listed in the panel: the snapshot's files, then
      // what only its index still has (staged, the working copy gone). Undefined when git fails: the
      // panel then says the files could not be listed.
      const listChanges = async (sub: Sub, revision: string): Promise<string[] | undefined> => {
        if (!sub.dir || !sub.start) return undefined;
        try {
          const changes = await worktreeChanges(sub.dir, sub.start, revision);
          sub.fileStats = await worktreeStats(sub.dir, sub.start, revision);
          const staged = await stagedChanges(sub.dir, revision);
          sub.stagedOnly = staged;
          const listed = new Set(changes.map((line) => line.split('\t').slice(1).join('\t')));
          return [...changes, ...staged.filter((line) => !listed.has(line.split('\t').slice(1).join('\t')))];
        } catch {
          sub.fileStats = undefined;
          sub.stagedOnly = undefined;
          return undefined;
        }
      };

      // A new revision and its file list go together, wherever it is seen: the list is what Merge
      // locally then takes. A list that could not be read is read again on the next look.
      const updateRevision = async (sub: Sub, revision?: string) => {
        if (!sub.checks) return;
        if (sub.checks.revision === revision && (sub.changes || !revision)) return;
        sub.changes = revision ? await listChanges(sub, revision) : sub.changes;
        sub.checks.revision = revision;
        notify(sub);
      };

      const refresh = (sub: Sub) =>
        withWorktree(async () => {
          if (!sub.dir || sub.state !== 'unmerged' || sub.closing) return;
          await updateRevision(sub, await snapshotTree(sub.dir).catch(() => undefined));
        });

      const observe = (sub: Sub) => {
        if (observers && sub.dir && !sub.unwatch && (sub.checks?.review || sub.checks?.verify)) {
          sub.unwatch = watchCheckedTree(sub.dir, () => refresh(sub));
          void refresh(sub);
        }
      };

      const check = async (sub: Sub, kind: 'review' | 'verify', context: PackCheckContext = {}) => {
        const { done } = await withWorktree(async () => {
          if (sub.status === 'running') throw new PackActionError('running');
          if (!sub.dir || !sub.repo || !sub.start || !sub.checks || sub.state !== 'unmerged' || sub.closing)
            throw new PackActionError(worktreeReason(sub));
          if (
            sub.checking ||
            (kind === 'verify' && [...subs.values()].some((other) => other.checks?.verify?.status === 'running'))
          )
            throw new PackActionError('checking');
          const reviewer = sub.reviewer;
          const verification = options.verification;
          if (kind === 'review' && !reviewer) throw new PackActionError('reviewer');
          if (kind === 'verify' && !verification) throw new PackActionError('verification');
          if (occupied() >= maxParallel) throw new PackActionError('capacity');
          const root = sub.dir;
          const repo = sub.repo;
          const revision = await snapshotTree(root);
          const patch = kind === 'review' ? await worktreeDiff(sub.dir, sub.start, revision) : Buffer.alloc(0);
          // The files listed are those of the revision checked, which Merge locally then takes.
          // Read every time: staged-only work changes the list without moving the snapshot.
          sub.changes = await listChanges(sub, revision);
          const checks = sub.checks;
          if (occupied() >= maxParallel) throw new PackActionError('capacity');
          const release = options.pool?.take(options.poolChat);
          if (options.pool && !release) throw new PackActionError('capacity');
          const abort = new AbortController();
          const cancel = () => abort.abort();
          context.signal?.addEventListener('abort', cancel, { once: true });
          if (context.signal?.aborted || sub.closing) cancel();
          checks.revision = revision;
          checks[kind] = { revision, status: 'running' };
          const run = async () => {
            try {
              abort.signal.throwIfAborted();
              const report =
                kind === 'review'
                  ? await reviewPatch(reviewer!, patch, task.env, { ...context, signal: abort.signal })
                  : await withSnapshot(repo, revision, async (copy) => {
                      abort.signal.throwIfAborted();
                      const cwd = realpathSync(path.join(copy, path.relative(root, sub.cwd)));
                      if (cwd !== copy && !cwd.startsWith(copy + path.sep))
                        throw new Error('The test directory is outside the recorded Git tree.');
                      return verification!.run(cwd, abort.signal, copy);
                    });
              checks[kind] = {
                revision,
                status: report.ok ? 'completed' : 'failed',
                ...(kind === 'review'
                  ? { passed: report.ok && isPassingVerdict(replyVerdict(report.detail ?? '')) }
                  : {}),
                detail: report.detail && (kind === 'review' ? clipReview(report.detail) : clip(report.detail, 16_000)),
              };
            } catch (error) {
              checks[kind] = {
                revision,
                status: 'failed',
                detail: clip(error instanceof Error ? error.message : String(error)),
              };
            } finally {
              context.signal?.removeEventListener('abort', cancel);
              await refresh(sub);
              sub.checking = undefined;
              notify(sub);
            }
            return checks[kind]!.status === 'failed' ? 'Check failed.' : 'Check complete.';
          };
          const done = run().finally(release);
          sub.checking = { abort, done };
          observe(sub);
          notify(sub);
          return { done };
        });
        return done;
      };

      const merge = (sub: Sub, threeWay = false, expected?: string, checked = false): Promise<string> => {
        return withWorktree(async () => {
          if (sub.checking) throw new PackActionError('checking');
          if (sub.status === 'running')
            throw new PackActionError('running', `${sub.id} is still running. Wait for it first.`);
          if (sub.mode !== 'worktree')
            throw new PackActionError('shared', `${sub.id} ran in the shared directory: there is nothing to merge.`);
          if (sub.state !== 'unmerged' || !sub.dir || !sub.start || !sub.repo)
            throw new PackActionError(worktreeReason(sub), `${sub.id} is already ${sub.state}.`);
          const tree = await snapshotTree(sub.dir);
          const checks = sub.checks;
          await updateRevision(sub, tree);
          if (checked && (expected !== tree || !checkedForMerge(checks))) throw new PackActionError('stale');
          if (sub.inspected || checks?.review || checks?.verify || expected) {
            if (
              expected
                ? expected !== tree
                : (sub.inspected && sub.inspected !== tree) ||
                  [checks?.review, checks?.verify].some((result) => result && result.revision !== tree)
            )
              throw new PackActionError('stale');
          }
          // Only report a complete merge if the patch carries the worktree and index changes.
          if (!(await patchCoversWorktree(sub.dir, sub.start, tree)))
            throw new PackActionError(
              'changed',
              `${sub.id}'s worktree has commits or staged work its diff does not show. Nothing was merged or removed.`,
            );
          const patch = await worktreeDiff(sub.dir, sub.start, tree);
          sub.changes = await worktreeChanges(sub.dir, sub.start, tree);
          const paths = (sub.changes ?? []).map((line) => line.split('\t').slice(1).join('\t'));
          const repo = sub.repo;
          const leadPaths = paths.map((file) => path.relative(leadCwd, path.join(repo, file)));
          if (patch.length) {
            const applied = await inRepo(sub.repo, () => applyPatch(sub.repo!, patch, threeWay));
            if (!applied.ok) {
              if (!applied.conflicts)
                throw new PackActionError(
                  'conflict',
                  `The changes of ${sub.id} do not apply cleanly, nothing was changed:\n${clip(applied.error)}\n` +
                    'Call merge again with threeWay: true to merge what fits and get conflict markers in the rest, or apply the diff by hand.',
                );
              sub.state = 'merged';
              retain(sub);
              events.push({ type: 'subtask-update', id: sub.id, agent: sub.agent.name, state: 'merged', paths });
              events.push({ type: 'file-change', paths: leadPaths, mergedTask: sub.id });
              return `Merged ${sub.id} with conflicts. Resolve the conflict markers in:\n${clip(applied.error)}`;
            }
          }
          sub.state = 'merged';
          retain(sub);
          events.push({ type: 'subtask-update', id: sub.id, agent: sub.agent.name, state: 'merged', paths });
          if (paths.length) events.push({ type: 'file-change', paths: leadPaths, mergedTask: sub.id });
          return paths.length ? `Merged ${sub.id}:\n${(sub.changes ?? []).join('\n')}` : `${sub.id} changed nothing.`;
        });
      };

      const continueTask = async (
        sub: Sub,
        text: string,
        from: PackSteer['from'],
        context?: McpCallContext,
      ): Promise<string> => {
        if (ended.signal.aborted || sub.closing)
          throw new PackActionError('not-running', 'The turn has ended; start a new prompt to continue.');
        if (!sub.agent.capabilities.resume)
          throw new PackActionError(
            'cannot-resume',
            `${sub.agent.name} cannot resume a finished session. Delegate a new task instead.`,
          );
        if (!sub.sessionId)
          throw new PackActionError(
            'cannot-resume',
            `${sub.id} (${sub.agent.name}) has no session id to resume. Delegate a new task instead.`,
          );
        if (findExecutable(sub.agent.command, task.env) === null)
          throw new Error(`${sub.agent.name} is not installed.`);
        if (sub.continuing) throw new PackActionError('checking', `${sub.id} is already resuming.`);
        if (occupied() >= maxParallel) throw new PackActionError('capacity');
        sub.continuing = true;
        starting += 1;
        const setup = (async () => {
          const roster = await rosterAt(sub.base);
          const signal = callSignal(context);
          const release = await acquireWorker(signal, context);
          try {
            return await withWorktree(async () => {
              signal.throwIfAborted();
              if (ended.signal.aborted || sub.closing)
                throw new PackActionError('not-running', 'The turn has ended; start a new prompt to continue.');
              if (sub.status === 'running') throw new PackActionError('running', `${sub.id} is already running.`);
              if (sub.checking) throw new PackActionError('checking');
              if (sub.dismissed) throw new PackActionError('discarded', `${sub.id} was already dismissed.`);
              if (sub.mode === 'worktree' && (sub.state !== 'unmerged' || !sub.dir))
                throw new PackActionError(
                  worktreeReason(sub),
                  `${sub.id} is already ${sub.state ?? 'unavailable'}; its worktree is gone.`,
                );
              const running = occupied() - 1;
              if (running >= maxParallel)
                throw new PackActionError(
                  'capacity',
                  `${running} tasks are running already (the most allowed). Wait for one to finish.`,
                );
              const left = budgetLeft();
              if (overBudget || left?.spent) throw new PackActionError('budget', overBudget ?? left!.spent);
              const record: PackSteer = { text, from, at: Date.now(), delivery: 'delivered' };
              sub.steers = [...(sub.steers ?? []), record];
              sub.status = 'running';
              sub.endedAt = undefined;
              sub.stoppedBy = undefined;
              sub.result = undefined;
              sub.recoveredReply = undefined;
              sub.last = undefined;
              sub.tool = undefined;
              sub.reported = false;
              sub.inspected = undefined;
              sub.unwatch?.();
              sub.unwatch = undefined;
              if (sub.checks) sub.checks = { reviewer: sub.checks.reviewer, command: sub.checks.command };
              sub.changes = undefined;
              sub.fileStats = undefined;
              sub.stagedOnly = undefined;
              if (sub.reply) sub.reply.open = false;
              const newToTurn = !mine.has(sub);
              mine.add(sub);
              if (newToTurn)
                events.push({
                  type: 'subtask-start',
                  id: sub.id,
                  agent: sub.agent.name,
                  prompt: sub.prompt,
                  cwd: sub.cwd,
                  mode: sub.mode,
                });
              launchWorker(sub, text, roster, sub.sessionId, left?.budget);
              if (release) void sub.ended.then(release, release);
              notify(sub);
              return `Continued ${sub.id} in its existing session. Call wait to follow it.`;
            });
          } catch (error) {
            release?.();
            throw error;
          }
        })().finally(() => {
          sub.continuing = false;
          starting -= 1;
          settingUp.delete(setup);
        });
        settingUp.add(setup);
        return setup;
      };

      const steer = async (sub: Sub, text: unknown, from: PackSteer['from'], context?: McpCallContext) => {
        if (typeof text !== 'string' || !text.trim()) throw new PackActionError('input', '`text` is required.');
        if (sub.status !== 'running' || !sub.run) return continueTask(sub, text, from, context);
        if (!sub.run.steer)
          throw new PackActionError(
            'cannot-steer',
            sub.agent.capabilities.resume
              ? `${sub.agent.name} cannot take input while it runs. Wait for it to finish and call steer again to continue its session, or stop it.`
              : `${sub.agent.name} cannot take input while it runs. Stop it and delegate again.`,
          );
        const record: PackSteer = { text, from, at: Date.now(), delivery: 'sending' };
        sub.steers = [...(sub.steers ?? []), record];
        notify(sub);
        const settle = (delivery: PackSteer['delivery']) => {
          record.delivery = delivery;
          if (delivery === 'delivered') steerTakenIn.set(record, sub.reply?.seq ?? 0);
          record.settledAt = Date.now();
          notify(sub);
        };
        let receipt: unknown;
        try {
          receipt = await sub.run.steer(text);
        } catch (error) {
          settle('dropped');
          throw error;
        }
        settle(receipt === 'taken' ? 'delivered' : 'sent');
        return receipt === 'taken' ? `${sub.id} took the input.` : `Sent to ${sub.id}.`;
      };

      const stop = async (sub: Sub, cause: PackStopCause) => {
        if (sub.status !== 'running') return `${sub.id} already ended (${sub.status}).`;
        halt(sub, cause);
        await sub.ended;
        return `Stopped ${sub.id}.`;
      };

      const diff = (sub: Sub, expected?: string, file?: string) =>
        withWorktree(async () => {
          if (file) {
            const root = sub.dir ?? sub.recoveryDir;
            if (!root || !sub.start) throw new PackActionError(worktreeReason(sub));
            const revision = sub.dir ? await snapshotTree(root) : sub.checks?.revision;
            if (sub.dir) await updateRevision(sub, revision);
            if (!revision || (expected && revision !== expected)) throw new PackActionError('stale');
            return (
              clip((await worktreeDiff(root, sub.start, revision, file)).toString('utf8'), MAX_DIFF) ||
              'No working-copy patch for this file.'
            );
          }
          if (!sub.dir || !sub.start)
            throw new PackActionError(worktreeReason(sub), `${sub.id} has no worktree (${sub.state ?? 'shared'}).`);
          const tree = await snapshotTree(sub.dir);
          await updateRevision(sub, tree);
          // What the diff shows is what the task's files say: an edit made after the task ended shows
          // up, also when the diff asked for is stale (the detail then reads the newer one); work only
          // the index still holds stays listed.
          const listed = await listChanges(sub, tree);
          sub.changes = listed;
          notify(sub);
          if (expected && expected !== tree) throw new PackActionError('stale');
          const patch = await worktreeDiff(sub.dir, sub.start, tree);
          sub.inspected = tree;
          const text = patch.toString('utf8');
          // Work only the index holds is in no patch: say where it is, and what Discard would do to it.
          if (!listed && !text)
            return "No changes in the working copy. Whether its index holds staged work could not be checked: don't discard it before looking.";
          if (sub.stagedOnly?.length) {
            const paths = sub.stagedOnly.map((line) => line.slice(line.indexOf('\t') + 1));
            return (
              (text ? clip(text, MAX_DIFF) + '\n\n' : 'No changes in the working copy. ') +
              "Staged in the worktree's index only: " +
              paths.join(', ') +
              '. Merge locally refuses until these versions are restored or unstaged.'
            );
          }
          return clip(text, MAX_DIFF) || 'No changes.';
        });

      const discard = (sub: Sub, empty?: boolean) =>
        withWorktree(async () => {
          if (sub.checking) throw new PackActionError('checking');
          if (sub.status === 'running')
            throw new PackActionError('running', `${sub.id} is still running. Stop it first.`);
          if (sub.mode === 'shared') {
            if (sub.dismissed) throw new PackActionError('discarded', `${sub.id} was already dismissed.`);
            sub.dismissed = true;
            sub.reported = true;
            events.push({ type: 'subtask-update', id: sub.id, agent: sub.agent.name, state: 'discarded' });
            notify(sub);
            return `Dismissed ${sub.id}.`;
          }
          if (sub.state !== 'unmerged')
            throw new PackActionError(
              worktreeReason(sub),
              `${sub.id} is ${sub.state ?? 'a shared task'}: nothing to discard.`,
            );
          // Discarded as unchanged only while the worktree holds nothing beyond its start (its snapshot,
          // its index and its HEAD); otherwise list what the snapshot and the worktree's own index show
          // (staged work counts once the file is gone).
          const tree = empty && sub.dir && sub.start ? await snapshotTree(sub.dir) : undefined;
          if (tree && sub.dir && sub.start && !(await patchCoversWorktree(sub.dir, sub.start, tree, { empty: true }))) {
            await updateRevision(sub, tree);
            sub.changes = await listChanges(sub, tree);
            notify(sub);
            throw new PackActionError('changed', `${sub.id}'s worktree has changes now. Nothing was discarded.`);
          }
          sub.state = 'discarded';
          retain(sub);
          events.push({ type: 'subtask-update', id: sub.id, agent: sub.agent.name, state: 'discarded' });
          return `Discarded ${sub.id}.`;
        });

      const tools: McpTool[] = [
        ...(options.sessionProposalTool ? [options.sessionProposalTool] : []),
        {
          name: 'agents',
          description:
            'List this project’s workers, their quota readings, capabilities (`steer` while running, `resume` to continue a finished task) and fresh exhaustion hints. Pass the actual task requirements to check alternatives. The named worker is never replaced automatically.',
          inputSchema: {
            type: 'object',
            properties: {
              cwd: { type: 'string' },
              model: { type: 'string' },
              effort: { type: 'string' },
              mcpServers: { type: 'array', items: { type: 'string' } },
            },
          },
          call: async (args) => {
            const names = args.mcpServers ?? [];
            if (!Array.isArray(names) || names.some((name) => typeof name !== 'string'))
              throw new Error('`mcpServers` is a list of server names.');
            const available = new Set((await shareable).map((server) => server.name));
            if (names.length && names.some((name) => !available.has(name)))
              throw new Error('Requested MCP server is not shareable.');
            if (
              (args.model !== undefined && typeof args.model !== 'string') ||
              (args.effort !== undefined && typeof args.effort !== 'string')
            )
              throw new Error('Model and effort must be names.');
            return JSON.stringify(
              await describeMembers(await rosterAt(directory(args.cwd)), task.env, {
                model: args.model,
                effort: args.effort,
                mcp: names.length > 0,
              }),
              null,
              1,
            );
          },
        },
        {
          name: 'delegate',
          description:
            'Start a task on another coding agent and return its id at once. The agent sees only `prompt`. Mode `worktree` (default) gives it its own copy of the current files, to merge later; `shared` runs it in your directory (for read-only work such as reviews). Prefer `steer` to continue a finished task in its existing session and worktree instead of delegating a new task; new delegations are capped per turn.',
          inputSchema: {
            type: 'object',
            properties: {
              agent: {
                type: 'string',
                description:
                  'The originally requested worker, from `agents`. Genaicode asks before assigning a quota substitute.',
              },
              title: {
                type: 'string',
                description: 'A short name for the task card, a few words (e.g. "Visual uplift of the game").',
              },
              prompt: { type: 'string', description: 'The complete task, with all the context the agent needs.' },
              model: {
                type: 'string',
                description:
                  "Model for this task, in the agent's own naming, when the person asked for one. Leave out for the agent's default.",
              },
              effort: { type: 'string', description: 'Reasoning effort, one of the values `agents` lists for it.' },
              mcpServers: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Names of your MCP servers the task needs (listed in your briefing): the agent gets them too, with your access.',
              },
              mode: { type: 'string', enum: ['worktree', 'shared'] },
              cwd: {
                type: 'string',
                description: 'Directory to work in, when not yours: absolute, or relative to yours.',
              },
            },
            required: ['agent', 'prompt'],
          },
          call: delegate,
        },
        {
          name: 'wait',
          description:
            'Wait for delegated tasks and report them: status, final message (or latest activity), error, changed files. Full task prompts are included only the first time a task is reported; later calls return a short title instead. Returns when the tasks finished or after timeoutSeconds (default 45, capped at 240 to stay under MCP client idle timeouts); call again while any is `running`.',
          inputSchema: {
            type: 'object',
            properties: {
              ids: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Tasks to wait for. Default: every running task, and those that ended since the last wait.',
              },
              until: {
                type: 'string',
                enum: ['all', 'any'],
                description: 'Return when all of them finished (default) or as soon as one did.',
              },
              timeoutSeconds: {
                type: 'number',
                description: `0 reports without waiting. Default 45; capped at ${MAX_WAIT_SECONDS} seconds to stay under MCP client idle timeouts.`,
              },
            },
          },
          call: wait,
        },
        {
          name: 'steer',
          description:
            'Send more input to a task. While the task is running, steers it mid-turn where supported (`steer` in `agents`). On a finished task whose worktree is still open (or a shared task that has not been dismissed), resumes its session in the same worktree/cwd (`resume` in `agents`), keeping the same task id and putting it back to `running`; call `wait` for the result.',
          inputSchema: {
            type: 'object',
            properties: { id: { type: 'string' }, text: { type: 'string' } },
            required: ['id', 'text'],
          },
          call: (args, context) => {
            const sub = find(args.id);
            if (effectiveMode === 'plan' && sub.agentMode !== 'plan')
              throw new Error(`Cannot steer ${sub.id} while in Plan mode: it started outside Plan mode.`);
            return steer(sub, args.text, 'lead', context);
          },
        },
        {
          name: 'stop',
          description: 'Stop a running task. What it changed so far stays in its worktree.',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
          call: (args) => stop(find(args.id), 'lead'),
        },
        {
          name: 'diff',
          description: 'The changes a worktree task made, as a unified diff.',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
          call: (args) => diff(find(args.id)),
        },
        {
          name: 'review',
          description:
            'Have another installed agent review the complete patch of a finished worktree task, read-only. Returns its findings, also available on the task card.',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
          async call(args) {
            const sub = find(args.id);
            const left = budgetLeft();
            if (left?.spent) throw new PackActionError('budget', left.spent);
            if (reviewBudgetReserved) throw new PackActionError('budget-busy');
            reviewBudgetReserved = !!left?.budget;
            try {
              await check(sub, 'review', {
                signal: leadReviews.signal,
                budget: left?.budget,
                onReviewUsage(usage, cost) {
                  if (usage) reviewUsage = addUsage(reviewUsage ?? {}, usage);
                  if (cost !== undefined) reviewCost = (reviewCost ?? 0) + cost;
                  usageChanged();
                },
              });
            } finally {
              reviewBudgetReserved = false;
            }
            return JSON.stringify(sub.checks);
          },
        },
        {
          name: 'merge',
          description:
            "Apply a finished worktree task's changes to your directory and keep its worktree for recovery. All or nothing, unless threeWay is true: then what fits is merged and the rest gets conflict markers for you to resolve.",
          inputSchema: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              threeWay: { type: 'boolean' },
              revision: {
                type: 'string',
                description: 'Current tree from the task report, when deliberately merging with outdated results.',
              },
            },
            required: ['id'],
          },
          call: (args) => {
            if (effectiveMode === 'plan') throw new Error('Cannot merge changes while in Plan mode.');
            return merge(
              find(args.id),
              args.threeWay === true,
              typeof args.revision === 'string' ? args.revision : undefined,
            );
          },
        },
        {
          name: 'discard',
          description:
            'Discard a finished worktree task and keep its worktree for recovery, or dismiss a finished shared task from the task list.',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
          call: (args) => {
            if (effectiveMode === 'plan') throw new Error('Cannot discard changes while in Plan mode.');
            return discard(find(args.id));
          },
        },
      ];

      const failed = (error: string, failure?: AgentFailure): AgentResult => ({
        status: 'failed',
        ok: false,
        exitCode: null,
        signal: null,
        error,
        ...(failure ? { failure } : {}),
      });

      const result = (async (): Promise<AgentResult> => {
        if (recovered) {
          ended.abort();
          return { status: 'completed', ok: true, exitCode: 0, signal: null };
        }
        if (!lead.capabilities.mcp) return failed(`${lead.name} cannot attach MCP servers, so it cannot lead a pack.`);
        const refusedMode = unsupportedMode(lead.name, lead.capabilities, task);
        if (refusedMode) return failed(refusedMode);
        const leadBudget = budgetLeft();
        if (leadBudget?.spent) return failed(leadBudget.spent, { kind: 'budget' });
        const server = await startLocalMcpServer({ name: 'pack', tools });
        let own: AgentResult;
        try {
          // The first run carries the briefing after the person's words, tagged as genaicode's, so
          // titles and previews come from those words; a resumed session has it already.
          const roster = task.resume ? [] : await describeMembers(await rosterAt(leadCwd), task.env);
          const passable = (await shareable).map((server) => server.name);
          const brief = task.resume
            ? ''
            : options.brief
              ? options.brief(roster, passable)
              : defaultBrief(roster, options.operatorMerge, passable);
          const run = startRun(lead, {
            ...task,
            prompt: brief ? withBriefing(task.prompt, brief) : task.prompt,
            budget: leadBudget?.budget,
            mcpServers: [...(task.mcpServers ?? []), server.mcpServer],
          });
          leadRun = run;
          if (stopped) run.abort();
          let done: AgentResult | undefined;
          for await (const event of run) {
            if (event.type === 'done') done = event.result;
            else if (event.type === 'usage') {
              leadUsage = event.usage;
              if (event.costUsd !== undefined) leadCost = event.costUsd;
              usageChanged();
            } else {
              if (event.type === 'error' && overBudget) continue;
              if (event.type === 'session' && event.mode) effectiveMode = event.mode;
              observeAgent(lead.name, event, task.model);
              events.push(event);
              await events.room();
            }
          }
          own = done ?? (await run.result);
          const sessionId = own.sessionId ?? task.resume;
          if (sessionId && prompts.size) reportedPrompts.set(sessionId, prompts);
          if (own.usage) leadUsage = own.usage;
          if (own.costUsd !== undefined) leadCost = own.costUsd;
          // A lead that reports usage only at the end can still take the pack over its budget.
          if (own.usage || own.costUsd !== undefined) usageChanged();
          if (!overBudget && own.failure?.kind === 'budget') {
            overBudget = own.error ?? 'The pack reached its budget.';
            stopAll('budget');
          }
        } finally {
          // The lead is gone: nobody is left to wait for, merge or steer what still runs.
          ended.abort();
          leadReviews.abort();
          // A delegation still setting up sees the run ended and removes its worktree.
          await Promise.allSettled([...settingUp]);
          for (const sub of turnSubs) halt(sub, stopped ? 'turn' : 'lead-finished');
          await Promise.all([...turnSubs].map((sub) => sub.ended));
          await server.close();
        }
        const sum = total();
        return {
          ...(overBudget
            ? { ...failed(overBudget, { kind: 'budget' }), sessionId: own.sessionId, text: own.text }
            : own),
          ...sum,
        };
      })();
      const settled = result
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          events.push({ type: 'error', message });
          return failed(message);
        })
        .then((final) => {
          events.push({ type: 'done', result: final });
          events.close();
          return final;
        });
      return {
        result: settled,
        pack: {
          lead: lead.name,
          maxParallel,
          task(id) {
            const sub = subs.get(id);
            return sub && mine.has(sub) ? report(sub) : undefined;
          },
          onTaskChange(listener) {
            const scoped = (sub: Sub) => {
              if (mine.has(sub)) listener(sub.id);
            };
            listeners.add(scoped);
            observers++;
            if (observers === 1) for (const sub of mine) observe(sub);
            return () => {
              if (!listeners.delete(scoped)) return;
              if (--observers === 0)
                for (const sub of mine) {
                  sub.unwatch?.();
                  sub.unwatch = undefined;
                }
            };
          },
          async act(id, action, context) {
            const sub = find(id);
            if (!mine.has(sub)) throw new PackActionError('missing', `Task ${id} belongs to another turn.`);
            switch (action.type) {
              case 'steer':
                return steer(sub, action.text, 'user');
              case 'stop':
                return stop(sub, 'user');
              case 'diff':
                return diff(sub, action.revision, action.path);
              case 'review':
              case 'verify':
                return check(sub, action.type, context);
              case 'merge':
                return merge(sub, false, action.revision, action.checked);
              case 'discard':
                return discard(sub, action.empty);
              case 'restore':
                return withWorktree(async () => {
                  if (
                    sub.closing ||
                    sub.state !== 'discarded' ||
                    !sub.recoveryDir ||
                    (await repoRoot(sub.recoveryDir)) !== sub.recoveryDir
                  )
                    throw new PackActionError('unavailable');
                  sub.dir = sub.recoveryDir;
                  sub.recoveryDir = undefined;
                  sub.state = 'unmerged';
                  const revision = await snapshotTree(sub.dir).catch(() => undefined);
                  if (sub.checks) sub.checks.revision = revision;
                  sub.changes = revision ? await listChanges(sub, revision) : undefined;
                  observe(sub);
                  notify(sub);
                  return `Restored ${sub.id}.`;
                });
            }
          },
        },
        abort() {
          stopped = true;
          stopAll('turn');
        },
        ...(lead.capabilities.steer
          ? {
              steer: (text: string) =>
                leadRun?.steer ? leadRun.steer(text) : Promise.reject(new Error('The agent cannot take input now.')),
            }
          : {}),
        [Symbol.asyncIterator]: () => events.iterate(),
      };
    },
  };
  return team;
}
