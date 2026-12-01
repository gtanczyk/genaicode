import { codexSessions } from '../sessions/codex.js';
import { cliAgent, type AgentOutcome, type AgentOutputParser } from '../cli-agent.js';
import { exclusiveOption, resolvePermissions, type PermissionFlags } from '../permissions.js';
import { isHttpServer, type PreparedRun } from '../prepare.js';
import type { AgentEvent, AgentPermissions, AgentTask, CodingAgent, McpServer, SandboxPolicy } from '../types.js';
import { isObject, numberField, positionalPrompt, stringField } from './json.js';
import { configuredMcpServers } from './mcp-isolation.js';

export type CodexSandbox = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface CodexAgentOptions {
  /**
   * Select a per-process OpenAI API provider instead of the saved login. The key is `OPENAI_API_KEY`
   * (or `CODEX_API_KEY`), and `OPENAI_BASE_URL` names another endpoint. A run without a key fails
   * before Codex starts.
   */
  apiKeyOnly?: boolean;
  /** Executable name or path. Default `codex`. */
  command?: string;
  /** Default `workspace-write`: edits inside `cwd`, no network. */
  sandbox?: CodexSandbox;
  /** Allow running outside a git repository. Default true. */
  skipGitRepoCheck?: boolean;
  /**
   * With `task.mcpServers`: pre-approve every tool of those servers. Default true: exec never
   * asks, so without it Codex refuses each call as needing approval.
   */
  allowMcpTools?: boolean;
  /** Extra `-c key=value` config overrides, e.g. `{ 'features.shell_tool': false }`. */
  config?: Readonly<Record<string, string | number | boolean | readonly string[]>>;
  /**
   * Switch off every MCP server Codex would load from its own config, leaving only the task's.
   * Lists them with `codex mcp list --json` first; the run fails if that fails.
   */
  onlyTaskMcpServers?: boolean;
}

/** Codex's sandbox mode for a `permissions.sandbox`. */
export const CODEX_SANDBOX: Readonly<Record<SandboxPolicy, CodexSandbox>> = {
  'workspace-write': 'workspace-write',
  'read-only': 'read-only',
  unrestricted: 'danger-full-access',
};

/**
 * `codex exec` flags for `permissions`. Exec never asks, so `deny` and `auto-approve` are both
 * approval policy `never`: what the sandbox allows runs, anything beyond it fails. `ask` is not
 * possible headless (use `codexLive`).
 */
export function codexPermissionFlags(permissions: AgentPermissions): PermissionFlags {
  const { approval, sandbox } = permissions;
  if (approval === 'ask')
    throw new Error("codex exec cannot ask for approval; use codexLive() for permissions.approval 'ask'.");
  const args: string[] = [];
  const replaces: Record<string, 'flag' | 'value'> = {};
  if (approval || sandbox)
    Object.assign(replaces, {
      '--dangerously-bypass-approvals-and-sandbox': 'flag',
      '--yolo': 'flag',
      '--full-auto': 'flag',
      '--ask-for-approval': 'value',
      '-a': 'value',
    });
  if (approval) args.push('-c', 'approval_policy="never"');
  if (sandbox) {
    Object.assign(replaces, { '--sandbox': 'value', '-s': 'value' });
    args.push('--sandbox', CODEX_SANDBOX[sandbox]);
  }
  return { args, replaces };
}

/** OpenAI Codex CLI in exec mode (`codex exec --json`). */
export function codex(options: CodexAgentOptions = {}): CodingAgent {
  return cliAgent({
    sessions: codexSessions(),
    name: 'codex',
    command: options.command ?? 'codex',
    capabilities: {
      effort: ['minimal', 'low', 'medium', 'high', 'xhigh'],
      usage: true,
      mcp: true,
      resume: true,
      permissions: { approval: ['auto-approve', 'deny'], sandbox: ['workspace-write', 'read-only', 'unrestricted'] },
    },
    args: (task) => codexArgs(task, options),
    prepare: (task) => prepareCodex(task, options),
    createParser: createCodexParser,
  });
}

