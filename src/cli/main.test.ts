import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { supportHelp } from '../support.js';
import { neutralHomeDir, saveConversation } from '../agents/sessions/index.js';
import type { AgentEvent, AgentResult, AgentRun, AgentTask, CodingAgent } from '../agents/types.js';
import { parseCli, UsageError } from './args.js';
import {
  EXIT_ABORTED,
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  helpText,
  main,
  type CliEnvironment,
  type UiLaunch,
} from './main.js';

const completed: AgentResult = { status: 'completed', ok: true, exitCode: 0, signal: null, text: 'Done.' };

function fakeAgent(
  name: string,
  attempts: Array<{ events: AgentEvent[]; result: AgentResult }>,
): CodingAgent & {
  tasks: AgentTask[];
} {
  const tasks: AgentTask[] = [];
  return {
    name,
    command: `${name}-cli`,
    capabilities: {},
    tasks,
    run(task): AgentRun {
      tasks.push(task);
      const { events, result } = attempts[Math.min(tasks.length - 1, attempts.length - 1)];
      return {
        result: Promise.resolve(result),
        abort() {},
        async *[Symbol.asyncIterator]() {
          yield* events;
          yield { type: 'done', result };
        },
      };
    },
  };
}

function environment(overrides: Partial<CliEnvironment> & { argv: string[] }) {
  let stdout = '';
  let stderr = '';
  const cli: CliEnvironment = {
    env: { PATH: '' },
    cwd: '/work',
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
    readStdin: async () => undefined,
    automationAgents: overrides.agents,
    ...overrides,
  };
  return { cli, out: () => stdout, err: () => stderr };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A PATH directory holding executables named `commands`. */
function pathWith(...commands: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'genaicode-cli-'));
  dirs.push(dir);
  for (const command of commands) writeFileSync(join(dir, command), '#!/bin/sh\n', { mode: 0o755 });
  return dir;
}

describe('run --from', () => {
  it.each(['direct', 'fallback', 'paid'])('handles a %s destination', async (route) => {
    const cwd = mkdtempSync(join(tmpdir(), 'genaicode-from-'));
    dirs.push(cwd);
    const alpha = fakeAgent('alpha', [
      {
        events: [],
        result: { ...completed, status: 'failed', ok: false, failure: { kind: 'quota' } },
      },
    ]);
    const agy = fakeAgent('antigravity', [{ events: [], result: completed }]);
    const agents: CodingAgent[] = [
      {
        ...alpha,
        sessions: {
          name: 'alpha',
          where: 'local',
          list: async () => [{ source: 'alpha', agent: 'alpha', id: 's1', where: 'local', updatedAt: 1, cwd }],
          read: async () => [{ id: 1, agent: 'alpha', prompt: 'Earlier request', startedAt: 1, entries: [] }],
        },
      },
      { ...agy, capabilities: { verbatimPrompt: route !== 'paid' } },
    ];
    const runCheck = vi.fn(async () => ({ exitCode: 0, output: '' }));
    const target = route === 'fallback' ? ['-a', 'alpha', '--fallback', 'antigravity'] : ['-a', 'antigravity'];
    const { cli, out } = environment({
      cwd,
      agents,
      runCheck,
      argv: ['run', ...target, '--from', 's1', '--verify', 'check', '--json', 'Finish it'],
    });
    expect(await main(cli)).toBe(route === 'paid' ? EXIT_OK : EXIT_FAILED);
    expect(agy.tasks).toHaveLength(route === 'paid' ? 1 : 0);
    expect(runCheck).toHaveBeenCalledTimes(route === 'paid' ? 1 : 0);
    expect(alpha.tasks).toHaveLength(route === 'fallback' ? 1 : 0);
    const events = out()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const draft = events.find((event) => event.type === 'handoff-draft');
    if (route === 'paid') expect(draft).toBeUndefined();
    else expect(draft?.agent).toBe('antigravity');
    expect(draft?.prompt ?? agy.tasks[0]?.prompt).toMatch(/Earlier request[\s\S]*Finish it$/);
  });
});

