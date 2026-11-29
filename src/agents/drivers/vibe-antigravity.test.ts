import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentOutputParser } from '../cli-agent.js';
import type { AgentEvent } from '../types.js';
import {
  antigravity,
  antigravityAcpArgs,
  antigravityAuthMissing,
  antigravityArgs,
  antigravityInput,
  antigravityMcpServers,
  antigravityToolName,
  antigravityTrustedTool,
  antigravityUpdateEvents,
  createAntigravityParser,
} from './antigravity.js';
import { createVibeParser, vibe, vibeArgs } from './vibe.js';

const dir = mkdtempSync(join(tmpdir(), 'genaicode-antigravity-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const acpServer = join(dir, 'fake-acp.mjs');
writeFileSync(
  acpServer,
  `import { createInterface } from 'node:readline';
const mode = process.env.FAKE_ACP_MODE ?? 'basic';
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
const update = (u) => send({ method: 'session/update', params: { sessionId: 'c-acp', update: u } });
const log = { argv: process.argv.slice(2), calls: [] };
let pendingPromptId;
let pendingApproval;

const finishPrompt = (id, text) => {
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  send({
    id,
    result: {
      stopReason: mode === 'cancelled' ? 'cancelled' : 'end_turn',
      usage: { inputTokens: 11, outputTokens: 4, totalTokens: 15, cachedReadTokens: 3 },
    },
  });
};

createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 77) {
    const chosen = msg.result?.outcome?.optionId ?? msg.result?.outcome?.outcome;
    finishPrompt(pendingPromptId, 'approval:' + chosen + ' log:' + JSON.stringify(log));
    return;
  }
  log.calls.push({ method: msg.method, params: msg.params });
  if (msg.method === 'initialize') {
    const authMethods = mode === 'key-only' ? [{ id: 'gemini-api-key', name: 'Gemini API key' }] : undefined;
    return send({ id: msg.id, result: { protocolVersion: 1, ...(authMethods ? { authMethods } : {}) } });
  }
  if (msg.method === 'authenticate') {
    return mode === 'refuse-auth'
      ? send({ id: msg.id, error: { code: -32602, message: 'API login refused' } })
      : send({ id: msg.id, result: {} });
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    return send({
      id: msg.id,
      result: { sessionId: 'c-acp', models: { currentModelId: 'gemini-default' } },
    });
  }
  if (
    msg.method === 'session/set_mode' ||
    msg.method === 'session/set_model' ||
    msg.method === 'session/set_config_option'
  ) {
    return send({ id: msg.id, result: {} });
  }
  if (msg.method === 'session/prompt') {
    const text = msg.params.prompt[0].text;
    if ((mode === 'steer' || mode === 'steer-reject') && !pendingPromptId) {
      pendingPromptId = msg.id;
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        name: 'mcp_docs_search',
        kind: 'other',
        status: 'in_progress',
        rawInput: { q: text },
      });
      return;
    }
    if (mode === 'steer-reject' && pendingPromptId) {
      send({ id: msg.id, error: { code: -32603, message: 'steer rejected' } });
      setTimeout(() => {
        const firstId = pendingPromptId;
        pendingPromptId = undefined;
        finishPrompt(firstId, 'original-finished');
      }, 25);
      return;
    }
    if (mode === 'steer' && pendingPromptId) {
      send({ id: pendingPromptId, result: { stopReason: 'end_turn' } });
      pendingPromptId = undefined;
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        status: 'completed',
        rawOutput: { output: 'found' },
      });
      return finishPrompt(msg.id, 'steered:' + text);
    }
    if (mode === 'approval' || mode === 'approval-always-only' || mode === 'approval-no-options') {
      pendingPromptId = msg.id;
      const options =
        mode === 'approval-no-options'
          ? []
          : mode === 'approval-always-only'
            ? [
                { optionId: 'allow', name: 'Always', kind: 'allow_always' },
                { optionId: 'reject-once', name: 'Deny', kind: 'reject_once' },
              ]
            : [
                { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
              ];
      send({
        id: 77,
        method: 'session/request_permission',
        params: {
          sessionId: 'c-acp',
          toolCall: { toolCallId: 'tc-cmd', kind: 'execute', title: 'Run npm test' },
          options,
        },
      });
      return;
    }
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-edit',
      name: 'edit_file',
      kind: 'edit',
      status: 'in_progress',
      rawInput: { Path: 'src/a.ts' },
      locations: [{ path: 'src/a.ts' }],
    });
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-edit',
      status: 'completed',
      rawOutput: { output: 'edited' },
    });
    return finishPrompt(msg.id, JSON.stringify(log));
  }
});
`,
);
const agyBin = join(dir, 'agy');
const vertex = { GOOGLE_CLOUD_PROJECT: 'test-project', GOOGLE_CLOUD_LOCATION: 'us-central1' };
writeFileSync(agyBin, `#!${process.execPath}\nimport(${JSON.stringify(acpServer)});\n`, { mode: 0o755 });

function feed(parser: AgentOutputParser, values: unknown[]) {
  return values.flatMap((value) => parser.event(value));
}

const entry = (fields: Record<string, unknown>) => ({
  sessionId: 's-1',
  createdAt: 1,
  updatedAt: 2,
  generationStatus: 'completed',
  ...fields,
});

describe('vibe driver', () => {
  it('maps task options to programmatic-mode flags', () => {
    expect(vibeArgs({ prompt: '-go', cwd: '.', maxTurns: 5 }, { maxPriceUsd: 0.5 })).toEqual([
      '--output',
      'streaming',
      '--agent',
      'accept-edits',
      '--trust',
      '--max-turns',
      '5',
      '--max-price',
      '0.5',
      '--prompt=-go',
    ]);
    expect(vibeArgs({ prompt: 'go', cwd: '.' }, { agent: 'plan', trustWorkspace: false })).toEqual([
      '--output',
      'streaming',
      '--agent',
      'plan',
      '--prompt=go',
    ]);
    expect(vibe().capabilities).toMatchObject({ maxTurns: true });
  });

  it('decodes streamed history entries', () => {
    const events = feed(createVibeParser(), [
      entry({ id: 'u', type: 'message', role: 'user', content: [{ type: 'text', text: 'go' }] }),
      entry({ id: 'r', type: 'reasoning', text: 'thinking' }),
      entry({
        id: 'e1',
        type: 'effect',
        title: 'Edit',
        detail: {
          kind: 'file_edit',
          toolName: 'search_replace',
          display: { summary: 'a.ts' },
          input: { filePath: 'a.ts', oldString: 'a', newString: 'b' },
        },
        state: { status: 'completed', outputText: 'ok', display: {} },
      }),
      entry({
        id: 'e2',
        type: 'effect',
        title: 'Shell',
        detail: { kind: 'shell', toolName: 'bash', display: { summary: 'npm test' }, input: { command: 'npm test' } },
        state: { status: 'failed', error: { message: 'exit 1' }, display: {} },
      }),
      entry({ id: 'a', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }),
      entry({
        id: 'n',
        type: 'notice',
        level: 'error',
        message: 'Rate limited',
        detail: { kind: 'agent_changed', agentName: 'x' },
      }),
    ]);
    expect(events).toEqual([
      { type: 'session', sessionId: 's-1' },
      {
        type: 'tool-start',
        id: 'e1',
        name: 'search_replace',
        input: { filePath: 'a.ts', oldString: 'a', newString: 'b' },
      },
      { type: 'tool-end', id: 'e1', name: 'search_replace', isError: false, output: 'ok' },
      { type: 'file-change', paths: ['a.ts'] },
      { type: 'tool-start', id: 'e2', name: 'bash', input: { command: 'npm test' } },
      { type: 'tool-end', id: 'e2', name: 'bash', isError: true, output: 'exit 1' },
      { type: 'message', text: 'Done.' },
      { type: 'error', message: 'Rate limited' },
    ]);
  });
});

describe('antigravity driver', () => {
  it('maps task options to print-mode flags', () => {
    expect(antigravityArgs({ prompt: 'go', cwd: '.', model: 'm', effort: 'high' })).toEqual([
      '--mode',
      'accept-edits',
      '--sandbox',
      '--output-format',
      'stream-json',
      '--model',
      'm',
      '--effort',
      'high',
      '--print',
      'go',
    ]);
    expect(antigravityArgs({ prompt: 'go', cwd: '.' }, { sandbox: false, mode: 'plan' })).toEqual([
      '--mode',
      'plan',
      '--output-format',
      'stream-json',
      '--print',
      'go',
    ]);
    expect(antigravityArgs({ prompt: 'next', cwd: '.', resume: 'c-1', permissions: 'yolo' })).toEqual([
      '--mode',
      'accept-edits',
      '--dangerously-skip-permissions',
      '--output-format',
      'stream-json',
      '--conversation',
      'c-1',
      '--print',
      'next',
    ]);
    expect(antigravityAcpArgs({ prompt: 'go', cwd: '.' })).toEqual(['acp', '--sandbox']);
    expect(antigravityAcpArgs({ prompt: 'go', cwd: '.', permissions: 'yolo' })).toEqual(['acp']);
    expect(
      antigravityMcpServers([{ name: 'docs', url: 'https://mcp.example', headers: { Authorization: 's' } }]),
    ).toEqual([
      { type: 'http', name: 'docs', url: 'https://mcp.example', headers: [{ name: 'Authorization', value: 's' }] },
    ]);
    expect(antigravity().capabilities).toMatchObject({
      mcp: true,
      resume: true,
      approvals: true,
      steer: true,
      permissions: { approval: ['ask', 'auto-approve', 'deny'], sandbox: ['workspace-write', 'unrestricted'] },
    });
  });

  it('drives agy acp with mcpServers, session/resume, tool calls, file changes and usage', async () => {
    const servers = [
      { name: 'docs', url: 'https://mcp.example/docs', headers: { Authorization: 'Bearer secret' } },
      { name: 'fs', command: 'mcp-fs', args: ['--root', '.'], env: { LOG: '1' } },
    ];
    const run = antigravity({ command: agyBin }).run({
      prompt: 'go',
      cwd: dir,
      model: 'gemini-3',
      effort: 'high',
      mcpServers: servers,
    });
    const events: AgentEvent[] = [];
    for await (const event of run) events.push(event);
    const result = await run.result;
    expect(result.status).toBe('completed');
    expect(result.sessionId).toBe('c-acp');
    expect(result.usage).toEqual({ inputTokens: 11, outputTokens: 4, totalTokens: 15, cachedInputTokens: 3 });
    expect(events).toContainEqual({ type: 'file-change', paths: ['src/a.ts'] });
    const log = JSON.parse(result.text!) as { argv: string[]; calls: Array<{ method: string; params: unknown }> };
    expect(log.argv).toEqual(['acp', '--sandbox']);
    expect(log.argv.join(' ')).not.toContain('secret');
    expect(log.calls.map((c) => c.method)).toEqual([
      'initialize',
      'session/new',
      'session/set_mode',
      'session/set_model',
      'session/set_config_option',
      'session/prompt',
    ]);
    expect(log.calls[1]?.params).toEqual({
      cwd: dir,
      mcpServers: [
        {
          type: 'http',
          name: 'docs',
          url: 'https://mcp.example/docs',
          headers: [{ name: 'Authorization', value: 'Bearer secret' }],
        },
        {
          type: 'stdio',
          name: 'fs',
          command: 'mcp-fs',
          args: ['--root', '.'],
          env: [{ name: 'LOG', value: '1' }],
        },
      ],
    });

    const resumed = await antigravity({ command: agyBin, authMethod: 'gemini-api-key' }).run({
      prompt: 'second',
      cwd: dir,
      resume: 'c-prev',
      mcpServers: servers.slice(0, 1),
      env: { ...process.env, GEMINI_API_KEY: 'test-key' },
    }).result;
    const resumedLog = JSON.parse(resumed.text!) as { calls: Array<{ method: string; params: unknown }> };
    expect(resumedLog.calls[1]).toEqual({ method: 'authenticate', params: { methodId: 'gemini-api-key' } });
    expect(resumedLog.calls[2]).toEqual({
      method: 'session/resume',
      params: {
        sessionId: 'c-prev',
        cwd: dir,
        mcpServers: [
          {
            type: 'http',
            name: 'docs',
            url: 'https://mcp.example/docs',
            headers: [{ name: 'Authorization', value: 'Bearer secret' }],
          },
        ],
      },
    });
  });

  it('ends an API-billed run when explicit authentication fails', async () => {
    const run = antigravity({ command: agyBin, authMethod: 'agent-platform' }).run({
      prompt: 'go',
      cwd: dir,
      env: { ...process.env, ...vertex, FAKE_ACP_MODE: 'refuse-auth' },
    });
    expect(await run.result).toMatchObject({ ok: false, error: expect.stringContaining('API login refused') });
  });

  it('refuses an API-billed run before a session when its key is missing or agy lacks the sign-in', async () => {
    const bare: NodeJS.ProcessEnv = { ...process.env };
    for (const key of ['GEMINI_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION']) delete bare[key];
    const task = { prompt: 'go', cwd: dir };
    expect(
      await antigravity({ command: agyBin, authMethod: 'gemini-api-key' }).run({ ...task, env: bare }).result,
    ).toMatchObject({ ok: false, error: expect.stringContaining('GEMINI_API_KEY') });
    expect(
      await antigravity({ command: agyBin, authMethod: 'agent-platform' }).run({ ...task, env: bare }).result,
    ).toMatchObject({ ok: false, error: expect.stringContaining('GOOGLE_CLOUD_PROJECT') });
    expect(antigravityAuthMissing('agent-platform', vertex)).toBeUndefined();
    expect(antigravityAuthMissing(undefined, {})).toBeUndefined();
    // This agy lists its sign-ins and has no Vertex one: nothing falls back to the saved login.
    const other = await antigravity({ command: agyBin, authMethod: 'agent-platform' }).run({
      ...task,
      env: { ...process.env, ...vertex, FAKE_ACP_MODE: 'key-only' },
    }).result;
    expect(other).toMatchObject({ ok: false, error: expect.stringContaining('does not offer the "agent-platform"') });
    expect(other.error).toContain('gemini-api-key');
  });
  it('routes ACP permission requests to onApproval and honors auto-approve / deny', async () => {
    const seen: unknown[] = [];
    const asked = await antigravity({ command: agyBin }).run({
      prompt: 'go',
      cwd: dir,
      env: { ...process.env, FAKE_ACP_MODE: 'approval' },
      permissions: { approval: 'ask' },
      onApproval: (req) => {
        seen.push(req);
        return 'approve';
      },
    }).result;
    expect(seen).toMatchObject([{ id: 'tc-cmd', kind: 'command', summary: 'Run npm test', scope: 'once' }]);
    expect(asked.text).toMatch(/^approval:allow /);

    const denied = await antigravity({ command: agyBin }).run({
      prompt: 'go',
      cwd: dir,
      env: { ...process.env, FAKE_ACP_MODE: 'approval' },
      permissions: { approval: 'deny' },
    }).result;
    expect(denied.text).toMatch(/^approval:deny /);

    const auto = await antigravity({ command: agyBin }).run({
      prompt: 'go',
      cwd: dir,
      env: { ...process.env, FAKE_ACP_MODE: 'approval' },
      permissions: 'yolo',
    }).result;
    expect(auto.text).toMatch(/^approval:allow /);

    const alwaysOnlyRun = antigravity({ command: agyBin }).run({
      prompt: 'go',
      cwd: dir,
      env: { ...process.env, FAKE_ACP_MODE: 'approval-always-only' },
      permissions: { approval: 'ask' },
      onApproval: () => 'approve',
    });
    const alwaysOnlyEvents: AgentEvent[] = [];
    for await (const event of alwaysOnlyRun) alwaysOnlyEvents.push(event);
    expect(alwaysOnlyEvents).toContainEqual({
      type: 'error',
      message: 'Antigravity offered no one-time approval for tc-cmd; denying it.',
    });
    expect((await alwaysOnlyRun.result).text).toMatch(/^approval:reject-once /);

    const noOptions = await antigravity({ command: agyBin }).run({
      prompt: 'go',
      cwd: dir,
      env: { ...process.env, FAKE_ACP_MODE: 'approval-no-options' },
      permissions: { approval: 'deny' },
    }).result;
    expect(noOptions.text).toMatch(/^approval:cancelled /);
  });

  it('steers a running ACP turn and propagates rejected steers without failing the original turn', async () => {
    const run = antigravity({ command: agyBin }).run({
      prompt: 'initial',
      cwd: dir,
      env: { ...process.env, FAKE_ACP_MODE: 'steer' },
    });
    for await (const event of run) {
      if (event.type === 'tool-start') void run.steer!('follow-up');
    }
    const result = await run.result;
    expect(result).toMatchObject({ status: 'completed', text: 'steered:follow-up' });

    const rejectedRun = antigravity({ command: agyBin }).run({
      prompt: 'initial',
      cwd: dir,
      env: { ...process.env, FAKE_ACP_MODE: 'steer-reject' },
    });
    let steerError: unknown;
    for await (const event of rejectedRun) {
      if (event.type === 'tool-start') {
        try {
          await rejectedRun.steer!('rejected-input');
        } catch (error) {
          steerError = error;
        }
      }
    }
    expect(steerError).toBeInstanceOf(Error);
    expect((steerError as Error).message).toContain('steer rejected');
    expect(await rejectedRun.result).toMatchObject({ status: 'completed', text: 'original-finished' });
  });

  it('decodes stream-json', () => {
    const parser = createAntigravityParser();
    const step = (fields: Record<string, unknown>) => ({
      event: 'step_update',
      step_update: { conversation_id: 'c-1', ...fields },
    });
    const events = feed(parser, [
      { event: 'init', conversation_id: 'c-1', init: { cwd: '.', model: 'gemini-x' } },
      step({ step_index: 0, state: 'DONE', step_type: 'user_input' }),
      step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Fixing ' }),
      step({
        step_index: 2,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' } },
      }),
      step({
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', output: 'ok' },
      }),
      step({
        step_index: 3,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'view_file',
        tool_info: { name: 'view_file', error: { type: 'x', message: 'missing' } },
      }),
      step({ step_index: 4, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'done.' }),
      {
        event: 'result',
        result: {
          conversation_id: 'c-1',
          status: 'SUCCESS',
          response: 'Fixing done.',
          usage: { input_tokens: 6, output_tokens: 3, total_tokens: 9, cache_read_tokens: 2 },
        },
      },
    ]);
    expect(events).toEqual([
      { type: 'session', sessionId: 'c-1', model: 'gemini-x' },
      { type: 'text-delta', text: 'Fixing ' },
      { type: 'tool-start', id: '2', name: 'run_command', input: { CommandLine: 'npm test' } },
      { type: 'tool-end', id: '2', name: 'run_command', isError: false, output: 'ok' },
      { type: 'tool-start', id: '3', name: 'view_file' },
      { type: 'tool-end', id: '3', name: 'view_file', isError: true, output: 'missing' },
      { type: 'text-delta', text: 'done.' },
      { type: 'message', text: 'Fixing done.' },
      { type: 'usage', usage: { inputTokens: 6, outputTokens: 3, totalTokens: 9, cachedInputTokens: 2 } },
    ]);
    expect(parser.outcome?.()).toEqual({ ok: true });
  });

  it('reports a failed result', () => {
    const parser = createAntigravityParser();
    const events = feed(parser, [{ event: 'result', result: { status: 'ERROR', error: 'quota exceeded' } }]);
    expect(events).toEqual([{ type: 'error', message: 'quota exceeded' }]);
    expect(parser.outcome?.()).toEqual({ ok: false, error: 'quota exceeded' });
  });

  it('names MCP tools of attached servers the usual way', () => {
    expect(antigravityToolName('mcp_diorama_world_status', ['diorama'])).toBe('mcp__diorama__world_status');
    expect(antigravityToolName('mcp_my_docs_search', ['my', 'my_docs'])).toBe('mcp__my_docs__search');
    expect(antigravityToolName('mcp_other_x', ['diorama'])).toBe('mcp_other_x');
    expect(antigravityToolName('read_file', ['diorama'])).toBe('read_file');
  });

  it('runs tools of trusted servers without a permission prompt, and nothing else', () => {
    const servers = ['genaicode_ask', 'genaicode_ask_x', 'docs'];
    const trusted = ['genaicode_ask'];
    const ask = (toolCall: Record<string, unknown>) => antigravityTrustedTool(toolCall, trusted, servers);
    expect(ask({ title: 'Run mcp_genaicode_ask_ask_user' })).toBe(true);
    expect(ask({ title: 'mcp_genaicode_ask_ask_user', kind: 'other' })).toBe(true);
    // Another server whose name starts the same, an untrusted one, a command that mentions the tool.
    expect(ask({ title: 'Run mcp_genaicode_ask_x_tool' })).toBe(false);
    expect(ask({ title: 'Run mcp_docs_search' })).toBe(false);
    expect(ask({ title: 'Run echo mcp_genaicode_ask_ask_user' })).toBe(false);
    expect(ask({ title: 'mcp_genaicode_ask_ask_user', kind: 'execute' })).toBe(false);
    expect(antigravityTrustedTool({ title: 'Run mcp_genaicode_ask_ask_user' }, [], servers)).toBe(false);
  });

  it('adds the usual input keys to Antigravity arguments', () => {
    expect(antigravityInput({ Path: '/a.ts', StartLine: 1 })).toEqual({ Path: '/a.ts', StartLine: 1, path: '/a.ts' });
    expect(antigravityInput({ CommandLine: 'ls', toolSummary: 'List files' })).toEqual({
      CommandLine: 'ls',
      toolSummary: 'List files',
      command: 'ls',
      description: 'List files',
    });
  });

  it('shows the lines a read_file read, which Antigravity does not send', () => {
    const file = join(dir, 'notes.txt');
    writeFileSync(file, 'one\ntwo\nthree\nfour');
    const tools = new Map();
    const base = { toolCallId: 'r1', name: 'read_file', kind: 'read', title: 'File notes.txt' };
    const args = { Path: file, StartLine: 2, EndLine: 3 };
    const start = antigravityUpdateEvents(
      { ...base, sessionUpdate: 'tool_call', status: 'in_progress', args, rawInput: args, locations: [{ path: file }] },
      tools,
      () => {},
    );
    expect(start).toEqual([{ type: 'tool-start', id: 'r1', name: 'read_file', input: { ...args, path: file } }]);
    const end = antigravityUpdateEvents(
      { ...base, sessionUpdate: 'tool_call_update', status: 'completed' },
      tools,
      () => {},
    );
    expect(end).toEqual([{ type: 'tool-end', id: 'r1', name: 'read_file', isError: false, output: 'two\nthree' }]);
  });

  it('reports MCP tool calls under the usual name', () => {
    const events = antigravityUpdateEvents(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'm1',
        name: 'mcp_diorama_world_status',
        kind: 'other',
        status: 'in_progress',
        rawInput: { slug: 'h', toolSummary: 'Check' },
      },
      new Map(),
      () => {},
      ['diorama'],
    );
    expect(events).toEqual([
      {
        type: 'tool-start',
        id: 'm1',
        name: 'mcp__diorama__world_status',
        input: { slug: 'h', toolSummary: 'Check', description: 'Check' },
      },
    ]);
  });

  it('maps ACP plan updates and update_steps calls into progress events', () => {
    const planEvents = antigravityUpdateEvents(
      {
        sessionUpdate: 'plan',
        entries: [
          { content: 'Inspect files', status: 'completed' },
          { content: 'Apply fix', status: 'in_progress' },
          { content: 'Run tests', status: 'pending' },
        ],
      },
      new Map(),
      () => {},
    );
    expect(planEvents).toEqual([
      {
        type: 'progress',
        message: 'Apply fix',
        plan: [
          { step: 'Inspect files', status: 'completed' },
          { step: 'Apply fix', status: 'in_progress' },
          { step: 'Run tests', status: 'pending' },
        ],
      },
    ]);

    const tools = new Map();
    const first = antigravityUpdateEvents(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 's1',
        name: 'update_steps',
        status: 'in_progress',
        rawInput: {
          steps: [
            { title: 'Step one', status: 'done' },
            { title: 'Step two', status: 'in_progress' },
          ],
        },
      },
      tools,
      () => {},
    );
    // In-progress update_steps does not commit progress until it succeeds.
    expect(first.some((event) => event.type === 'progress')).toBe(false);
    // Completing update_steps commits the plan as a progress event.
    const second = antigravityUpdateEvents(
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 's1',
        name: 'update_steps',
        status: 'completed',
      },
      tools,
      () => {},
    );
    expect(second).toContainEqual({
      type: 'progress',
      message: 'Step two',
      plan: [
        { step: 'Step one', status: 'completed' },
        { step: 'Step two', status: 'in_progress' },
      ],
    });
    // A failed update_steps proposal must never announce "Completed all steps".
    const failed = antigravityUpdateEvents(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 's-fail',
        name: 'update_steps',
        status: 'failed',
        rawInput: {
          steps: [{ title: 'Step one', status: 'done' }],
        },
      },
      tools,
      () => {},
    );
    expect(failed.some((event) => event.type === 'progress')).toBe(false);

    // 12 completed steps + active 13th step still reports step 13 as active (not completed), and caps display at 12.
    const longPlan = antigravityUpdateEvents(
      {
        sessionUpdate: 'plan',
        entries: [
          ...Array.from({ length: 12 }, (_, i) => ({ content: `Done ${i + 1}`, status: 'completed' })),
          { content: 'Step 13 running', status: 'in_progress' },
        ],
      },
      new Map(),
      () => {},
    );
    expect(longPlan).toHaveLength(1);
    expect(longPlan[0]).toMatchObject({ type: 'progress', message: 'Step 13 running' });
    expect((longPlan[0] as Extract<(typeof longPlan)[number], { type: 'progress' }>).plan).toHaveLength(12);

    // Explicit empty plan clears the checklist.
    expect(antigravityUpdateEvents({ sessionUpdate: 'plan', entries: [] }, new Map(), () => {})).toEqual([
      { type: 'progress', message: 'Plan cleared', plan: [] },
    ]);
  });
});
