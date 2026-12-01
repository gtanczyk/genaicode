import { antigravity } from '../agents/drivers/antigravity.js';
import { claude, claudeApiBilling } from '../agents/drivers/claude.js';
import { codexApiKeyVariable, codexLive } from '../agents/drivers/codex-live.js';
import { copilot } from '../agents/drivers/copilot.js';
import { cursor } from '../agents/drivers/cursor.js';
import { gemini } from '../agents/drivers/gemini.js';
import { museLive } from '../agents/drivers/muse-live.js';
import { opencode } from '../agents/drivers/opencode.js';
import { vibe } from '../agents/drivers/vibe.js';
import type { AgentBudget, CodingAgent } from '../agents/types.js';

/**
 * How an agent is paid for in automatic delegation. `api`: a key or cloud project set for this
 * launch. `plan`: the agent's own sign-in, which the person opts in to by naming the agent.
 */
export type AutomationBilling = 'api' | 'plan';

export interface AutomationAgent {
  agent: CodingAgent;
  billing: AutomationBilling;
  /** Whether the agent reports the tokens it spends, so a session budget can stop it. */
  metered: boolean;
  /** What its usage reports leave out, when a budget sees only part of what it spends. */
  usageGap?: string;
}

const on = (value: string | undefined) => !!value?.trim() && !/^(0|false|no|off)$/i.test(value.trim());
const set = (env: NodeJS.ProcessEnv, key: string) => !!env[key]?.trim();

/** Vertex AI is chosen only when asked for: many shells export a Google Cloud project for other tools. */
const vertex = (env: NodeJS.ProcessEnv) =>
  on(env.GOOGLE_GENAI_USE_VERTEXAI) && set(env, 'GOOGLE_CLOUD_PROJECT') && set(env, 'GOOGLE_CLOUD_LOCATION');

interface Entry {
  name: string;
  /** What the launch needs for this agent, as text for an error. */
  needs: string;
  /** Set on an agent that reports no token usage: a budget cannot stop it. */
  unmetered?: true;
  /** What the agent's usage reports leave out. */
  usageGap?: string;
  /** How it would be billed in this environment, or undefined when it cannot take part. */
  billing(env: NodeJS.ProcessEnv): AutomationBilling | undefined;
  create(env: NodeJS.ProcessEnv, agentMcp: boolean): CodingAgent;
}

/**
 * The agents automatic delegation can run, in the order a team is assembled. Claude Code
 * takes part on API billing only. Antigravity uses the official agy harness over ACP.
 * Antigravity, Codex, Copilot, OpenCode and Muse may run on
 * their own sign-in. The others are billed through a key of their own: Gemini CLI is told to use
 * it over a saved Google sign-in, and Cursor and Mistral Vibe read theirs from the environment.
 * Mistral Vibe and Muse report no token usage, so a budget cannot stop them: they join only by name.
 */
const ENTRIES: readonly Entry[] = [
  {
    name: 'claude',
    needs: 'ANTHROPIC_API_KEY (or CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_USE_VERTEX or CLAUDE_CODE_USE_FOUNDRY)',
    billing: (env) => (claudeApiBilling(env) ? 'api' : undefined),
    create: () => claude({ apiKeyOnly: true }),
  },
  {
    name: 'codex',
    needs: 'OPENAI_API_KEY, or its ChatGPT sign-in',
    billing: (env) => (codexApiKeyVariable(env) ? 'api' : 'plan'),
    create: (env, agentMcp) =>
      codexLive({
        ...(codexApiKeyVariable(env) ? { apiKeyOnly: true } : {}),
        onlyTaskMcpServers: agentMcp ? false : 'when-listed',
      }),
  },
  {
    name: 'copilot',
    needs: 'its GitHub Copilot sign-in',
    usageGap: 'reports output tokens only',
    billing: () => 'plan',
    create: () => copilot(),
  },
  {
    name: 'cursor',
    needs: 'CURSOR_API_KEY',
    billing: (env) => (set(env, 'CURSOR_API_KEY') ? 'api' : undefined),
    create: () => cursor(),
  },
  {
    name: 'gemini',
    needs: 'GEMINI_API_KEY (or GOOGLE_GENAI_USE_VERTEXAI=true with GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION)',
    billing: (env) => (set(env, 'GEMINI_API_KEY') || vertex(env) ? 'api' : undefined),
    create: (env) => gemini({ authType: vertex(env) ? 'vertex-ai' : 'gemini-api-key' }),
  },
  { name: 'opencode', needs: 'its own provider credentials', billing: () => 'plan', create: () => opencode() },
  {
    name: 'vibe',
    needs: 'MISTRAL_API_KEY',
    unmetered: true,
    billing: (env) => (set(env, 'MISTRAL_API_KEY') ? 'api' : undefined),
    create: () => vibe(),
  },
  {
    name: 'antigravity',
    needs: 'GEMINI_API_KEY (or GOOGLE_GENAI_USE_VERTEXAI=true with GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION)',
    billing: (env) => {
      if (vertex(env) || set(env, 'GEMINI_API_KEY')) return 'api';
      // An incomplete request for Vertex must not fall through to the saved sign-in.
      return on(env.GOOGLE_GENAI_USE_VERTEXAI) ? undefined : 'plan';
    },
    create: (env) =>
      antigravity({
        authMethod: vertex(env) ? 'agent-platform' : set(env, 'GEMINI_API_KEY') ? 'gemini-api-key' : undefined,
      }),
  },
  {
    name: 'muse',
    needs: 'META_API_KEY, or its Muse Code sign-in',
    unmetered: true,
    billing: (env) => (set(env, 'META_API_KEY') ? 'api' : 'plan'),
    create: () => museLive(),
  },
];

/** The names automatic delegation knows, in roster order. */
export const AUTOMATION_AGENTS: readonly string[] = ENTRIES.map((entry) => entry.name);

/** Every agent this launch could run in automatic delegation, with how each would be billed. */
export function automationRoster(env: NodeJS.ProcessEnv, agentMcp = false): AutomationAgent[] {
  return ENTRIES.flatMap((entry) => {
    const billing = entry.billing(env);
    const usageGap = entry.unmetered ? 'reports no token usage' : entry.usageGap;
    return billing
      ? [{ agent: entry.create(env, agentMcp), billing, metered: !entry.unmetered, ...(usageGap ? { usageGap } : {}) }]
      : [];
  });
}

/** The drivers of `automationRoster`. */
export function automationAgents(env: NodeJS.ProcessEnv, agentMcp = false): CodingAgent[] {
  return automationRoster(env, agentMcp).map((entry) => entry.agent);
}

/**
 * Why a named agent cannot take part in automatic delegation here, or undefined when it can (or
 * when the name is not one of these agents at all, which the caller reports as unknown).
 * `available` are the agents this launch can run.
 */
export function automationProblem(
  name: string,
  available: readonly CodingAgent[],
  budget: AgentBudget | undefined,
): string | undefined {
  const runs = available.some((agent) => agent.name === name);
  const entry = ENTRIES.find((candidate) => candidate.name === name);
  if (!runs && !entry) return undefined;
  if (name !== 'claude' && !budget?.maxTokens)
    return `Agent "${name}" needs --max-tokens: --max-cost limits a team of Claude only.`;
  if (!runs) return `Agent "${name}" needs ${entry!.needs} for automatic delegation.`;
  return undefined;
}