describe('parseCli', () => {
  it('parses and validates --artifact-cdn hosts for ui, chat and tower', () => {
    const ui = parseCli(['ui', '--artifact-cdn', 'cdn.jsdelivr.net,unpkg.com', '--artifact-cdn', 'esm.sh']);
    expect(ui).toMatchObject({
      kind: 'ui',
      artifactCdn: ['https://cdn.jsdelivr.net', 'https://unpkg.com', 'https://esm.sh'],
    });
    const chat = parseCli(['chat', '--artifact-cdn', 'http://127.0.0.1:8080']);
    expect(chat).toMatchObject({ kind: 'chat', artifactCdn: ['http://127.0.0.1:8080'] });
    expect(() => parseCli(['ui', '--artifact-cdn', '*'])).toThrow(UsageError);
    expect(() => parseCli(['ui', '--artifact-cdn', 'cdn.jsdelivr.net', '--no-artifacts'])).toThrow(UsageError);
    expect(() => parseCli(['ui', '--artifact-cdn', 'http://public.example'])).toThrow(UsageError);
    expect(helpText).toContain('--artifact-cdn');
  });

  it('uses the API-configured resumable Codex driver in the tower inbox', async () => {
    const inspect = async (launch: UiLaunch) => {
      expect(launch.towerInbox).toBeDefined();
      expect(launch.sessionAgents?.some((agent) => agent.name === 'muse')).toBe(false);
      for (const name of ['codex']) {
        expect(launch.sessionAgents?.find((agent) => agent.name === name)?.capabilities).toMatchObject({
          approvals: true,
          resume: true,
          steer: true,
        });
      }
      return 0;
    };
    const { cli } = environment({
      argv: ['tower', '--pack', 'claude:codex', '--max-tokens', '40000'],
      env: { OPENAI_API_KEY: 'test-key', ANTHROPIC_API_KEY: 'test-key' },
      interactive: true,
      loadUi: async () => ({ runWeb: inspect, runChat: inspect }),
    });
    expect(await main(cli)).toBe(EXIT_OK);
  });
  it('ui --restore opens on the last conversation of its directory', async () => {
    const home = mkdtempSync(join(tmpdir(), 'genaicode-restore-'));
    dirs.push(home);
    const work = '/work/app';
    const withSessions = (name: string, sessions: { id: string; cwd: string; updatedAt: number }[]) => ({
      ...fakeAgent(name, []),
      capabilities: { resume: true },
      sessions: {
        name,
        where: 'local' as const,
        list: async () =>
          sessions.map((session) => ({ ...session, source: name, agent: name, where: 'local' as const })),
      },
    });
    const agents = [
      withSessions('alpha', [{ id: 'a-old', cwd: work, updatedAt: 1000 }]),
      withSessions('beta', [
        { id: 'b-elsewhere', cwd: '/work/other', updatedAt: 3000 },
        { id: 'b-last', cwd: work, updatedAt: 2000 },
      ]),
      // Not installed: its conversation cannot be continued here.
      withSessions('gamma', [{ id: 'g-newest', cwd: work, updatedAt: 4000 }]),
    ];
    const env = { PATH: pathWith('alpha-cli', 'beta-cli'), HOME: home };
    const seen: UiLaunch[] = [];
    const loadUi = async () => {
      const inspect = async (launch: UiLaunch) => (seen.push(launch), 0);
      return { runWeb: inspect, runChat: inspect };
    };
    const run = async (...argv: string[]) => {
      expect(await main(environment({ argv: ['ui', ...argv], agents, env, cwd: work, loadUi }).cli)).toBe(EXIT_OK);
      return seen.pop()!;
    };
    expect(await run('--restore')).toMatchObject({ continueFrom: 'b-last', agent: 'beta' });
    expect(await run('--restore', '--agent', 'alpha')).toMatchObject({ continueFrom: 'a-old', agent: 'alpha' });
    // A conversation that was named wins, and without the flag nothing is brought back.
    expect(await run('--restore', '--from', 'a-old')).toMatchObject({ continueFrom: 'a-old' });
    expect((await run()).continueFrom).toBeUndefined();
    expect((await run('--restore', '--cwd', '/work/other')).continueFrom).toBe('b-elsewhere');
    expect(parseCli(['ui', '--restore'])).toMatchObject({ restore: true });
    expect(() => parseCli(['chat', '--restore'])).toThrow();
  });

  it('does not resume or take from a team file an agent on its own sign-in that nobody named', async () => {
    const home = mkdtempSync(join(tmpdir(), 'genaicode-consent-'));
    const work = mkdtempSync(join(tmpdir(), 'genaicode-consent-work-'));
    dirs.push(home, work);
    const agent = (name: string, sessions: { id: string; updatedAt: number }[] = []) => ({
      ...fakeAgent(name, []),
      capabilities: { resume: true, mcp: true },
      sessions: {
        name,
        where: 'local' as const,
        list: async () =>
          sessions.map((session) => ({ ...session, cwd: work, source: name, agent: name, where: 'local' as const })),
      },
    });
    const keyed = agent('keyed', [{ id: 'k-old', updatedAt: 1000 }]);
    const signedIn = agent('signed', [{ id: 's-last', updatedAt: 2000 }]);
    const partial = agent('partial');
    const automationRoster = [
      { agent: keyed, billing: 'api' as const, metered: true },
      { agent: signedIn, billing: 'plan' as const, metered: true },
      { agent: partial, billing: 'plan' as const, metered: true, usageGap: 'reports output tokens only' },
    ];
    const env = { PATH: pathWith('keyed-cli', 'signed-cli', 'partial-cli'), HOME: home };
    let launch: UiLaunch | undefined;
    const loadUi = async () => {
      const inspect = async (seen: UiLaunch) => ((launch = seen), 0);
      return { runWeb: inspect, runChat: inspect };
    };
    const run = async (...argv: string[]) => {
      const test = environment({
        argv: ['ui', '--max-tokens', '1000', ...argv],
        agents: [keyed, signedIn, partial],
        automationRoster,
        env,
        cwd: work,
        loadUi,
      });
      return { code: await main(test.cli), err: test.err() };
    };
    // The last chat ran on a sign-in: --delegate starts a new one on the keyed agent and says why.
    const fresh = await run('--delegate', '--restore');
    expect(fresh.code).toBe(EXIT_OK);
    expect(launch).toMatchObject({ agent: 'keyed' });
    expect(launch!.continueFrom).toBeUndefined();
    expect(fresh.err).toContain('Add -a signed');
    expect(launch!.restoreAgents).toEqual(['keyed']);
    // Named, it continues.
    expect((await run('--delegate', '--restore', '-a', 'signed')).code).toBe(EXIT_OK);
    expect(launch).toMatchObject({ agent: 'signed', continueFrom: 's-last' });
    expect(launch!.restoreAgents).toEqual(['keyed', 'signed']);

    // A team file in the project is not the person naming an agent.
    mkdirSync(join(work, '.genaicode'));
    writeFileSync(join(work, '.genaicode', 'pack.json'), JSON.stringify({ lead: 'signed', members: ['partial'] }));
    const bare = await run('--pack');
    expect(bare.code).toBe(EXIT_USAGE);
    expect(bare.err).toContain('confirm with --pack signed:partial');
    const delegated = await run('--delegate');
    expect(delegated.code).toBe(EXIT_OK);
    expect(launch).toMatchObject({ agent: 'keyed' });
    expect(delegated.err).toContain('--delegate leaves them out');
    // Named on the command line, the team runs, with what its usage reports leave out.
    const confirmed = await run('--pack', 'signed:partial');
    expect(confirmed.code).toBe(EXIT_OK);
    expect(confirmed.err).toContain('partial reports output tokens only');
  });

  it('ui --home starts in neutral home and --restore brings back the last recorded conversation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'genaicode-home-cli-'));
    dirs.push(root);
    const env = { PATH: pathWith('alpha-cli'), HOME: root, GENAICODE_HOME: join(root, '.genaicode') };
    const alpha = {
      ...fakeAgent('alpha', []),
      capabilities: { resume: true, mcp: true },
      sessions: { name: 'alpha', where: 'local' as const, list: async () => [] },
    };
    const seen: UiLaunch[] = [];
    const loadUi = async () => ({
      runWeb: async (launch: UiLaunch) => (seen.push(launch), 0),
      runChat: async (launch: UiLaunch) => (seen.push(launch), 0),
    });

    expect(
      await main(environment({ argv: ['ui', '--home'], agents: [alpha], env, cwd: '/unrelated', loadUi }).cli),
    ).toBe(EXIT_OK);
    const first = seen.pop()!;
    expect(first).toMatchObject({
      home: true,
      noProject: true,
      cwd: neutralHomeDir(env),
    });
    expect(first.continueFrom).toBeUndefined();

    await saveConversation(
      {
        id: 'conv-1',
        cwd: join(root, 'src', 'knights'),
        origin: 'topic',
        topicId: 't1',
        topicName: 'Knights',
        agent: 'alpha',
        source: 'alpha',
        sessionId: 'alpha-sess-9',
        updatedAt: Date.now(),
      },
      env,
    );
    expect(
      await main(
        environment({ argv: ['ui', '--home', '--restore'], agents: [alpha], env, cwd: '/unrelated', loadUi }).cli,
      ),
    ).toBe(EXIT_OK);
    expect(seen.pop()).toMatchObject({
      home: true,
      cwd: neutralHomeDir(env),
      agent: 'alpha',
      continueFrom: 'alpha-sess-9',
    });
  });
  it('runs Codex over its live driver in chat and ui, with or without a pack', async () => {
    const inspect = async (launch: UiLaunch) => {
      const codex = launch.agents.find((agent) => agent.name === 'codex');
      expect(codex?.capabilities).toMatchObject({ approvals: true, steer: true });
      // Muse stays headless there: its live session keeps the model it started with.
      expect(launch.agents.find((agent) => agent.name === 'muse')?.capabilities.steer).toBeFalsy();
      return 0;
    };
    const loadUi = async () => ({ runWeb: inspect, runChat: inspect });
    for (const argv of [['chat'], ['ui'], ['ui', '--pack', 'claude:codex', '--max-tokens', '40000']]) {
      expect(
        await main(
          environment({
            argv,
            env: { OPENAI_API_KEY: 'test-key', ANTHROPIC_API_KEY: 'test-key' },
            interactive: true,
            loadUi,
          }).cli,
        ),
      ).toBe(EXIT_OK);
    }
  });
  it('requires explicit billing and a budget before enabling pack tools', async () => {
    for (const mode of ['--pack', '--delegate']) {
      for (const [extra, message] of [
        [[], 'session budget'],
        [['--max-tokens', '1000'], 'API billing'],
      ] as const) {
        const test = environment({ argv: ['ui', mode, ...extra], env: { CLAUDE_CODE_OAUTH_TOKEN: 'subscription' } });
        expect(await main(test.cli)).toBe(EXIT_USAGE);
        expect(test.err()).toContain(message);
      }
    }
  });
  it('says what a named agent needs and runs an agent on its own sign-in only when it is named', async () => {
    let launch: UiLaunch | undefined;
    const capture = async (seen: UiLaunch) => {
      launch = seen;
      return 0;
    };
    const loadUi = async () => ({ runChat: capture, runWeb: capture });
    const keys = { ANTHROPIC_API_KEY: 'test-key', OPENAI_API_KEY: 'test-key' };
    const refused = async (argv: string[], env: NodeJS.ProcessEnv) => {
      const test = environment({ argv, env: { PATH: '', ...env }, loadUi });
      expect(await main(test.cli)).toBe(EXIT_USAGE);
      return test.err();
    };
    expect(await refused(['ui', '--pack', 'claude:codex', '--max-cost', '5'], keys)).toContain(
      'Agent "codex" needs --max-tokens',
    );
    const tokens = ['--max-tokens', '1000'];
    expect(await refused(['ui', '--pack', 'claude:cursor', ...tokens], keys)).toContain('CURSOR_API_KEY');
    for (const flags of [
      ['--pack', 'claude:antigravity'],
      ['--delegate', '-a', 'antigravity'],
    ]) {
      const namedAgy = environment({ argv: ['ui', ...flags, ...tokens], env: keys, loadUi });
      expect(await main(namedAgy.cli)).toBe(EXIT_OK);
      expect(namedAgy.err()).toContain('sign-in saved in agy');
    }
    const apiAgy = environment({
      argv: ['ui', '--pack', 'claude:antigravity', ...tokens],
      env: { ...keys, GEMINI_API_KEY: 'test-key' },
      loadUi,
    });
    expect(await main(apiAgy.cli)).toBe(EXIT_OK);
    expect(apiAgy.err()).not.toContain('sign-in saved in agy');
    expect(await refused(['ui', '--pack', 'claude:codex', ...tokens], {})).toContain('ANTHROPIC_API_KEY');
    expect(await refused(['ui', '--pack', 'claude:ghost', ...tokens], keys)).toContain('Unknown agent "ghost"');
    expect(await refused(['ui', '--pack', '-a', 'cursor', ...tokens], keys)).toContain('CURSOR_API_KEY');

    // Nobody named a team and no key is set: agents on their own sign-in do not join by themselves.
    const signedIn = pathWith('codex', 'copilot', 'agy');
    const bare = await refused(['ui', '--pack', ...tokens], { PATH: signedIn });
    expect(bare).toContain('API billing');
    expect(bare).toContain('--pack codex:copilot');
    // Named, they run, and only the team is offered.
    const named = environment({ argv: ['ui', '--pack', 'codex:copilot', ...tokens], env: { PATH: signedIn }, loadUi });
    expect(await main(named.cli)).toBe(EXIT_OK);
    expect(launch!.agents.map((agent) => agent.name)).toEqual(['pack', 'codex', 'copilot']);
    // With a key, a bare pack takes the agents billed through one.
    const billed = environment({
      argv: ['ui', '--pack', ...tokens],
      env: { PATH: pathWith('claude', 'codex', 'copilot', 'agy'), ...keys },
      loadUi,
    });
    expect(await main(billed.cli)).toBe(EXIT_OK);
    expect(launch!.agents.map((agent) => agent.name)).toEqual(['pack', 'claude', 'codex']);

    // Mistral Vibe reports no token usage: a budget cannot stop it, so it joins only by name, with a warning.
    const unmeteredEnv = {
      PATH: pathWith('claude', 'vibe'),
      ANTHROPIC_API_KEY: 'test-key',
      MISTRAL_API_KEY: 'test-key',
    };
    const quiet = environment({ argv: ['ui', '--pack', ...tokens], env: unmeteredEnv, loadUi });
    expect(await main(quiet.cli)).toBe(EXIT_OK);
    expect(launch!.agents.map((agent) => agent.name)).toEqual(['pack', 'claude']);
    const warned = environment({ argv: ['ui', '--pack', 'claude:vibe', ...tokens], env: unmeteredEnv, loadUi });
    expect(await main(warned.cli)).toBe(EXIT_OK);
    expect(launch!.agents.map((agent) => agent.name)).toEqual(['pack', 'claude', 'vibe']);
    expect(warned.err()).toContain('vibe reports no token usage');
    // With its key alone, --delegate has no agent to hand work to.
    expect(
      await refused(['ui', '--delegate', ...tokens], { PATH: pathWith('vibe'), MISTRAL_API_KEY: 'test-key' }),
    ).toContain('API billing');

    // --delegate starts on an agent billed through a key, not on the first installed sign-in.
    const both = pathWith('codex', 'cursor-agent');
    const delegate = ['ui', '--delegate', ...tokens];
    const started = environment({ argv: delegate, env: { PATH: both, CURSOR_API_KEY: 'test-key' }, loadUi });
    expect(await main(started.cli)).toBe(EXIT_OK);
    expect(launch!.agent).toBe('cursor');
    const chosen = environment({
      argv: [...delegate, '-a', 'codex'],
      env: { PATH: both, CURSOR_API_KEY: 'test-key' },
      loadUi,
    });
    expect(await main(chosen.cli)).toBe(EXIT_OK);
    expect(launch!.agent).toBe('codex');
    expect(await refused(delegate, { PATH: pathWith('codex'), CURSOR_API_KEY: 'test-key' })).toContain(
      'Choose the agent with -a',
    );

    // A saved team that names an agent without its key says so, and where the name comes from.
    const project = mkdtempSync(join(tmpdir(), 'genaicode-team-'));
    dirs.push(project);
    mkdirSync(join(project, '.genaicode'));
    writeFileSync(join(project, '.genaicode', 'pack.json'), JSON.stringify({ lead: 'claude', members: ['cursor'] }));
    const saved = await refused(['ui', '--pack', ...tokens, '-C', project], { PATH: pathWith('claude'), ...keys });
    expect(saved).toContain('CURSOR_API_KEY');
    expect(saved).toContain('.genaicode/pack.json');
  });
  it('parses --agent-mcp for chat and ui', () => {
    expect(parseCli(['ui', '--agent-mcp'])).toMatchObject({ kind: 'ui', agentMcp: true });
    expect(parseCli(['chat'])).not.toHaveProperty('agentMcp');
  });
  it('opens the requested pack in either chat and keeps the original session sources', async () => {
    const lead = { ...fakeAgent('lead', []), capabilities: { mcp: true } };
    const worker = fakeAgent('worker', []);
    const agents = [lead, worker];
    const inspect = async (launch: UiLaunch) => {
      expect(launch.agent).toBe('pack');
      expect(launch.agents[0]).toMatchObject({ name: 'pack', command: lead.command });
      expect(launch.sessionAgents).toEqual(agents);
      if (launch.sessionTools) {
        expect(launch.towerInbox?.proposalTool.name).toBe('propose_session_message');
        expect(launch.sessionTools.map((t) => t.name)).not.toContain('propose_session_message');
      } else expect(launch.towerInbox).toBeUndefined();
      return 0;
    };
    const loadUi = async () => ({ runChat: inspect, runWeb: inspect });
    for (const kind of ['chat', 'ui', 'tower']) {
      const argv = [kind, '--pack', 'lead:worker,worker', '--max-parallel', '2', '--max-tokens', '40000'];
      expect(parseCli(argv)).toMatchObject({ pack: { lead: 'lead', members: ['worker'], maxParallel: 2 } });
      expect(await main(environment({ argv, agents, interactive: true, loadUi }).cli)).toBe(EXIT_OK);
    }
    for (const args of [
      ['--pack', 'a:'],
      ['--pack', 'a:b:extra'],
      ['--pack', 'a:b', '-a', 'c'],
      ['--max-parallel', '2'],
      ['--pack', 'a:b', '--max-parallel', '0'],
      ['--max-tasks', '10'],
      ['--pack', 'a:b', '--max-tasks', '0'],
      ['--delegate', '--max-tasks', '0'],
      ['--verify', 'npm test'],
      ['--pack', '--verify', '  '],
    ])
      expect(() => parseCli(['ui', ...args])).toThrow(UsageError);
    expect(parseCli(['ui', '--pack', 'a:b', '--max-tasks', '12'])).toMatchObject({
      pack: { lead: 'a', members: ['b'], maxTasksPerTurn: 12 },
      maxTasksPerTurn: 12,
    });
    expect(parseCli(['ui', '--delegate', '--max-tasks', '15'])).toMatchObject({
      delegate: true,
      maxTasksPerTurn: 15,
    });
    for (const spec of ['lead:unknown', 'worker:lead']) {
      expect(
        await main(environment({ argv: ['ui', '--pack', spec, '--max-tokens', '40000'], agents, loadUi }).cli),
      ).toBe(EXIT_USAGE);
    }
  });

  it('lets every MCP agent delegate to the installed ones with --delegate', async () => {
    expect(parseCli(['ui', '--sessions', '--delegate'])).toMatchObject({ kind: 'ui', delegate: true });
    expect(parseCli(['ui'])).not.toHaveProperty('delegate');
    expect(() => parseCli(['ui', '--delegate', '--pack'])).toThrow(UsageError);
    const plain = fakeAgent('plain', []);
    const lead = { ...fakeAgent('lead', []), capabilities: { mcp: true } };
    const missing = { ...fakeAgent('missing', []), capabilities: { mcp: true } };
    const agents = [plain, lead, missing];
    const bin = pathWith(plain.command, lead.command);
    let launch: UiLaunch | undefined;
    const capture = async (seen: UiLaunch) => {
      launch = seen;
      return 0;
    };
    const loadUi = async () => ({ runChat: capture, runWeb: capture });
    const argv = ['ui', '--delegate', '--max-tokens', '40000'];
    expect(await main(environment({ argv, agents, env: { PATH: bin }, loadUi }).cli)).toBe(EXIT_OK);
    expect(launch!.agents.map((agent) => agent.name)).toEqual(['plain', 'lead', 'missing']);
    expect(launch!.agents[0]).toBe(plain);
    expect(launch!.agents[1]).not.toBe(lead);
    expect(launch!.agents[1]).toMatchObject({ name: 'lead', command: lead.command, capabilities: { mcp: true } });
    const mcp = ['ui', '--delegate', '--max-tokens', '40000', '--mcp', 'pack=http://127.0.0.1:1/mcp'];
    const clash = environment({ argv: mcp, agents, env: { PATH: bin }, loadUi });
    expect(await main(clash.cli)).toBe(EXIT_USAGE);
    expect(clash.err()).toContain('--delegate provides an MCP server named "pack"');
  });

  it('auto-assembles a pack from installed agents when --pack is passed without a value', async () => {
    expect(parseCli(['ui', '--pack', '--verify', 'node --test'])).toMatchObject({
      pack: { auto: true },
      verify: 'node --test',
    });
    expect(parseCli(['ui', '--pack'])).toMatchObject({ kind: 'ui', pack: { auto: true } });
    expect(parseCli(['chat', '--pack', '--web', '--max-parallel', '3'])).toMatchObject({
      kind: 'chat',
      web: true,
      pack: { auto: true, maxParallel: 3 },
    });
    expect(parseCli(['tower', '--pack', '-a', 'second'])).toMatchObject({
      kind: 'tower',
      agent: 'second',
      pack: { auto: true },
    });
    expect(parseCli(['ui', '-a', 'second', '--pack'])).toMatchObject({
      kind: 'ui',
      agent: 'second',
      pack: { auto: true },
    });
    // `--pack` as the value of another string flag stays a value, not bare `--pack`.
    expect(parseCli(['ui', '--model=--pack'])).toMatchObject({ kind: 'ui', model: '--pack' });
    expect(parseCli(['ui', '--model=--pack'])).not.toHaveProperty('pack');
    expect(parseCli(['ui', '-ym--pack'])).toMatchObject({ kind: 'ui', approveAll: true, model: '--pack' });
    expect(parseCli(['ui', '-ym--pack'])).not.toHaveProperty('pack');
    for (const args of [
      ['-m', '--pack'],
      ['-ym', '--pack'],
      ['--pack='],
      ['--pack', 'onlylead'],
      ['--pack', '--max-parallel', '0'],
      ['--pack', 'a:b', '--pack'],
      ['--pack', '--pack', 'a:b'],
    ])
      expect(() => parseCli(['ui', ...args])).toThrow(UsageError);

    const plain = fakeAgent('plain', []);
    const lead = { ...fakeAgent('lead', []), capabilities: { mcp: true } };
    const second = { ...fakeAgent('second', []), capabilities: { mcp: true } };
    const missing = { ...fakeAgent('missing', []), capabilities: { mcp: true } };
    const agents = [plain, lead, second, missing];
    const bin = pathWith(plain.command, lead.command, second.command);

    const launches: UiLaunch[] = [];
    const loadUi = async () => {
      const capture = async (launch: UiLaunch) => {
        launches.push(launch);
        return 0;
      };
      return { runChat: capture, runWeb: capture };
    };

    expect(
      await main(
        environment({ argv: ['ui', '--pack', '--max-tokens', '40000'], agents, env: { PATH: bin }, loadUi }).cli,
      ),
    ).toBe(EXIT_OK);
    expect(launches[0]).toMatchObject({
      agent: 'pack',
      startupNotice: 'Pack: lead leads · members: plain, lead, second.',
    });
    expect(launches[0]!.agents[0]).toMatchObject({ name: 'pack', command: lead.command });

    expect(
      await main(
        environment({
          argv: ['chat', '--pack', '-a', 'second', '--max-tokens', '40000'],
          agents,
          env: { PATH: bin },
          interactive: true,
          loadUi,
        }).cli,
      ),
    ).toBe(EXIT_OK);
    expect(launches[1]).toMatchObject({
      agent: 'pack',
      startupNotice: 'Pack: second leads · members: plain, lead, second.',
    });
    expect(launches[1]!.agents[0]).toMatchObject({ name: 'pack', command: second.command });

    const nonMcpLead = environment({
      argv: ['ui', '--pack', '-a', 'plain', '--max-tokens', '40000'],
      agents,
      env: { PATH: bin },
      loadUi,
    });
    expect(await main(nonMcpLead.cli)).toBe(EXIT_USAGE);
    expect(nonMcpLead.err()).toContain('does not support MCP');

    const unknownLead = environment({
      argv: ['ui', '--pack', '-a', 'ghost', '--max-tokens', '40000'],
      agents,
      env: { PATH: bin },
      loadUi,
    });
    expect(await main(unknownLead.cli)).toBe(EXIT_USAGE);
    expect(unknownLead.err()).toContain('Unknown agent "ghost"');

    const onlyPlain = pathWith(plain.command);
    const noMcp = environment({
      argv: ['ui', '--pack', '--max-tokens', '40000'],
      agents,
      env: { PATH: onlyPlain },
      loadUi,
    });
    expect(await main(noMcp.cli)).toBe(EXIT_USAGE);
    expect(noMcp.err()).toContain('No installed agent with MCP support found for --pack');
  });
  it('shares the app’s saved roster between project pack entries and keeps explicit choices', async () => {
    const root = mkdtempSync(join(tmpdir(), 'genaicode-project-team-'));
    dirs.push(root);
    const cwd = join(root, 'project');
    mkdirSync(cwd);
    const agents = ['first', 'second', 'worker'].map((name) => ({
      ...fakeAgent(name, []),
      command: process.execPath,
      capabilities: { mcp: true },
    }));
    let last: UiLaunch;
    const capture = async (launch: UiLaunch) => {
      last = launch;
      return 0;
    };
    const start = async (argv: string[]) => {
      const { cli, err } = environment({
        cwd,
        agents,
        env: { HOME: root },
        interactive: true,
        argv: [...argv, '--max-tokens', '40000'],
        loadUi: async () => ({ runWeb: capture, runChat: capture }),
      });
      const code = await main(cli);
      return { code, error: err(), launch: last };
    };
    const desktop = await start(['ui', '--home', '--sessions']);
    expect(desktop.launch).not.toHaveProperty('sessionSend');
    expect(desktop.launch.sessionTools?.map((t) => t.name)).toContain('agent_limits');
    expect(desktop.launch.sessionTools?.map((t) => t.name)).not.toContain('sessions_send');
    expect(desktop.code, desktop.error).toBe(EXIT_OK);
    await desktop.launch.projectTeams!.save(cwd, { lead: 'second', members: ['worker'] });
    for (const command of ['ui', 'chat']) {
      const { launch } = await start([command, '--pack']);
      expect(launch.startupNotice).toBe('Project pack: second leads · members: worker.');
    }
    expect((await start(['ui', '--delegate'])).launch.agent).toBe('second');
    expect((await start(['ui', '--pack', '-a', 'first'])).launch.startupNotice).toBe(
      'Project pack: first leads · members: worker.',
    );
    expect((await start(['ui', '--pack', 'first:second'])).launch.agents[0].name).toBe('pack');
    const file = join(cwd, '.genaicode', 'pack.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ lead: 'second', members: ['worker'] });
    writeFileSync(file, 'broken');
    expect(await start(['ui', '--pack'])).toMatchObject({
      code: EXIT_USAGE,
      error: expect.stringContaining('Invalid JSON'),
    });
    expect((await start(['ui', '--pack', 'first:worker'])).code).toBe(EXIT_OK);
  });

  it('parses run options', () => {
    expect(
      parseCli(['run', '-a', 'codex', '--timeout', '90', '--max-turns', '5', '--verify', 'npm test', 'fix', 'it']),
    ).toEqual({
      kind: 'run',
      prompt: 'fix it',
      agent: 'codex',
      cwd: undefined,
      model: undefined,
      effort: undefined,
      maxTurns: 5,
      resume: undefined,
      timeoutMs: 90_000,
      verify: 'npm test',
      maxRepairs: 2,
      json: false,
    });
  });

  it('parses --resume', () => {
    expect(parseCli(['run', '-r', 'abc', 'go on'])).toMatchObject({ resume: 'abc', prompt: 'go on' });
    // `--help` after any command: the help.
    expect(parseCli(['sessions', '--help'])).toEqual({ kind: 'help' });
    expect(parseCli(['hooks', 'install', '-h'])).toEqual({ kind: 'help' });
    // After `--` it is the prompt's.
    expect(parseCli(['run', '--', 'explain', '-h'])).toMatchObject({ kind: 'run', prompt: 'explain -h' });
  });

  it('streams sessions send using the original agent and directory, including a prompt from stdin', async () => {
    const dir = pathWith('owner-cli');
    const agent = {
      ...fakeAgent('owner', [{ events: [{ type: 'message', text: 'Done.' }], result: completed }]),
      capabilities: { resume: true, permissions: { sandbox: ['read-only'] as const } },
      sessions: {
        name: 'owner',
        where: 'local' as const,
        list: async () => [
          {
            source: 'owner',
            agent: 'owner',
            where: 'local' as const,
            id: 'abcdefgh-1',
            cwd: dir,
            state: 'waiting' as const,
            updatedAt: 1,
          },
        ],
      },
    };
    const { cli, out } = environment({
      argv: ['sessions', 'send', 'abcdefgh', '--sandbox', 'read-only'],
      agents: [agent],
      env: { GENAICODE_HOME: dir },
      readStdin: async () => 'Go\non.',
    });
    expect(await main(cli)).toBe(EXIT_OK);
    expect(agent.tasks[0]).toMatchObject({
      cwd: dir,
      resume: 'abcdefgh-1',
      prompt: 'Go\non.',
      permissions: { sandbox: 'read-only' },
    });
    expect(out()).toBe('Done.\n');
    expect(() => parseCli(['sessions', 'send', 'id', '--sandbox', 'other'])).toThrow(UsageError);
    expect(parseCli(['sessions', 'send', '--detach', '--', 'id', '-h'])).toMatchObject({
      kind: 'send',
      detach: true,
      prompt: '-h',
    });
  });

  it('refuses sessions send from a shell an agent runs unless forced', async () => {
    const agent = fakeAgent('owner', []);
    const inside = environment({
      argv: ['sessions', 'send', 'abcdefgh', 'Go on.'],
      agents: [agent],
      env: { PATH: '', CLAUDECODE: '1' },
    });
    expect(await main(inside.cli)).toBe(EXIT_USAGE);
    expect(inside.err()).toContain('CLAUDECODE');
    expect(agent.tasks).toEqual([]);
    const forced = environment({
      argv: ['sessions', 'send', 'abcdefgh', '--force', 'Go on.'],
      agents: [agent],
      env: { PATH: '', GEMINI_CLI: '1', GENAICODE_HOME: pathWith('forced-cli') },
    });
    // Past the guard: the session lookup answers, not the refusal.
    await main(forced.cli);
    expect(forced.err()).not.toContain('coding agent');
  });

  it('parses chat --web and its port, and keeps --web off ui', () => {
    expect(parseCli(['chat', '--web', '--port', '4000'])).toMatchObject({ kind: 'chat', web: true, port: 4000 });
    expect(parseCli(['ui', '--no-open'])).toMatchObject({ kind: 'ui', web: false, open: false });
    expect(() => parseCli(['ui', '--web'])).toThrow(UsageError);
    expect(parseCli(['tower', '--web', '-a', 'codex', '--port', '4000'])).toMatchObject({
      kind: 'tower',
      sessions: true,
      web: true,
      agent: 'codex',
      port: 4000,
    });
    expect(() => parseCli(['tower', '--exit-with-stdin'])).toThrow(UsageError);
  });

  it('opens the tower in the terminal with the same local and MCP index, leaving ordinary chats opt-in', async () => {
    const launches: UiLaunch[] = [];
    const loadUi = async () => ({
      runChat: async (launch: UiLaunch) => {
        launches.push(launch);
        return 0;
      },
      runWeb: async () => {
        throw new Error('expected the terminal');
      },
    });
    const agent = { ...fakeAgent('alpha', []), capabilities: { mcp: true } };
    const options = { interactive: true, agents: [agent], loadUi };
    for (const argv of [['tower'], ['chat', '--sessions'], ['chat']]) {
      expect(await main(environment({ ...options, argv }).cli)).toBe(EXIT_OK);
    }
    const [tower, indexed, plain] = launches;
    expect(tower!.waitingOnStart).toBe(true);
    expect(tower!.task?.mcpServers).toMatchObject([{ name: 'sessions' }]);
    expect(tower!.sessionTools?.map((tool) => tool.name)).toContain('sessions_waiting');
    expect(indexed!.sessionTools?.map((tool) => tool.name)).toContain('sessions_read');
    expect(indexed!.waitingOnStart).toBeUndefined();
    expect(plain!.sessionTools).toBeUndefined();
    const batch = environment({ ...options, interactive: false, argv: ['tower'] });
    expect(await main(batch.cli)).toBe(EXIT_USAGE);
    expect(batch.err()).toContain('tower needs a terminal');
  });

  it('parses --mcp name=url for chat and ui', () => {
    expect(parseCli(['ui', '--mcp', 'game=http://127.0.0.1:7777/mcp', '--mcp', 'b=https://x.dev/mcp'])).toMatchObject({
      mcpServers: [
        { name: 'game', url: 'http://127.0.0.1:7777/mcp' },
        { name: 'b', url: 'https://x.dev/mcp' },
      ],
    });
    expect(parseCli(['chat'])).toMatchObject({ mcpServers: [] });
    expect(parseCli(['ui', '--exit-with-stdin'])).toMatchObject({ exitWithStdin: true });
    expect(parseCli(['ui', '--sessions', '--no-project'])).toMatchObject({ noProject: true, sessions: true });
    expect(parseCli(['ui', '--home'])).toMatchObject({ home: true, noProject: true, sessions: true });
    expect(parseCli(['ui', '--sessions', '--home', '--no-open', '--exit-with-stdin'])).toMatchObject({
      home: true,
      noProject: true,
      sessions: true,
      open: false,
      exitWithStdin: true,
    });
    expect(() => parseCli(['ui', '--home', '--cwd', '/tmp'])).toThrow('--home and --cwd do not go together');
    expect(() => parseCli(['chat', '--home'])).toThrow();
    expect(() => parseCli(['ui', '--no-project'])).toThrow('--no-project goes with --sessions');
    expect(() => parseCli(['chat', '--sessions', '--no-project'])).toThrow();
    expect(() => parseCli(['chat', '--exit-with-stdin'])).toThrow(UsageError);
    expect(() => parseCli(['ui', '--mcp', 'game'])).toThrow(UsageError);
  });

  it('gives ui --mcp servers to the MCP-capable agents only', async () => {
    const launches: UiLaunch[] = [];
    const loadUi = async () => ({
      runChat: async () => 0,
      runWeb: async (launch: UiLaunch) => (launches.push(launch), 0),
    });
    const stub = (name: string, mcp: boolean): CodingAgent => ({
      name,
      command: name,
      capabilities: { mcp },
      run: () => {
        throw new Error('not run');
      },
    });
    const [plain, mcp] = [stub('plain', false), stub('mcp', true)];
    const argv = ['ui', '--mcp', 'game=http://127.0.0.1:7777/mcp'];
    const { cli } = environment({ argv, agents: [plain, mcp], loadUi });
    expect(await main(cli)).toBe(EXIT_OK);
    expect(launches[0]!.agents.map((agent) => agent.name)).toEqual(['mcp']);
    expect(launches[0]!.task).toEqual({ mcpServers: [{ name: 'game', url: 'http://127.0.0.1:7777/mcp' }] });

    const refused = environment({ argv: [...argv, '-a', 'plain'], agents: [plain, mcp], loadUi });
    expect(await main(refused.cli)).toBe(EXIT_USAGE);
    expect(refused.err()).toContain('does not support MCP servers');
  });

  it('offers ui the session index for the agents found here, added on request', async () => {
    const launches: UiLaunch[] = [];
    const loadUi = async () => ({
      runChat: async () => 0,
      runWeb: async (launch: UiLaunch) => (launches.push(launch), 0),
    });
    const cursor: CodingAgent = {
      name: 'cursor',
      command: 'cursor',
      capabilities: { mcp: true },
      run: () => {
        throw new Error('not run');
      },
    };
    const home = mkdtempSync(join(tmpdir(), 'genaicode-home-'));
    dirs.push(home);
    const env = { PATH: pathWith('cursor'), HOME: home };
    const { cli } = environment({ argv: ['ui'], agents: [cursor], loadUi, env });
    expect(await main(cli)).toBe(EXIT_OK);
    const tools = launches[0]!.agentTools!;
    const file = join(home, '.cursor', 'mcp.json');
    expect(await tools.list()).toEqual({
      durable: true,
      agents: [{ agent: 'cursor', installed: false, current: false, send: false, file }],
    });
    expect((await tools.change('cursor', true)).agents[0]).toMatchObject({ installed: true, current: true });
    expect(JSON.parse(readFileSync(file, 'utf8')).mcpServers.genaicode.args).toContain('sessions');
    await expect(tools.change('codex', true)).rejects.toThrow('codex is not an agent found here.');
    expect((await tools.change('cursor', false)).agents[0]).toMatchObject({ installed: false });
  });

  it('gives chat --sessions the session index of every agent as an MCP server', async () => {
    expect(parseCli(['chat', '--sessions'])).toMatchObject({ sessions: true });
    expect(parseCli(['ui'])).not.toHaveProperty('sessions');
    const launches: UiLaunch[] = [];
    let listed: string | undefined;
    let told: string | undefined;
    const loadUi = async () => ({
      runChat: async () => 0,
      runWeb: async (launch: UiLaunch) => {
        launches.push(launch);
        const server = launch.task!.mcpServers![0] as { url: string; headers: Record<string, string> };
        const response = await fetch(server.url, {
          method: 'POST',
          headers: { ...server.headers, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sessions_waiting' } }),
        });
        const hello = await fetch(server.url, {
          method: 'POST',
          headers: { ...server.headers, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }),
        });
        told = ((await hello.json()) as { result: { instructions?: string } }).result.instructions;
        listed = ((await response.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
        return 0;
      },
    });
    const home = mkdtempSync(join(tmpdir(), 'genaicode-index-'));
    dirs.push(home);
    const stub = (name: string, mcp: boolean): CodingAgent => ({
      name,
      command: name,
      capabilities: { mcp },
      sessions: {
        name,
        where: 'local',
        list: async () => [
          { source: name, agent: name, id: `${name}-1`, where: 'local', state: 'waiting', updatedAt: Date.now() },
        ],
      },
      run: () => {
        throw new Error('not run');
      },
    });
    const agents = [stub('plain', false), stub('mcp', true)];
    const { cli } = environment({ argv: ['ui', '--sessions'], env: { HOME: home, PATH: '' }, agents, loadUi });
    expect(await main(cli)).toBe(EXIT_OK);
    expect(launches[0]!.agents.map((agent) => agent.name)).toEqual(['mcp']);
    expect(launches[0]!.task!.mcpServers).toMatchObject([{ name: 'sessions' }]);
    // The Sessions view and /continue read every store too.
    expect(launches[0]!.sessionSources!.map((source) => source.name)).toEqual(['plain', 'mcp']);
    // The agent without MCP cannot be chatted with here, but its sessions are in the index.
    // The agent is told to ask the index, not its own session listing.
    expect(told).toContain('use sessions_waiting first');
    expect(listed).toContain('- plain [plain-1](genaicode-session:plain/plain-1)');
    expect(listed).toContain('- mcp [mcp-1](genaicode-session:mcp/mcp-1)');

    const refused = environment({ argv: ['ui', '--sessions', '-a', 'plain'], agents, loadUi });
    expect(await main(refused.cli)).toBe(EXIT_USAGE);
    expect(refused.err()).toContain('(--sessions)');

    const twice = environment({
      argv: ['chat', '--sessions', '--mcp', 'sessions=http://127.0.0.1:1/mcp'],
      agents,
      loadUi,
      interactive: true,
    });
    expect(await main(twice.cli)).toBe(EXIT_USAGE);
    expect(twice.err()).toContain('named "sessions"');
  });

  it('treats a missing or "-" prompt as stdin', () => {
    expect(parseCli(['run'])).toMatchObject({ prompt: undefined });
    expect(parseCli(['run', '-'])).toMatchObject({ prompt: undefined });
  });

  it('rejects unknown commands, flags, and bad numbers', () => {
    expect(() => parseCli(['serve'])).toThrow(UsageError);
    expect(() => parseCli(['run', '--nope', 'x'])).toThrow(UsageError);
    expect(() => parseCli(['run', '--timeout', 'soon', 'x'])).toThrow(/--timeout/);
    expect(() => parseCli(['agents', 'extra'])).toThrow(UsageError);
  });
});

describe('genaicode CLI', () => {
  it('prints help with support, bug reports and the 1.x fallback', async () => {
    const { cli, out } = environment({ argv: [] });
    expect(await main(cli)).toBe(EXIT_OK);
    expect(out()).toBe(helpText);
    expect(out()).toContain(supportHelp);
    expect(out()).toContain('npx genaicode@1');
    expect(out()).toContain('github.com/gtanczyk/genaicode/tree/1.x');
  });

  it('exits 2 on a usage error', async () => {
    const { cli, err } = environment({ argv: ['frobnicate'] });
    expect(await main(cli)).toBe(EXIT_USAGE);
    expect(err()).toContain('Unknown command: frobnicate');
  });

  it('lists agents with their install state', async () => {
    const { cli, out } = environment({
      argv: ['agents', '--json'],
      env: { PATH: pathWith('beta-cli') },
      agents: [fakeAgent('alpha', []), fakeAgent('beta', [])],
    });
    expect(await main(cli)).toBe(EXIT_OK);
    const rows = out()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(rows[0]).toEqual({ name: 'alpha', command: 'alpha-cli', path: null });
    expect(rows[1]).toMatchObject({ name: 'beta', command: 'beta-cli' });
    expect(rows[1].path).toMatch(/beta-cli$/);
  });

  it('runs the first installed agent and prints text once', async () => {
    const alpha = fakeAgent('alpha', []);
    const beta = fakeAgent('beta', [
      {
        events: [
          { type: 'tool-start', name: 'shell', input: { command: 'ls -la' } },
          { type: 'text-delta', text: 'Hel' },
          { type: 'text-delta', text: 'lo' },
          { type: 'message', text: 'Hello' },
          { type: 'file-change', paths: ['a.ts'] },
        ],
        result: completed,
      },
    ]);
    const { cli, out, err } = environment({
      argv: ['run', '--timeout', '5', 'say', 'hi'],
      env: { PATH: pathWith('beta-cli') },
      agents: [alpha, beta],
    });
    expect(await main(cli)).toBe(EXIT_OK);
    expect(alpha.tasks).toEqual([]);
    expect(beta.tasks[0]).toMatchObject({ prompt: 'say hi', cwd: '/work', timeoutMs: 5000 });
    expect(out()).toBe('Hello\n');
    expect(err()).toContain('› shell ls -la');
    expect(err()).toContain('✎ a.ts');
    expect(err()).toContain('beta: completed');
  });

  it('reads the prompt from stdin and streams JSON events', async () => {
    const agent = fakeAgent('alpha', [{ events: [{ type: 'message', text: 'ok' }], result: completed }]);
    const { cli, out, err } = environment({
      argv: ['run', '--agent', 'alpha', '--json', '-C', 'sub'],
      agents: [agent],
      readStdin: async () => '  from stdin \n',
    });
    expect(await main(cli)).toBe(EXIT_OK);
    expect(agent.tasks[0]).toMatchObject({ prompt: 'from stdin', cwd: '/work/sub' });
    expect(
      out()
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).type),
    ).toEqual(['message', 'done']);
    expect(err()).toBe('');
  });

  it('fails clearly without a prompt, an unknown agent, or any installed agent', async () => {
    const none = environment({ argv: ['run'], agents: [fakeAgent('alpha', [])] });
    expect(await main(none.cli)).toBe(EXIT_USAGE);
    expect(none.err()).toContain('No prompt');

    const unknown = environment({ argv: ['run', '-a', 'zeta', 'x'], agents: [fakeAgent('alpha', [])] });
    expect(await main(unknown.cli)).toBe(EXIT_USAGE);
    expect(unknown.err()).toContain('Unknown agent "zeta". Known agents: alpha.');

    const missing = environment({ argv: ['run', 'x'], agents: [fakeAgent('alpha', [])] });
    expect(await main(missing.cli)).toBe(EXIT_USAGE);
    expect(missing.err()).toContain('Install one of: alpha-cli');
  });

  it('maps failed and aborted results to exit codes', async () => {
    const failed = environment({
      argv: ['run', '-a', 'alpha', 'x'],
      agents: [
        fakeAgent('alpha', [{ events: [], result: { ...completed, status: 'failed', ok: false, error: 'boom' } }]),
      ],
    });
    expect(await main(failed.cli)).toBe(EXIT_FAILED);
    expect(failed.err()).toContain('boom');

    const aborted = environment({
      argv: ['run', '-a', 'alpha', 'x'],
      agents: [fakeAgent('alpha', [{ events: [], result: { ...completed, status: 'aborted', ok: false } }])],
    });
    expect(await main(aborted.cli)).toBe(EXIT_ABORTED);
  });

  it('keeps genaicode run temporary unless the PR review is saved or resumed', async () => {
    for (const [flags, expected] of [
      [[], 'temporary'],
      [['--keep-session'], undefined],
      [['--resume', 'pr-1'], undefined],
    ] as const) {
      const agent = fakeAgent('codex', [{ events: [], result: completed }]);
      const { cli } = environment({ argv: ['run', '-a', 'codex', ...flags, 'review'], agents: [agent] });
      expect(await main(cli)).toBe(EXIT_OK);
      expect(agent.tasks[0]?.threadHistory).toBe(expected);
    }
  });

  it('sends a failed check back to the agent', async () => {
    const agent = fakeAgent('alpha', [{ events: [], result: completed }]);
    const checks: string[] = [];
    const { cli, err } = environment({
      argv: ['run', '-a', 'alpha', '--verify', 'npm test', 'add feature'],
      agents: [agent],
      runCheck: async (command, cwd) => {
        checks.push(`${command}@${cwd}`);
        return checks.length === 1 ? { exitCode: 1, output: 'expected 2, got 3' } : { exitCode: 0, output: '' };
      },
    });
    expect(await main(cli)).toBe(EXIT_OK);
    expect(checks).toEqual(['npm test@/work', 'npm test@/work']);
    expect(agent.tasks).toHaveLength(2);
    expect(agent.tasks[1].prompt).toContain('expected 2, got 3');
    expect(err()).toContain('verify: failed (exit 1)');
    expect(err()).toContain('verify: passed');
  });

  it('gives up after --max-repairs', async () => {
    const agent = fakeAgent('alpha', [{ events: [], result: completed }]);
    const { cli, out } = environment({
      argv: ['run', '-a', 'alpha', '--verify', 'false', '--max-repairs', '0', '--json', 'x'],
      agents: [agent],
      runCheck: async () => ({ exitCode: 1, output: 'nope' }),
    });
    expect(await main(cli)).toBe(EXIT_FAILED);
    expect(agent.tasks).toHaveLength(1);
    expect(out()).toContain('{"type":"verify","attempt":0,"ok":false,"exitCode":1}');
  });

  it('runs the default --verify command in a shell', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'genaicode-verify-'));
    dirs.push(dir);
    const agent = fakeAgent('alpha', [{ events: [], result: completed }]);
    const { cli } = environment({
      argv: ['run', '-a', 'alpha', '--verify', 'echo checked > marker && exit 3', '--max-repairs', '0', 'x'],
      cwd: dir,
      env: process.env,
      agents: [agent],
    });
    expect(await main(cli)).toBe(EXIT_FAILED);
    expect(readFileSync(join(dir, 'marker'), 'utf8').trim()).toBe('checked');
  });

  it.skipIf(process.platform === 'win32')('stops the shell runner and its test process on cancellation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'genaicode-check-stop-'));
    dirs.push(dir);
    writeFileSync(
      join(dir, 'test.cjs'),
      "require('node:fs').writeFileSync('pid', String(process.pid)); setInterval(() => {}, 1000);",
    );
    const stop = new AbortController();
    const { cli } = environment({
      argv: ['run', '-a', 'alpha', '--verify', 'node test.cjs && echo done', '--max-repairs', '0', 'x'],
      agents: [fakeAgent('alpha', [{ events: [], result: completed }])],
      cwd: dir,
      env: process.env,
      signal: stop.signal,
    });
    const running = main(cli);
    try {
      const pid = await vi.waitFor(() => Number(readFileSync(join(dir, 'pid'), 'utf8')));
      expect(pid).toBeGreaterThan(1);
      stop.abort();
      await running;
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
    } finally {
      stop.abort();
      await running;
    }
  });
});

