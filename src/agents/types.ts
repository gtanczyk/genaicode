import type { TokenUsage } from '../core/types.js';
import type { PackControls } from './pack.js';
import type { ProgressStep } from './progress.js';
import type { SessionSource } from './sessions/types.js';

/**
 * One unit of work handed to a coding agent: a prompt and the directory it may edit.
 *
 * The agent runs as a child process with the caller's `env`. GenAIcode does not pick a
 * model or retry it; those stay application decisions. `permissions` selects the agent's own
 * approval and sandbox options; without it each driver keeps its documented defaults.
 */
export interface AgentTask {
  prompt: string;
  /** Working directory the agent runs in (and edits). Must exist. */
  cwd: string;
  /** Model id passed to the agent CLI. Omit to keep the tool's own default. */
  model?: string;
  /** Reasoning effort, in the agent's own vocabulary (see `capabilities.effort`). */
  effort?: string;
  /**
   * Collaboration / planning mode (`capabilities.plan`): `'plan'` asks the agent to research,
   * clarify and produce a plan without editing files; `'default'` leaves Plan mode on a resumed
   * session. Omitted keeps the driver's default (or the resumed session's mode).
   */
  mode?: AgentMode;
  /** Upper bound on agent turns / model steps, where the agent supports one. */
  maxTurns?: number;
  /** Child environment. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Kill the agent after this many milliseconds. No timeout by default. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Continue an earlier agent session instead of starting a new one: the `sessionId` of a
   * previous result (`capabilities.resume`). The agent keeps its own history of that session.
   */
  resume?: string;
  /**
   * Codex thread behavior. A temporary turn writes no thread to disk and returns no session
   * id. An explicit resume uses the saved thread. Live agents can put a review worker's
   * thread in the activity archive after each turn and reopen it for the next request.
   * Omitted uses the driver's normal history settings.
   */
  threadHistory?: 'temporary' | 'archive';
  /** Extra CLI arguments, inserted before the prompt. */
  extraArgs?: readonly string[];
  /** MCP servers to attach for this task (`capabilities.mcp`). */
  mcpServers?: readonly McpServer[];
  /**
   * Answer the agent's permission prompts (`capabilities.approvals`). Without it every
   * request is declined, and so is a request whose handler throws.
   *
   * `signal` aborts when the answer is no longer wanted: the agent withdrew the request,
   * its turn ended, the process exited or the task was stopped. Close the question then;
   * whatever the handler returns afterwards counts as `deny`. Every genaicode driver passes
   * `signal`; it is optional only so that custom drivers written for 2.x keep compiling.
   */
  onApproval?: ApprovalHandler;
  /**
   * Answer the agent's questions to the person (`capabilities.questions`): requests of
   * `kind: 'question'`, which never reach `onApproval` and which `auto-approve` cannot answer.
   * Without it they are declined, and the agent goes on without an answer. Claude Code asks
   * through its permission prompts, so it also needs `onApproval` or `permissions.approval`.
   */
  onQuestion?: QuestionHandler;
  /**
   * Approval and sandbox policy, translated by the driver into the agent's own options
   * (`capabilities.permissions` lists what it supports). An omitted field keeps the driver's
   * default. A value or combination the agent cannot honor fails the run with an error
   * instead of starting it in another mode. `'yolo'` is `{ approval: 'auto-approve',
   * sandbox: 'unrestricted' }`.
   */
  permissions?: AgentPermissions | 'yolo';
  /**
   * Token and cost caps for this run. Past `warnAt` of a cap the run emits `budget-warning`;
   * past the cap itself genaicode stops the agent and the run fails with a budget error.
   * Checked against the agent's usage reports (`capabilities.usage`), so an agent that reports
   * usage only at the end can overshoot. Drivers with a native cap pass it on as well.
   */
  budget?: AgentBudget;
}

export interface AgentBudget {
  /** Most tokens the run may use: `totalTokens`, else input + output. */
  maxTokens?: number;
  /** Most US dollars the run may cost, as the agent reports it. */
  maxCostUsd?: number;
  /** Fraction of a cap at which `budget-warning` fires. Default 0.8. */
  warnAt?: number;
}

/**
 * A plan or account limit the agent reported (Claude's subscription windows, Codex rate
 * limits), or an error that said a quota ran out.
 */
export interface RateLimit {
  /** Which limit: `5h`, `7d`, `7d-opus`, `overage`..., or `quota` when only an error said so. */
  window: string;
  /** `warning`: the vendor flagged it, or 80% or more is used. `exceeded`: requests are refused. */
  status: 'ok' | 'warning' | 'exceeded';
  /** Share of the limit used, 0-100. */
  usedPercent?: number;
  /** When the limit resets, in epoch milliseconds. */
  resetsAt?: number;
  /** The vendor's name for the limit, when it gave one (e.g. a per-model Codex limit). */
  name?: string;
}

