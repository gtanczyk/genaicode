import { describe, expect, it } from 'vitest';
import { AUTOMATION_AGENTS, automationAgents, automationProblem, automationRoster } from './automation-agents.js';

const billing = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(automationRoster(env).map((entry) => [entry.agent.name, entry.billing]));

describe('automationRoster', () => {
  it('offers on their own sign-in only the agents that can be named for it', () => {
    expect(billing({ CLAUDE_CODE_OAUTH_TOKEN: 'subscription' })).toEqual({
      codex: 'plan',
      copilot: 'plan',
      opencode: 'plan',
      antigravity: 'plan',
      muse: 'plan',
    });
  });

  it('bills an agent through its key once that key is set', () => {
    expect(
      billing({
        ANTHROPIC_API_KEY: 'k',
        OPENAI_API_KEY: 'k',
        CURSOR_API_KEY: 'k',
        GEMINI_API_KEY: 'k',
        MISTRAL_API_KEY: 'k',
        META_API_KEY: 'k',
      }),
    ).toEqual({
      claude: 'api',
      codex: 'api',
      copilot: 'plan',
      cursor: 'api',
      gemini: 'api',
      opencode: 'plan',
      vibe: 'api',
      antigravity: 'api',
      muse: 'api',
    });
    expect(billing({ CLAUDE_CODE_USE_BEDROCK: '1' }).claude).toBe('api');
    expect(billing({ CODEX_API_KEY: 'k' }).codex).toBe('api');
    expect(automationAgents({ ANTHROPIC_API_KEY: 'k' }).map((agent) => agent.name)).toEqual([
      'claude',
      'codex',
      'copilot',
      'opencode',
      'antigravity',
      'muse',
    ]);
    expect(AUTOMATION_AGENTS).toContain('vibe');
    expect(
      automationRoster({ MISTRAL_API_KEY: 'k' })
        .filter((entry) => !entry.metered)
        .map((entry) => entry.agent.name),
    ).toEqual(['vibe', 'muse']);
  });

  it('selects Vertex AI only when asked, not from a Google Cloud project alone', () => {
    const project = { GOOGLE_CLOUD_PROJECT: 'p', GOOGLE_CLOUD_LOCATION: 'us-central1' };
    expect(billing(project).antigravity).toBe('plan');
    expect(billing(project)).not.toHaveProperty('gemini');
    expect(billing({ ...project, GOOGLE_GENAI_USE_VERTEXAI: 'false' }).antigravity).toBe('plan');
    const asked = { ...project, GOOGLE_GENAI_USE_VERTEXAI: 'true' };
    expect(billing(asked)).toMatchObject({ antigravity: 'api', gemini: 'api' });
    expect(billing({ ...asked, GOOGLE_CLOUD_LOCATION: '' })).not.toHaveProperty('antigravity');
  });
});

describe('automationProblem', () => {
  const available = automationAgents({ ANTHROPIC_API_KEY: 'k' });
  const tokens = { maxTokens: 1000 };

  it('says what a named agent needs', () => {
    expect(automationProblem('claude', available, tokens)).toBeUndefined();
    expect(automationProblem('copilot', available, tokens)).toBeUndefined();
    expect(automationProblem('cursor', available, tokens)).toContain('CURSOR_API_KEY');
    expect(automationProblem('antigravity', available, tokens)).toBeUndefined();
    expect(automationProblem('claude', automationAgents({}), tokens)).toContain('ANTHROPIC_API_KEY');
  });

  it('asks for a token budget for every agent but Claude', () => {
    expect(automationProblem('claude', available, { maxCostUsd: 5 })).toBeUndefined();
    expect(automationProblem('codex', available, { maxCostUsd: 5 })).toContain('--max-tokens');
    expect(automationProblem('cursor', available, undefined)).toContain('--max-tokens');
  });

  it('leaves a name it does not know to the caller, and accepts a host-supplied agent', () => {
    expect(automationProblem('ghost', available, tokens)).toBeUndefined();
    const host = [{ name: 'worker' } as (typeof available)[number]];
    expect(automationProblem('worker', host, tokens)).toBeUndefined();
    expect(automationProblem('worker', host, { maxCostUsd: 1 })).toContain('--max-tokens');
  });
});
