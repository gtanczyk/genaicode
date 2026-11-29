import { antigravity } from '../agents/drivers/antigravity.js';
import { claude } from '../agents/drivers/claude.js';
import { codexLive } from '../agents/drivers/codex-live.js';
import type { CodingAgent } from '../agents/types.js';

/** Drivers whose automation credentials are explicitly selected for this launch. */
export function automationAgents(env: NodeJS.ProcessEnv, agentMcp = false): CodingAgent[] {
  const agents: CodingAgent[] = [];
  if (env.ANTHROPIC_API_KEY?.trim()) agents.push(claude({ apiKeyOnly: true }));
  if (env.OPENAI_API_KEY?.trim()) {
    agents.push(codexLive({ apiKeyOnly: true, onlyTaskMcpServers: agentMcp ? false : 'when-listed' }));
  }
  if (env.GEMINI_API_KEY?.trim()) agents.push(antigravity({ authMethod: 'gemini-api-key' }));
  else if (env.GOOGLE_CLOUD_PROJECT?.trim() && env.GOOGLE_CLOUD_LOCATION?.trim()) {
    agents.push(antigravity({ authMethod: 'agent-platform' }));
  }
  return agents;
}