/** A run crossed `warnAt` of one of its `AgentTask.budget` caps. */
export interface BudgetWarning {
  kind: 'tokens' | 'cost';
  used: number;
  limit: number;
}

/**
 * - `ask`: permission prompts go to `task.onApproval`, which is then required.
 * - `auto-approve`: every prompt is approved without asking, for exactly the scope the agent
 *   asked for. Where genaicode sees the prompt, it still emits `approval-request` and
 *   `approval-resolved` (with `automatic: true`); agents that approve on their own report nothing.
 * - `deny`: nothing that needs a prompt runs; `onApproval` is not called.
 */
export type ApprovalPolicy = 'ask' | 'auto-approve' | 'deny';

/**
 * - `workspace-write`: the agent's sandbox limits writes to `cwd` (network rules are the vendor's).
 * - `read-only`: the agent's read-only mode; nothing is written.
 * - `unrestricted`: no sandbox, even when the agent's own settings enable one.
 *
 * The sandbox bounds approvals too: `ask` and `auto-approve` never grant a step outside it.
 */
export type SandboxPolicy = 'workspace-write' | 'read-only' | 'unrestricted';

export interface AgentPermissions {
  approval?: ApprovalPolicy;
  sandbox?: SandboxPolicy;
}

/**
 * How the agent approaches a task (`AgentTask.mode`, `capabilities.plan`).
 * - `default`: normal editing/execution behavior (and leaves Plan mode on a resumed session).
 * - `plan`: research, ask clarifying questions and propose a plan without editing files.
 */
export type AgentMode = 'default' | 'plan';

export type ApprovalHandler = (
  request: ApprovalRequest,
  signal?: AbortSignal,
) => ApprovalDecision | Promise<ApprovalDecision>;

/**
 * Answers an agent's question (`request.kind === 'question'`, `request.questions`). Undefined
 * declines to answer. `signal` aborts when the agent withdraws the question or its turn ends.
 */
export type QuestionHandler = (
  request: ApprovalRequest,
  signal?: AbortSignal,
) => QuestionAnswers | undefined | Promise<QuestionAnswers | undefined>;

/** An MCP server the agent should connect to. `name` must match /^[A-Za-z0-9_-]+$/. */
export type McpServer = (
  | { name: string; url: string; headers?: Readonly<Record<string, string>> }
  | {
      name: string;
      command: string;
      args?: readonly string[];
      env?: Readonly<Record<string, string>>;
    }
) & {
  /**
   * How long the agent waits for one tool call, in seconds, where it can be told (Codex's
   * `tool_timeout_sec`, Copilot's and Gemini's `timeout` in ms). For tools that wait for a
   * person, like `ask_user`.
   */
  toolTimeoutSec?: number;
  /**
   * A server of genaicode's own whose tools only reach the person (`ask_user`, `report_progress`): agents that ask
   * before an MCP tool call run its tools without asking (Codex, Antigravity, Muse live, Copilot,
   * Gemini).
   */
  trusted?: boolean;
};

/**
 * Something an agent published for the user to look at (`publish_artifact`): a page, an image,
 * a document. The content stays in the `ArtifactStore`; this is what travels in session state.
 */
export interface Artifact {
  /** Unguessable, and the address of the content. Stays the same when the artifact is published again. */
  id: string;
  /** The agent's own name for it. Publishing the same name again replaces the content. */
  name: string;
  title: string;
  /** How to show it: `html` and `text` in a sandboxed frame, `image`, `audio` and `video` as media, `file` as a download. */
  kind: 'html' | 'image' | 'audio' | 'video' | 'text' | 'file';
  /** Chosen by genaicode from the file extension or format, never taken from the agent. */
  mimeType: string;
  bytes: number;
  /** 1 on the first publish, one more each time the content is replaced. */
  version: number;
  /** The source file, relative to the working directory, when it was published from a file. */
  path?: string;
}

export interface ApprovalRequest {
  id: string;
  /** The delegated task that asked, when the request comes through a pack. */
  subtaskId?: string;
  /**
   * `command`: run a shell command; `file-change`: apply edits; `question`: the agent asks the
   * person to choose (`questions`, answered by `task.onQuestion`); `other`: anything else.
   */
  kind: 'command' | 'file-change' | 'question' | 'other';
  /** Human-readable summary (the command, the paths, or the vendor's reason). */
  summary?: string;
  /** The vendor's request payload, unchanged: the full command, tool arguments or permissions. */
  detail?: unknown;
  /**
   * What `approve` grants. `once` (also when absent): this one invocation. `turn`: the
   * permissions in `detail`, until the agent's current turn ends.
   */
  scope?: ApprovalScope;
  /**
   * `kind: 'question'`: what the agent asks (Claude Code's `AskUserQuestion`, Codex's
   * `request_user_input`). `task.onQuestion` answers these; `onApproval` and `auto-approve` do not.
   */
  questions?: AgentQuestion[];
}