/** The variable holding the API key of an `apiKeyOnly` run, when one is set. */
export function codexApiKeyVariable(env: NodeJS.ProcessEnv): 'OPENAI_API_KEY' | 'CODEX_API_KEY' | undefined {
  return env.OPENAI_API_KEY?.trim() ? 'OPENAI_API_KEY' : env.CODEX_API_KEY?.trim() ? 'CODEX_API_KEY' : undefined;
}

/** `-c` overrides that select a per-process OpenAI API provider without touching the saved login. */
export function codexApiKeyArgs(env: NodeJS.ProcessEnv): string[] {
  const key = codexApiKeyVariable(env);
  if (!key) throw new Error('Codex automation requires OPENAI_API_KEY.');
  const url = env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1';
  // Only the variable name goes on the command line, never the key.
  return [
    '-c',
    'model_provider="genaicode_openai_api"',
    '-c',
    `model_providers.genaicode_openai_api={name="OpenAI API",base_url=${JSON.stringify(url)},env_key="${key}",wire_api="responses",requires_openai_auth=false}`,
  ];
}

export function codexArgs(task: AgentTask, options: CodexAgentOptions = {}): string[] {
  const permissions = resolvePermissions(task.permissions);
  exclusiveOption('codex', 'sandbox', options.sandbox !== undefined, 'sandbox', permissions.sandbox !== undefined);
  const flags = codexPermissionFlags(permissions);
  const args = ['exec', '--json'];
  if (options.apiKeyOnly) args.push(...codexApiKeyArgs(task.env ?? process.env));
  if (task.threadHistory === 'temporary' && !task.resume) args.push('--ephemeral');
  if (!permissions.sandbox) args.push('--sandbox', options.sandbox ?? 'workspace-write');
  args.push(...flags.args);
  if (options.skipGitRepoCheck ?? true) args.push('--skip-git-repo-check');
  if (task.model) args.push('--model', task.model);
  if (task.effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(task.effort)}`);
  for (const [key, value] of Object.entries(options.config ?? {})) args.push('-c', `${key}=${JSON.stringify(value)}`);
  if (task.extraArgs) args.push(...task.extraArgs);
  // `exec resume <id> <prompt>` takes the prompt after the session id; exec's own flags stay before it.
  if (task.resume) args.push('resume', task.resume);
  return [...args, ...positionalPrompt(task.prompt)];
}

/**
 * `-c` overrides that switch off every MCP server Codex has in its own config, and its plugins with
 * theirs, so a run sees the task's only. Rejects when the list cannot be read, or when a task server reuses a listed name.
 */
export async function codexOwnServersOff(command: string, task: AgentTask, signal?: AbortSignal): Promise<string[]> {
  let listed: string[] = [];
  const others = await configuredMcpServers(
    command,
    task,
    (listing) => {
      const servers = codexMcpServers(listing);
      listed = servers.map((server) => server.name);
      return servers;
    },
    signal,
  );
  // `-c` merges into a table the config already has (a stdio server keeps its `command` next to the
  // task's `url`), and no override removes a key: a task server must not reuse a configured name.
  const clash = task.mcpServers?.find((server) => listed.includes(server.name));
  if (clash) {
    throw Object.assign(
      new Error(
        `Codex already has an MCP server named "${clash.name}"; the task's server would merge into it. Give the task's server another name.`,
      ),
      { code: 'MCP_NAME_CLASH' },
    );
  }
  const off = others.flatMap(({ name, transport }) => {
    const key = `mcp_servers.${tomlKey(name)}`;
    // A server only a plugin defines has no transport in the config table, and Codex refuses a
    // table without one: repeat the listed one next to `enabled=false`.
    const keep = Object.entries(transport).flatMap(([field, value]) => [
      '-c',
      `${key}.${field}=${JSON.stringify(value)}`,
    ]);
    return ['-c', `${key}.enabled=false`, ...keep];
  });
  // A plugin installed from a remote marketplace starts MCP servers the listing does not name, and
  // no override reaches one plugin: the run goes without Codex's plugins altogether.
  return ['-c', 'features.plugins=false', ...off];
}

/** The run's arguments: the task's MCP servers, and with `onlyTaskMcpServers` the others switched off. */
export async function prepareCodex(task: AgentTask, options: CodexAgentOptions = {}): Promise<PreparedRun> {
  const prepared = withCodexMcp(task, codexArgs(task, options), { approveTools: options.allowMcpTools ?? true });
  if (!options.onlyTaskMcpServers) return prepared;
  const off = await codexOwnServersOff(options.command ?? 'codex', task);
  return { ...prepared, args: [...off, ...prepared.args] };
}

/**
 * Servers in `codex mcp list --json`, an array of `{ name, transport }`, each with the field
 * that makes its transport valid (`command` or `url`).
 */
export function codexMcpServers(
  listing: unknown,
): Array<{ name: string; transport: { command?: string; url?: string } }> {
  if (!Array.isArray(listing)) throw new Error('expected an array');
  return listing.flatMap((server) => {
    if (!isObject(server) || typeof server.name !== 'string') return [];
    const listed = isObject(server.transport) ? server.transport : {};
    const transport =
      typeof listed.command === 'string'
        ? { command: listed.command }
        : typeof listed.url === 'string'
          ? { url: listed.url }
          : {};
    return [{ name: server.name, transport }];
  });
}

/** Server names in `codex mcp list --json`. */
export function codexMcpNames(listing: unknown): string[] {
  return codexMcpServers(listing).map((server) => server.name);
}

const tomlKey = (name: string) => (/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name));

/** Prefix `args` with the task's MCP servers as `-c mcp_servers.*` config overrides. */
export function withCodexMcp(task: AgentTask, args: string[], options: { approveTools?: boolean } = {}): PreparedRun {
  if (!task.mcpServers?.length) return { args };
  const mcp = codexMcpOverrides(task.mcpServers, options);
  return { args: [...mcp.args, ...args], env: mcp.env };
}

/**
 * Config overrides for Codex MCP servers. Secrets never go on the command line: HTTP
 * header values travel in environment variables (`env_http_headers`), and a stdio
 * server's `env` is set on Codex's environment and forwarded by name (`env_vars`).
 * `approveTools` sets each server's `default_tools_approval_mode` to `approve`.
 */
export function codexMcpOverrides(
  servers: readonly McpServer[],
  options: { approveTools?: boolean } = {},
): { args: string[]; env: Record<string, string> } {
  const args: string[] = [];
  const env: Record<string, string> = {};
  const set = (key: string, value: string) => args.push('-c', `${key}=${value}`);
  servers.forEach((server, index) => {
    const key = `mcp_servers.${tomlKey(server.name)}`;
    if (isHttpServer(server)) {
      set(`${key}.url`, JSON.stringify(server.url));
      const headers = Object.entries(server.headers ?? {});
      if (headers.length) {
        const table = headers.map(([header, value], headerIndex) => {
          const variable = `GENAICODE_MCP_${index}_HEADER_${headerIndex}`;
          env[variable] = value;
          return `${JSON.stringify(header)} = ${JSON.stringify(variable)}`;
        });
        set(`${key}.env_http_headers`, `{ ${table.join(', ')} }`);
      }
    } else {
      set(`${key}.command`, JSON.stringify(server.command));
      set(`${key}.args`, JSON.stringify(server.args ?? []));
      // Values go into Codex's own environment and are forwarded by name (`env_vars`), so no
      // server secret ever reaches argv.
      const entries = Object.entries(server.env ?? {});
      for (const [name, value] of entries) {
        if (name in env && env[name] !== value) {
          throw new Error(`MCP servers need different values for ${name}; Codex can forward only one.`);
        }
        env[name] = value;
      }
      if (entries.length) set(`${key}.env_vars`, JSON.stringify(entries.map(([name]) => name)));
    }
    if (server.toolTimeoutSec) set(`${key}.tool_timeout_sec`, String(server.toolTimeoutSec));
    if (options.approveTools || server.trusted) set(`${key}.default_tools_approval_mode`, '"approve"');
  });
  return { args, env };
}

export function createCodexParser(task: Pick<AgentTask, 'threadHistory' | 'resume'> = {}): AgentOutputParser {
  let outcome: AgentOutcome | undefined;

  return {
    outcome: () => outcome,
    event(value) {
      if (!isObject(value)) return [];
      const events: AgentEvent[] = [];
      const type = stringField(value, 'type');
      const item = isObject(value.item) ? value.item : undefined;
      const itemType = stringField(item, 'type');
      const id = stringField(item, 'id');
      const withId = id ? { id } : {};

      if (type === 'thread.started') {
        const sessionId = stringField(value, 'thread_id');
        if (sessionId && (task.threadHistory !== 'temporary' || task.resume))
          events.push({ type: 'session', sessionId });
      } else if (type === 'item.started' && item) {
        if (itemType === 'command_execution') {
          events.push({ type: 'tool-start', ...withId, name: 'shell', input: { command: item.command } });
        } else if (itemType === 'mcp_tool_call') {
          events.push({ type: 'tool-start', ...withId, name: mcpName(item), input: item.arguments });
        }
      } else if (type === 'item.completed' && item) {
        if (itemType === 'agent_message') {
          const text = stringField(item, 'text');
          if (text) events.push({ type: 'message', text });
        } else if (itemType === 'command_execution') {
          const output = stringField(item, 'aggregated_output');
          const exitCode = numberField(item, 'exit_code');
          events.push({
            type: 'tool-end',
            ...withId,
            name: 'shell',
            isError: item.status === 'failed' || (exitCode !== undefined && exitCode !== 0),
            ...(output !== undefined ? { output } : {}),
          });
        } else if (itemType === 'mcp_tool_call') {
          events.push(codexMcpToolEnd(item));
        } else if (itemType === 'file_change') {
          const paths = Array.isArray(item.changes)
            ? item.changes.map((change) => stringField(change, 'path')).filter((path): path is string => !!path)
            : [];
          if (paths.length) events.push({ type: 'file-change', paths });
        } else if (itemType === 'error') {
          const message = stringField(item, 'message');
          if (message) events.push(codexProblem(message));
        }
      } else if (type === 'turn.completed') {
        outcome = { ok: true };
        const usage = value.usage;
        if (isObject(usage)) {
          const inputTokens = numberField(usage, 'input_tokens');
          const outputTokens = numberField(usage, 'output_tokens');
          const cachedInputTokens = numberField(usage, 'cached_input_tokens');
          events.push({
            type: 'usage',
            usage: {
              ...(inputTokens !== undefined ? { inputTokens } : {}),
              ...(outputTokens !== undefined ? { outputTokens } : {}),
              ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
              ...(inputTokens !== undefined && outputTokens !== undefined
                ? { totalTokens: inputTokens + outputTokens }
                : {}),
            },
          });
        }
      } else if (type === 'turn.failed') {
        const message = stringField(value.error, 'message') ?? 'Codex turn failed.';
        outcome = { ok: false, error: message };
        events.push({ type: 'error', message });
      } else if (type === 'error') {
        const message = stringField(value, 'message');
        if (message) events.push(codexProblem(message));
      }
      return events;
    },
  };
}

function stringOrNone(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function mcpResultText(result: unknown): string | undefined {
  if (!isObject(result) || !Array.isArray(result.content)) return undefined;
  const texts = result.content.flatMap((part) => {
    const text = stringField(part, 'text');
    return text ? [text] : [];
  });
  return texts.length ? texts.join('\n') : undefined;
}

/** Both exec and app-server report MCP output in result.content or error.message. */
export function codexMcpToolEnd(item: Record<string, unknown>): AgentEvent {
  const id = stringField(item, 'id');
  const output = stringField(item.error, 'message') ?? stringOrNone(item.error) ?? mcpResultText(item.result);
  return {
    type: 'tool-end',
    ...(id ? { id } : {}),
    name: mcpName(item),
    isError: item.status === 'failed' || item.error != null,
    ...(output ? { output } : {}),
  };
}

export function mcpName(item: Record<string, unknown>): string {
  return [stringField(item, 'server'), stringField(item, 'tool')].filter(Boolean).join('/') || 'mcp';
}

/**
 * What Codex reports as an error, as an event. A note about its own configuration (a hook timeout
 * it clamps) stops no turn, so it is `stderr`, not an error in the conversation.
 */
export function codexProblem(message: string): AgentEvent {
  return /^\s*(warning:\s*)?clamping\b.*\bhook timeout\b/i.test(message)
    ? { type: 'stderr', text: message }
    : { type: 'error', message };
}