describe('acp', () => {
  it('parses its options', () => {
    expect(parseCli(['acp', '-a', 'codex', '--effort', 'high', '-y'])).toEqual({
      kind: 'acp',
      agent: 'codex',
      model: undefined,
      effort: 'high',
      approveAll: true,
    });
    expect(() => parseCli(['acp', '--cwd', '/x'])).toThrow(UsageError);
  });

  it('serves the protocol on its input and output', async () => {
    const { PassThrough } = await import('node:stream');
    const input = new PassThrough();
    const { cli, out } = environment({ argv: ['acp'], input, agents: [fakeAgent('claude', [])] });
    const done = main(cli);
    input.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`);
    expect(await done).toBe(EXIT_OK);
    expect(JSON.parse(out())).toMatchObject({
      id: 1,
      result: { protocolVersion: 1, agentInfo: { name: 'genaicode' } },
    });
  });

  it('rejects an unknown agent', async () => {
    const { cli, err } = environment({ argv: ['acp', '-a', 'nope'], agents: [fakeAgent('claude', [])] });
    expect(await main(cli)).toBe(EXIT_USAGE);
    expect(err()).toContain('Unknown agent "nope"');
  });
});

describe('genaicode sessions doctor', () => {
  it('parses doctor and refuses options of the listing', () => {
    expect(parseCli(['sessions', 'doctor', '-a', 'codex', '--json'])).toEqual({
      kind: 'doctor',
      json: true,
      api: false,
      agent: 'codex',
    });
    expect(() => parseCli(['sessions', 'doctor', '--limit', '3'])).toThrow(UsageError);
    expect(() => parseCli(['sessions', 'nurse'])).toThrow(UsageError);
    expect(parseCli(['sessions', 'doctor', '--api'])).toMatchObject({ kind: 'doctor', api: true });
    expect(() => parseCli(['sessions', '--api'])).toThrow(UsageError);
  });

  it('prints counts per store and fails when one looks broken', async () => {
    const home = mkdtempSync(join(tmpdir(), 'genaicode-doctor-'));
    dirs.push(home);
    const listed = (prompt?: string) =>
      Array.from({ length: 6 }, (_, at) => ({
        source: 'alpha',
        agent: 'alpha',
        id: `s${at}`,
        where: 'local' as const,
        updatedAt: Date.now(),
        cwd: '/work',
        ...(prompt ? { lastPrompt: prompt } : {}),
      }));
    const run = async (prompt?: string) => {
      const agent = {
        ...fakeAgent('alpha', []),
        sessions: { name: 'alpha', where: 'local' as const, list: async () => listed(prompt) },
      };
      const { cli, out } = environment({
        argv: ['sessions', 'doctor'],
        env: { HOME: home, PATH: '' },
        agents: [agent],
      });
      return { code: await main(cli), out: out() };
    };
    const fine = await run('do it');
    expect(fine.code).toBe(EXIT_OK);
    expect(fine.out).toContain('alpha  not installed  ok');
    expect(fine.out).toContain('6 sessions: 6 with a prompt or title, 6 with a directory');
    const broken = await run();
    expect(broken.code).toBe(EXIT_FAILED);
    expect(broken.out).toContain('! only 0 of the 6 newest sessions have a prompt or a title');
  });
});

describe('genaicode sessions --waiting', () => {
  it('parses, and belongs to the listing only', () => {
    expect(parseCli(['sessions', '-w', '-n', '5'])).toMatchObject({ kind: 'sessions', waiting: true, limit: 5 });
    expect(parseCli(['sessions'])).not.toHaveProperty('waiting');
    expect(() => parseCli(['sessions', 'doctor', '--waiting'])).toThrow(UsageError);
    expect(() => parseCli(['sessions', 'mcp', '--waiting'])).toThrow(UsageError);
    expect(parseCli(['sessions', 'approve', 'abc'])).toEqual({ kind: 'answer', id: 'abc', behavior: 'allow' });
    expect(parseCli(['sessions', 'deny', 'abc', '-m', 'no'])).toEqual({
      kind: 'answer',
      id: 'abc',
      behavior: 'deny',
      message: 'no',
    });
    expect(() => parseCli(['sessions', 'approve'])).toThrow(UsageError);
    expect(() => parseCli(['sessions', 'approve', 'abc', '-m', 'x'])).toThrow(UsageError);
    expect(() => parseCli(['sessions', '-m', 'x'])).toThrow(UsageError);
  });

  it('lists what waits for you, approvals first, with the command that continues it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'genaicode-waiting-'));
    dirs.push(home);
    const now = Date.now();
    const listed = [
      { id: 'busy', state: 'active' as const, updatedAt: now - 1000, title: 'Working on it' },
      {
        id: 'reply',
        state: 'waiting' as const,
        updatedAt: now - 10 * 60 * 1000,
        title: 'Add CSV export',
        lastReply: 'Done.\nPush it?',
      },
      {
        id: 'asks',
        state: 'waiting' as const,
        waitingFor: 'approval' as const,
        waitingTool: 'Bash',
        updatedAt: now - 60 * 60 * 1000,
        lastPrompt: 'deploy',
      },
      { id: 'stale', state: 'waiting' as const, updatedAt: now - 30 * 24 * 60 * 60 * 1000, title: 'Old' },
    ].map((one) => ({ source: 'alpha', agent: 'alpha', where: 'local' as const, cwd: '/work/app', ...one }));
    const agent = {
      ...fakeAgent('alpha', []),
      sessions: {
        name: 'alpha',
        where: 'local' as const,
        list: async (query?: { since?: number }) =>
          listed.filter((one) => query?.since === undefined || one.updatedAt >= query.since),
      },
    };
    const run = async (...argv: string[]) => {
      const { cli, out } = environment({ argv: ['sessions', ...argv], env: { HOME: home, PATH: '' }, agents: [agent] });
      return { code: await main(cli), out: out() };
    };
    // A question its hook holds open for an answer from here.
    const asks = join(home, '.genaicode', 'asks');
    mkdirSync(asks, { recursive: true });
    const open = { id: '0123456789ab', agent: 'alpha', session: 'asks', tool: 'Bash', preview: 'npm run deploy' };
    writeFileSync(join(asks, `${open.id}.json`), JSON.stringify({ ...open, at: now, pid: process.pid }));
    const { code, out } = await run('--waiting');
    expect(code).toBe(EXIT_OK);
    expect(out).toContain('  ? Bash: npm run deploy\n    genaicode sessions approve 0123456789ab   (or: sessions deny');

    const answer = async (...argv: string[]) => {
      const { cli, out, err } = environment({ argv: ['sessions', ...argv], env: { HOME: home, PATH: '' } });
      return { code: await main(cli), out: out(), err: err() };
    };
    expect(await answer('deny', open.id, '-m', 'not today')).toMatchObject({ code: EXIT_OK, out: 'Denied.\n' });
    expect(JSON.parse(readFileSync(join(asks, `${open.id}.answer`), 'utf8'))).toEqual({
      behavior: 'deny',
      message: 'not today',
    });
    const again = await answer('approve', open.id);
    expect(again.code).toBe(EXIT_FAILED);
    expect(again.err).toContain('No open question 0123456789ab');
    expect(out).toMatch(/^2 sessions wait for you in the last 7d, 1 for approval, 1 asks you something now:/);
    expect(out.indexOf('asks to use Bash')).toBeLessThan(out.indexOf('Add CSV export'));
    expect(out).toContain('  asks: Done. Push it?\n  genaicode chat -a alpha -C /work/app -r reply\n');
    expect(out).not.toContain('Working on it');
    expect(out).not.toContain('Old');
    expect((await run('-w', '--since', '60d')).out).toContain('Old');
    expect((await run('-w', '-n', '1')).out).toMatch(/^1 session waits for you/);
    expect((await run('-w', '--since', '1m')).out).toBe('Nothing waits for you in the last 1m.\n');
  });

  it('limits shows what the agents last said of their plans, and keeps a status line input', async () => {
    expect(parseCli(['limits'])).toEqual({ kind: 'limits', action: 'show', json: false });
    expect(() => parseCli(['limits', 'record', '--json'])).toThrow(UsageError);
    expect(() => parseCli(['limits', 'reset'])).toThrow(UsageError);
    const home = mkdtempSync(join(tmpdir(), 'genaicode-limits-'));
    dirs.push(home);
    const env = { HOME: home, PATH: '' };
    const run = async (argv: string[], stdin?: string) => {
      const { cli, out } = environment({ argv, env });
      expect(await main({ ...cli, readStdin: async () => stdin })).toBe(0);
      return out();
    };
    expect(await run(['limits'])).toContain('No limits known yet');
    expect(await run(['limits', 'record'], 'not json')).toBe('');
    const resets = Math.round(Date.now() / 1000) + 2 * 3600;
    const line = await run(
      ['limits', 'record'],
      JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 61.6, resets_at: resets },
          seven_day: { used_percentage: 85, resets_at: resets + 86_400 },
        },
      }),
    );
    expect(line).toBe('5h 62% · 7d 85%\n');
    const shown = await run(['limits']);
    expect(shown).toMatch(/^claude\s+5h\s+62% used\s+resets in 2 h\s+\(read just now\)$/m);
    expect(shown).toMatch(/^\s+7d\s+85% used\s+resets in 26 h\s/m);
    const { limits } = JSON.parse(await run(['limits', '--json'])) as { limits: Record<string, unknown>[] };
    expect(limits).toMatchObject([
      { agent: 'claude', window: '5h', status: 'ok', usedPercent: 61.6, resetsAt: resets * 1000 },
      { agent: 'claude', window: '7d', status: 'warning', usedPercent: 85 },
    ]);
  });

  it('topics has an agent sort the unsorted sessions, keeps the answer, and lets you correct it', async () => {
    expect(parseCli(['topics'])).toEqual({ kind: 'topics', action: 'show', json: false });
    expect(parseCli(['topics', 'show', 'pack', '--since', '7d'])).toMatchObject({
      topic: 'pack',
      sinceMs: 7 * 86_400_000,
    });
    expect(parseCli(['topics', 'rename', 't1', 'Pack', 'mode'])).toMatchObject({ topic: 't1', name: 'Pack mode' });
    expect(parseCli(['topics', 'move', 'a', 'b', '--out'])).toEqual({
      kind: 'topics',
      action: 'move',
      ids: ['a', 'b'],
    });
    for (const bad of [
      ['topics', 'show'],
      ['topics', 'refresh', '--json'],
      ['topics', 'rename', 't1'],
      ['topics', 'merge', 't1'],
      ['topics', 'move', 'a'],
      ['topics', 'move', 'a', '--to', 't1', '--out'],
      ['topics', 'drop', 't1'],
    ]) {
      expect(() => parseCli(bad)).toThrow(UsageError);
    }
    const home = mkdtempSync(join(tmpdir(), 'genaicode-topics-'));
    dirs.push(home);
    const now = Date.now();
    const listed = [
      {
        id: 'one',
        updatedAt: now - 60_000,
        title: 'Pack mode: split work',
        state: 'waiting' as const,
        lastReply: 'Push it?',
      },
      { id: 'two', updatedAt: now - 3_600_000, firstPrompt: 'tray icon for the mac app' },
      { id: 'three', updatedAt: now - 7_200_000, title: 'Pack worktrees' },
      { id: 'old', updatedAt: now - 90 * 86_400_000, title: 'Long ago' },
    ].map((one) => ({ source: 'alpha', agent: 'alpha', where: 'local' as const, cwd: '/work/app', ...one }));
    const reply = (text: string) => ({ events: [], result: { ...completed, text, sessionId: 'sorting' } });
    const agent = {
      ...fakeAgent('alpha', [
        reply('{"topics":[{"name":"Pack mode","sessions":[1,3]},{"name":"Desktop app","sessions":[2]}]}'),
        reply('nothing useful'),
      ]),
      sessions: {
        name: 'alpha',
        where: 'local' as const,
        list: async (query?: { since?: number }) =>
          listed.filter((one) => query?.since === undefined || one.updatedAt >= query.since),
      },
    };
    const run = async (...argv: string[]) => {
      const { cli, out, err } = environment({
        argv: ['topics', ...argv],
        env: { HOME: home, PATH: '' },
        agents: [agent],
      });
      return { code: await main(cli), out: out(), err: err() };
    };
    expect((await run()).out).toBe(
      'No topics yet. "genaicode topics refresh" has an agent sort the 3 sessions of the last 30d.\n',
    );
    const first = await run('refresh', '-a', 'alpha', '-m', 'small');
    expect(first).toMatchObject({
      code: EXIT_OK,
      out: 'Sorted 3 sessions into 2 topics. See them with "genaicode topics".\n',
    });
    expect(agent.tasks[0]).toMatchObject({ model: 'small' });
    expect(agent.tasks[0]!.cwd).not.toBe('/work');
    expect(JSON.parse(readFileSync(join(home, '.genaicode', 'topics.json'), 'utf8'))).toMatchObject({
      runs: ['alpha:sorting'],
    });
    expect(agent.tasks[0]!.prompt).toContain('1  alpha  work/app  Pack mode: split work');
    expect(agent.tasks[0]!.prompt).not.toContain('Long ago');
    expect((await run('refresh', '-a', 'alpha')).out).toBe('Every session of the last 30d has a topic.\n');
    expect(agent.tasks).toHaveLength(1);

    const shown = (await run()).out.split('\n');
    expect(shown[0]).toMatch(/^● Pack mode\s+t1\s+alpha 2\s+1m ago\s+1 needs you$/);
    expect(shown[1]).toMatch(/^ {2}Desktop app\s+t2\s+alpha 1\s+1h ago$/);
    expect((await run('show', 'pack')).out).toMatch(
      /^Pack mode \(t1\): 2 sessions in the last 30d\n● alpha .* one\n {2}alpha .* three\n$/,
    );

    // A session of before joins on a wider look; an answer that cannot be read keeps nothing.
    const failed = await run('refresh', '-a', 'alpha', '--since', '26w');
    expect(failed.code).toBe(EXIT_FAILED);
    expect(failed.err).toContain('gave no topics that could be read');

    // A topic made while the agent was sorting keeps its id; the agent's new one gets another.
    const slow = {
      ...agent,
      run(): AgentRun {
        const result = (async () => {
          await run('move', 'two', '--to', 'Made meanwhile');
          return { ...completed, text: '{"topics":[{"name":"Archive","sessions":[1]}]}' };
        })();
        return { result, abort() {}, async *[Symbol.asyncIterator]() {} };
      },
    };
    const late = environment({
      argv: ['topics', 'refresh', '-a', 'alpha', '--since', '26w'],
      env: { HOME: home, PATH: '' },
      agents: [slow],
    });
    expect(await main(late.cli)).toBe(EXIT_OK);
    const kept = JSON.parse(readFileSync(join(home, '.genaicode', 'topics.json'), 'utf8')) as {
      topics: Array<{ id: string; name: string }>;
      sessions: Record<string, string>;
    };
    expect(kept.topics.slice(2)).toEqual([
      { id: 't3', name: 'Made meanwhile' },
      { id: 't4', name: 'Archive' },
    ]);
    expect(kept.sessions).toMatchObject({ 'alpha:two': 't3', 'alpha:old': 't4' });
    await run('move', 'two', '--to', 't2');
    await run('move', 'old', '--out');

    // Sessions of a claude.ai project need no agent, and `--again` starts over.
    listed.push({
      ...listed[0]!,
      id: 'relayed',
      updatedAt: now - 5000,
      project: { id: 'chan_1', name: 'Ink & Fury' },
    } as never);
    const sorted = agent.tasks.length;
    const own = await run('refresh', '-a', 'alpha');
    expect(own.err).toBe('1 session placed by the claude.ai project they came from.\n');
    expect(agent.tasks).toHaveLength(sorted);
    expect((await run('show', 'ink')).out).toContain('Ink & Fury (t');
    expect(parseCli(['topics', 'refresh', '--again'])).toMatchObject({ action: 'refresh', again: true });
    listed.pop();

    expect((await run('rename', 't2', 'Mac', 'app')).out).toBe('t2 is now "Mac app".\n');
    expect((await run('move', 'three', '--to', 'Worktrees')).out).toBe('1 session now in "Worktrees".\n');
    expect((await run('merge', 'worktrees', 'mac')).out).toBe('"Worktrees" is now part of "Mac app".\n');
    expect((await run('move', 'two', '--out')).out).toBe('1 session out of any topic.\n');
    expect((await run('merge', 'nope', 't1')).code).toBe(EXIT_FAILED);
    const json = JSON.parse((await run('--json')).out) as { topics: Array<Record<string, unknown>>; unsorted: number };
    expect(json.unsorted).toBe(1);
    expect(json.topics).toMatchObject([
      { id: 't1', name: 'Pack mode', asking: 1, sessions: [{ source: 'alpha', id: 'one' }] },
      { id: 't2', name: 'Mac app', asking: 0, sessions: [{ id: 'three' }] },
    ]);
  });

  it('--watch prints the waiting sessions again when they change, until its stdin closes', async () => {
    expect(parseCli(['sessions', '-w', '--json', '--watch', '--exit-with-stdin'])).toMatchObject({
      kind: 'sessions',
      watch: true,
      exitWithStdin: true,
    });
    expect(() => parseCli(['sessions', '--watch'])).toThrow(UsageError);
    expect(() => parseCli(['sessions', '-w', '--watch'])).toThrow(UsageError);
    expect(() => parseCli(['sessions', 'doctor', '--json', '-w', '--watch'])).toThrow(UsageError);
    expect(() => parseCli(['sessions', '-w', '--json', '--exit-with-stdin'])).toThrow(UsageError);

    const home = mkdtempSync(join(tmpdir(), 'genaicode-watch-'));
    dirs.push(home);
    const base = { source: 'alpha', agent: 'alpha', where: 'local' as const, cwd: '/work/app', lastReply: 'Ship it?' };
    const listed = [{ ...base, id: 'one', state: 'waiting' as const, updatedAt: Date.now() - 1000, title: 'First' }];
    let looks = 0;
    const agent = {
      ...fakeAgent('alpha', []),
      sessions: {
        name: 'alpha',
        where: 'local' as const,
        list: async () => {
          looks += 1;
          return [...listed];
        },
      },
    };
    const { PassThrough } = await import('node:stream');
    const input = new PassThrough();
    const { cli, out } = environment({
      argv: ['sessions', '--waiting', '--json', '--watch', '--exit-with-stdin'],
      env: { HOME: home, PATH: '' },
      agents: [agent],
    });
    const done = main({ ...cli, input, watchEveryMs: 5 });
    const lines = () =>
      out()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { sessions: { id: string }[] });
    await vi.waitFor(() => expect(looks).toBeGreaterThan(3));
    // Nothing changed: one line, however often it looked.
    expect(lines().map((line) => line.sessions.map((one) => one.id))).toEqual([['one']]);
    listed.push({ ...base, id: 'two', state: 'waiting' as const, updatedAt: Date.now(), title: 'Second' });
    // One that only finished its turn, and a question left for a week: neither asks now.
    listed.push({
      ...base,
      id: 'done',
      state: 'waiting' as const,
      updatedAt: Date.now(),
      title: 'Third',
      lastReply: 'Done.',
    });
    listed.push({
      ...base,
      id: 'old',
      state: 'waiting' as const,
      updatedAt: Date.now() - 7 * 24 * 3600_000,
      title: 'Old',
    });
    await vi.waitFor(() => expect(lines()).toHaveLength(2));
    expect(
      lines()[1]!
        .sessions.map((one) => one.id)
        .sort(),
    ).toEqual(['one', 'two']);
    input.end();
    expect(await done).toBe(EXIT_OK);

    // With topics kept, a line names each session's topic and counts the topics.
    mkdirSync(join(home, '.genaicode'), { recursive: true });
    writeFileSync(
      join(home, '.genaicode', 'topics.json'),
      JSON.stringify({ topics: [{ id: 't1', name: 'Pack mode' }], sessions: { 'alpha:one': 't1' } }),
    );
    const third = new PassThrough();
    const sorted = environment({
      argv: ['sessions', '--waiting', '--json', '--watch', '--exit-with-stdin'],
      env: { HOME: home, PATH: '' },
      agents: [agent],
    });
    const topical = main({ ...sorted.cli, input: third, watchEveryMs: 5 });
    await vi.waitFor(() => expect(sorted.out()).toContain('\n'));
    third.end();
    expect(await topical).toBe(EXIT_OK);
    const line = JSON.parse(sorted.out().split('\n')[0]!) as {
      sessions: { id: string; topic?: string }[];
      topics: object[];
    };
    expect(line.sessions.map(({ id, topic }) => [id, topic]).sort()).toEqual([
      ['one', 'Pack mode'],
      ['two', undefined],
    ]);
    expect(line.topics).toEqual([{ id: 't1', name: 'Pack mode', sessions: 1, asking: 1, stalled: 0, active: 0 }]);

    // Ctrl-C ends it too, and lets go of a stdin that is still open.
    const open = new PassThrough();
    const stop = new AbortController();
    const second = main({ ...cli, input: open, signal: stop.signal, watchEveryMs: 5 });
    const before = looks;
    await vi.waitFor(() => expect(looks).toBeGreaterThan(before + 2));
    stop.abort();
    expect(await second).toBe(EXIT_OK);
    expect(open.isPaused()).toBe(true);
    expect(open.listenerCount('end') + open.listenerCount('close')).toBe(0);
  });
});

describe('genaicode sessions archive', () => {
  it('parses, and keeps --stale and ids apart', () => {
    expect(parseCli(['sessions', 'archive', 'a', 'b'])).toEqual({
      kind: 'archive',
      ids: ['a', 'b'],
      archived: true,
      stale: false,
    });
    expect(parseCli(['sessions', 'archive', '--stale', '--older', '5d', '-a', 'codex'])).toEqual({
      kind: 'archive',
      ids: [],
      archived: true,
      stale: true,
      olderMs: 5 * 24 * 3600_000,
      agent: 'codex',
    });
    expect(parseCli(['sessions', 'unarchive', 'a'])).toMatchObject({ kind: 'archive', archived: false });
    expect(parseCli(['sessions', '--archived'])).toMatchObject({ kind: 'sessions', archived: true });
    expect(() => parseCli(['sessions', 'archive'])).toThrow(UsageError);
    expect(() => parseCli(['sessions', 'archive', 'a', '--stale'])).toThrow(UsageError);
    expect(() => parseCli(['sessions', 'archive', 'a', '--older', '2d'])).toThrow(UsageError);
    expect(() => parseCli(['sessions', 'unarchive', '--stale'])).toThrow(UsageError);
    expect(() => parseCli(['sessions', '--stale'])).toThrow(UsageError);
  });

  it('puts away what was left for days, hides it, and brings it back', async () => {
    const home = mkdtempSync(join(tmpdir(), 'genaicode-archive-'));
    dirs.push(home);
    const now = Date.now();
    const day = 24 * 3600_000;
    const listed = [
      { id: 'fresh-one', state: 'waiting' as const, updatedAt: now - 1000, title: 'Fresh' },
      { id: 'busy-one', state: 'active' as const, updatedAt: now - 3 * day, title: 'Busy' },
      { id: 'left-one', state: 'unfinished' as const, updatedAt: now - 3 * day, title: 'Left half way' },
      { id: 'idle-one', state: 'waiting' as const, updatedAt: now - 4 * day, title: 'Never answered' },
    ].map((one) => ({ source: 'alpha', agent: 'alpha', where: 'local' as const, cwd: '/work/app', ...one }));
    const agent = {
      ...fakeAgent('alpha', []),
      sessions: { name: 'alpha', where: 'local' as const, list: async () => listed },
    };
    const run = async (...argv: string[]) => {
      const { cli, out, err } = environment({
        argv: ['sessions', ...argv],
        env: { HOME: home, PATH: '' },
        agents: [agent],
      });
      return { code: await main(cli), out: out(), err: err() };
    };
    expect((await run()).out).toContain('genaicode sessions archive --stale');
    const archived = await run('archive', '--stale');
    expect(archived.code).toBe(EXIT_OK);
    expect(archived.out).toMatch(/^Archived 2 sessions left for 2d or more:/);
    expect(archived.out).toContain('Never answered');
    expect(archived.out).not.toContain('Busy');
    const list = await run();
    expect(list.out).toContain('Fresh');
    expect(list.out).not.toContain('Left half way');
    expect(list.out).toContain('2 archived not shown: --archived shows them.');
    expect((await run('--archived')).out).toMatch(/archived\s+Left half way/);
    expect((await run('archive', '--stale')).out).toBe('No session left for 2d or more.\n');
    expect((await run('unarchive', 'idle-one')).out).toBe('Brought back 1 session.\n');
    expect((await run()).out).toContain('Never answered');
    expect((await run('archive', 'fresh-one')).out).toBe('Archived 1 session.\n');
    expect((await run('-w')).out).not.toContain('Fresh');
    const missing = await run('archive', 'nope');
    expect(missing.code).toBe(EXIT_FAILED);
    expect(missing.err).toContain('No session "nope"');
  });
});

describe('genaicode sessions mcp', () => {
  it('parses, and refuses the options of the listing', () => {
    expect(parseCli(['sessions', 'mcp'])).toEqual({ kind: 'sessions-mcp' });
    expect(parseCli(['sessions', 'mcp', '-a', 'codex'])).toEqual({ kind: 'sessions-mcp', agent: 'codex' });
    expect(() => parseCli(['sessions', 'mcp', '--json'])).toThrow(UsageError);
    expect(() => parseCli(['sessions', 'mcp', '--since', '7d'])).toThrow(UsageError);
  });

  it('serves the tools on stdio until the input ends', async () => {
    const home = mkdtempSync(join(tmpdir(), 'genaicode-index-'));
    dirs.push(home);
    const agent = {
      ...fakeAgent('alpha', []),
      sessions: {
        name: 'alpha',
        where: 'local' as const,
        list: async () => [
          { source: 'alpha', agent: 'alpha', id: 's1', where: 'local' as const, updatedAt: Date.now(), cwd: '/work' },
        ],
      },
    };
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sessions_projects' } };
    const { cli, out } = environment({
      argv: ['sessions', 'mcp'],
      env: { HOME: home, PATH: '' },
      agents: [agent],
      input: Readable.from([`${JSON.stringify(call)}\n`]),
    });
    expect(await main(cli)).toBe(EXIT_OK);
    expect(JSON.parse(out()).result.content[0].text).toContain('work  /work');

    const legacy = environment({
      argv: ['sessions', 'mcp', '--send'],
      agents: [agent],
      env: { HOME: home, PATH: '' },
      input: Readable.from([JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n']),
    });
    expect(await main(legacy.cli)).toBe(EXIT_OK);
    const names = JSON.parse(legacy.out()).result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain('agent_limits');
    expect(names).not.toContain('sessions_send');
    const none = environment({ argv: ['sessions', 'mcp', '-a', 'nobody'], agents: [agent] });
    expect(await main(none.cli)).toBe(EXIT_USAGE);
  });

  it('keeps --cloud to the agent asked for', async () => {
    const cloud = (name: string) => ({
      name,
      where: 'cloud' as const,
      list: async () => [
        { source: name, agent: name, id: `${name}-1`, where: 'cloud' as const, updatedAt: Date.now(), cwd: `/${name}` },
      ],
    });
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sessions_projects' } };
    const { cli, out } = environment({
      argv: ['sessions', 'mcp', '--cloud', '-a', 'github'],
      env: { PATH: '' },
      agents: [],
      cloudSources: [cloud('github'), cloud('codex-cloud')],
      input: Readable.from([`${JSON.stringify(call)}\n`]),
    });
    expect(await main(cli)).toBe(EXIT_OK);
    const text = JSON.parse(out()).result.content[0].text;
    expect(text).toContain('/github');
    expect(text).not.toContain('codex-cloud');

    // Cursor Cloud, by its key, is a store here as it is for `sessions --cloud`.
    const cursor = environment({
      argv: ['sessions', 'mcp', '--cloud', '-a', 'cursorCloud'],
      env: { PATH: '', CURSOR_API_KEY: 'key' },
      agents: [],
      cloudSources: [],
      input: Readable.from([]),
    });
    expect(await main(cursor.cli)).toBe(EXIT_OK);
    const without = environment({ argv: ['sessions', 'mcp', '--cloud', '-a', 'cursorCloud'], agents: [] });
    expect(await main(without.cli)).toBe(EXIT_USAGE);
  });
});

describe('genaicode notify', () => {
  it('parses its actions', () => {
    expect(parseCli(['notify'])).toEqual({ kind: 'notify', action: 'status', done: false });
    expect(parseCli(['notify', 'on', '--done'])).toEqual({ kind: 'notify', action: 'on', done: true });
    expect(() => parseCli(['notify', 'off', '--done'])).toThrow(UsageError);
    expect(() => parseCli(['notify', 'loud'])).toThrow(UsageError);
  });

  it('turns notifications on and off, says when the hooks are missing, and sends a test', async () => {
    const home = mkdtempSync(join(tmpdir(), 'genaicode-notify-'));
    dirs.push(home);
    const sent: string[] = [];
    const run = async (...argv: string[]) => {
      const { cli, out } = environment({
        argv: ['notify', ...argv],
        env: { HOME: home, PATH: '' },
        notify: (notice) => (sent.push(notice.body), true),
      });
      return { code: await main(cli), out: out() };
    };
    expect((await run()).out).toContain('Notifications off');
    const on = await run('on', '--done');
    expect(on.out).toContain('Notifications on: when a session asks for approval or finishes its turn');
    expect(on.out).toContain('run "genaicode hooks install"');
    expect((await run('off')).out).toContain('Notifications off');
    expect(await run('test')).toMatchObject({ code: EXIT_OK, out: 'Sent a test notification.\n' });
    expect(sent).toEqual(['Notifications work.']);
  });
});

describe('genaicode hooks', () => {
  it('parses the action and refuses what it does not know', () => {
    expect(parseCli(['hooks'])).toEqual({ kind: 'hooks', action: 'status' });
    expect(parseCli(['hooks', 'install', '-a', 'codex'])).toEqual({ kind: 'hooks', action: 'install', agent: 'codex' });
    expect(parseCli(['hooks', 'install', '--answer'])).toEqual({ kind: 'hooks', action: 'install', answer: true });
    expect(() => parseCli(['hooks', 'status', '--answer'])).toThrow(UsageError);
    expect(() => parseCli(['hooks', 'explode'])).toThrow(UsageError);
  });

  it('installs for the agents found, reports and removes', async () => {
    const home = mkdtempSync(join(tmpdir(), 'genaicode-hooks-'));
    dirs.push(home);
    const env = { PATH: pathWith('claude-cli'), HOME: home };
    const agents = [fakeAgent('claude', []), fakeAgent('codex', [])];
    const run = async (...argv: string[]) => {
      const { cli, out, err } = environment({ argv, env, agents });
      return { code: await main(cli), out: out(), err: err() };
    };

    const installed = await run('hooks', 'install');
    expect(installed.code).toBe(EXIT_OK);
    expect(installed.out).toContain(`claude: hook added to ${join(home, '.claude', 'settings.json')}`);
    expect(installed.out).toContain('codex: not installed, skipped');
    const settings = JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'));
    expect(settings.hooks.PermissionRequest[0].hooks[0].command).toMatch(/ hook claude --genaicode-live$/);

    const status = await run('hooks');
    expect(status.out).toMatch(/claude: installed/);
    expect(status.out).toMatch(/codex: not installed/);
    expect(status.out).toContain('0 open sessions reported');

    const answering = await run('hooks', 'install', '--answer');
    expect(answering.out).toContain('also be answered with "genaicode sessions approve|deny"');
    expect((await run('hooks')).out).toMatch(/claude: installed, answers from here/);
    expect((await run('hooks', 'uninstall', '-a', 'claude')).out).toContain('claude: hook removed');
    expect((await run('hooks', 'install', '-a', 'muse')).code).toBe(EXIT_USAGE);
    // Asked for by name, Codex gets its hook though its CLI is not on the PATH.
    expect((await run('hooks', 'install', '-a', 'codex')).out).toContain('trust it');
  });
});