/** One question of an agent, with the choices it offers. */
export interface AgentQuestion {
  /** The key of this question in `QuestionAnswers`. */
  id: string;
  question: string;
  /** A short label for the question (a chip or tab title). */
  header?: string;
  options: AgentQuestionOption[];
  /** Several options may be chosen. */
  multiple?: boolean;
  /** The person may type an answer of their own instead of, or beside, the options. */
  freeText?: boolean;
  /** The answer is a secret: show it masked, keep it out of the transcript. */
  secret?: boolean;
}

export interface AgentQuestionOption {
  label: string;
  description?: string;
}

/** The chosen option labels, or the typed text, per question id. A question left out was not answered. */
export type QuestionAnswers = Record<string, string[]>;

export type ApprovalScope = 'once' | 'turn';

export type ApprovalDecision = 'approve' | 'deny';

/**
 * Agent-neutral event IR for a running task.
 *
 * Drivers map each vendor's JSON event stream onto these. Unknown vendor events
 * are dropped; non-JSON stdout lines arrive as `raw`.
 */
export type AgentEvent =
  /** `model` present but undefined: the agent cannot name the one model it ran (several answered). */
  | { type: 'session'; sessionId: string; model?: string | undefined; mode?: AgentMode }
  | { type: 'text-delta'; text: string }
  | { type: 'message'; text: string }
  | { type: 'tool-start'; id?: string; name: string; input?: unknown }
  | { type: 'tool-end'; id?: string; name?: string; isError?: boolean; output?: string }
  /** Brief progress status and/or plan checklist reported natively by a driver. */
  | { type: 'progress'; message: string; plan?: ProgressStep[] }
  /**
   * `diff`: what changed, as a unified patch, when the agent says. `toolId`: the tool call making the
   * change, when it is announced as the call starts: the change did not happen if that call fails.
   */
  | { type: 'file-change'; paths: string[]; mergedTask?: string; diff?: string; toolId?: string }
  | { type: 'approval-request'; request: ApprovalRequest }
  /** `automatic`: decided by `permissions.approval`, without asking anyone. */
  | {
      type: 'approval-resolved';
      id: string;
      decision: ApprovalDecision;
      automatic?: boolean;
      /** The answers to a question, without those of `secret` questions. */
      answers?: QuestionAnswers;
    }
  | { type: 'usage'; usage: TokenUsage; costUsd?: number }
  | { type: 'rate-limit'; limit: RateLimit }
  | { type: 'budget-warning'; warning: BudgetWarning }
  /** `withFallback()` moved the task from `from` to `to` after `failure`. */
  | { type: 'failover'; from: string; to: string; failure: AgentFailure }
  /** `pack()`: the lead handed `prompt` to another agent. `cwd` is where that agent works. */
  | { type: 'subtask-start'; id: string; agent: string; prompt: string; cwd: string; mode: 'worktree' | 'shared' }
  /** `pack()`: an event of a delegated task. Its `done` event ends the task. */
  | { type: 'subtask'; id: string; agent: string; event: AgentEvent }
  /** `pack()`: a delegated task's changes were merged into the working directory, or dropped. */
  | { type: 'subtask-update'; id: string; agent: string; state: 'merged' | 'discarded'; paths?: string[] }
  | { type: 'error'; message: string }
  | { type: 'stderr'; text: string }
  | { type: 'raw'; line: string }
  | { type: 'done'; result: AgentResult };

export type AgentStatus = 'completed' | 'failed' | 'aborted' | 'timeout';

export interface AgentResult {
  status: AgentStatus;
  /** `status === 'completed'`: the process exited 0 and the agent reported no failure. */
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  sessionId?: string;
  /** The agent's final message, when it reported one. */
  text?: string;
  usage?: TokenUsage;
  costUsd?: number;
  /** Why the task did not complete. */
  error?: string;
  /** What kind of failure this was, when the driver could tell. Absent for an ordinary `failed`. */
  failure?: AgentFailure;
}

/**
 * Why a run failed, when it was the agent's fault rather than the task's:
 * - `quota`: a plan, account or API limit ran out (`resetsAt` when the vendor said).
 * - `auth`: the CLI is not signed in, or its key was refused.
 * - `unavailable`: the CLI is not installed or could not start.
 * - `crash`: the CLI ended without reporting a result, was killed, or broke its own protocol.
 * - `budget`: the run went over its `AgentTask.budget`.
 */
export interface AgentFailure {
  kind: 'quota' | 'auth' | 'unavailable' | 'crash' | 'budget';
  /** When the limit resets, in epoch milliseconds (`quota` only). */
  resetsAt?: number;
}

export interface AgentCapabilities {
  /** Effort values the agent CLI accepts. Empty or absent: effort is not configurable. */
  effort?: readonly string[];
  /**
   * Model names the CLI takes, for a picker to suggest (aliases that stay valid across releases).
   * The CLI may take others; absent: none known.
   */
  models?: readonly string[];
  /** A session keeps the effort it started with: a resumed one refuses another. */
  effortAtStart?: boolean;
  /** Honors `AgentTask.maxTurns`. */
  maxTurns?: boolean;
  /** Reports token usage. */
  usage?: boolean;
  /** Reports plan or account limits (`rate-limit` events) before they run out. */
  rateLimits?: boolean;
  /** `AgentRun.steer` can add input to a running task. */
  steer?: boolean;
  /**
   * The agent asks the person through a tool of its own, in every mode, and its questions reach
   * `AgentTask.onQuestion` (Claude Code's `AskUserQuestion`). Without it a session gives the agent
   * `ask_user` (`AgentSessionOptions.questions`). `codexLive()` passes Codex's own
   * `request_user_input` on too, but Codex offers that in Plan mode only.
   */
  questions?: boolean;
  /** Permission prompts reach `AgentTask.onApproval`. */
  approvals?: boolean;
  /** Honors `AgentTask.mcpServers`. */
  mcp?: boolean;
  /**
   * The agent gets the person's prompt as they wrote it: a session adds no recap of turns another
   * agent ran and no reminder about its tools. For an agent on a personal sign-in whose provider
   * does not let a program supply the conversation (`antigravity()` without `authMethod`).
   */
  verbatimPrompt?: boolean;
  /**
   * Runs on a provider's servers (managed and hosted agents): MCP servers on this machine's
   * loopback do not reach it, so a session gives it no `ask_user`.
   */
  remote?: boolean;
  /** Honors `AgentTask.resume`. */
  resume?: boolean;
  /** Honors `AgentTask.mode` (`'plan'`): plans and asks clarifying questions without editing files. */
  plan?: boolean;
  /** `AgentTask.permissions` values the driver can translate. Absent: none. */
  permissions?: {
    approval?: readonly ApprovalPolicy[];
    sandbox?: readonly SandboxPolicy[];
  };
}

/**
 * A started task. Iterate it for events (once), or await `result` alone.
 * The process starts when `run()` is called, whether or not anyone iterates. Until
 * iteration starts, only the latest 1,000 events are kept.
 */
export interface AgentRun extends AsyncIterable<AgentEvent> {
  readonly result: Promise<AgentResult>;
  /** Inspect and act on this run's delegated tasks, including their worktrees after it ends. */
  readonly pack?: PackControls;
  /** Stop the agent. `result` settles with status `aborted`. */
  abort(): void;
  /**
   * Send more input to the task while it runs (`capabilities.steer`). Rejects once
   * the task has ended, or when the agent did not acknowledge the input. Resolves with
   * `taken` when the agent itself confirmed it has the input in the running turn; `sent`
   * (or nothing) when the input was only handed over.
   */
  steer?(text: string): Promise<SteerReceipt | void>;
}

/** What a resolved `AgentRun.steer` promises: the agent `taken` the input, or it was only `sent`. */
export type SteerReceipt = 'taken' | 'sent';

/**
 * What became of input sent while a turn ran: `sending` until the agent answers, then
 * `delivered` (the agent confirmed it has the input in the running turn), `sent` (handed over;
 * the agent does not confirm more), `queued` (the turn ended first, so it runs as the next turn)
 * or `dropped` (the turn was stopped before the agent took it).
 */
export type InputDelivery = 'sending' | 'delivered' | 'sent' | 'queued' | 'dropped';

export interface CodingAgent {
  readonly name: string;
  /** Executable looked up on PATH (or an absolute path). */
  readonly command: string;
  readonly capabilities: AgentCapabilities;
  /**
   * Where the agent keeps its sessions, for `listSessions()`: a source that lists them, or `null`
   * when it keeps none that can be read. Every genaicode driver says one or the other; absent on a
   * custom driver means nobody looked.
   */
  readonly sessions?: SessionSource | null;
  run(task: AgentTask): AgentRun;
  /**
   * Answer using only the supplied text. Drivers offering this mode disable all agent tools,
   * MCP servers, hooks and automatic project context. Pack reviews require this entry point.
   */
  runText?(task: Pick<AgentTask, 'prompt' | 'cwd' | 'budget' | 'signal' | 'env'>): AgentRun;
}
