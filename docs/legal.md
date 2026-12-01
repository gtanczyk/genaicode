# Terms, responsibility and network use

GenAIcode is free and open source under the [Apache License 2.0](../LICENSE). The license
covers the npm package, the command line and the desktop app. There is no separate end-user
agreement to accept. As the license says (sections 7 and 8), the software comes "as is",
without warranties, and the authors are not liable for damage from using it.

## Your agents, your accounts

GenAIcode runs coding agents you install and log in to yourself: Claude Code, Codex, Gemini
CLI, Copilot CLI, Cursor, Antigravity, opencode, Muse, Mistral Vibe and others. The same goes
for the managed and cloud drivers, which use your own API keys, and for the LLM providers in
`genaicode/providers`.

- Each agent keeps its own login, billing, limits and sandbox. GenAIcode does not resell,
  proxy or meter them.
- Your use of an agent or model is governed by that provider's terms and usage policies, not by
  GenAIcode. Check that what you do with it, including running several agents at once or driving
  them from scripts, fits those terms and your plan.
- Prompts, code and files go to the provider of the agent you run, as they would if you ran that
  agent yourself.

## Approvals and YOLO

Agents edit files and run commands. In **Ask** mode GenAIcode passes their approval requests
to you. **Auto-approve**, **YOLO** (`permissions: 'yolo'`), `--dangerously-*` flags of the
agents and `sessions approve` let commands run without a question. Turn them on only where a
mistaken command can do no harm you can't undo, such as a container, a throwaway clone or a
branch under version control. What an agent does in these modes is your responsibility.

## Handoffs and automatic delegation

Section 6 of the [Antigravity terms](https://antigravity.google/terms) permits invoking the
unmodified harness as a tool or subagent through supported interfaces, including ACP. GenAIcode
starts the installed `agy acp`, identifies itself as the client and sends task text through
`session/prompt`. The native CLI handles its credentials and runs the task. Section 6 prohibits
using AGY credentials outside its runtime, bypassing or modifying the runtime, using it as a raw
model proxy, and sharing, pooling or reselling individual access across users. For violations
of this clause, Google describes suspension of Antigravity access with an appeal and says the
broader Google account is unaffected.

Anthropic [prohibits routing requests](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)
on behalf of users through their personal plan credentials. OpenAI
[recommends API keys](https://developers.openai.com/codex/auth) for programmatic Codex workflows.

So GenAIcode keeps two things apart:

- **Manual handoff**, the default and all the desktop app does. An agent can read your other
  sessions and draft a message for another agent. You review it and send it in that agent. No
  agent starts or messages another one. The reply box on a session and `genaicode sessions send`
  send what you typed yourself, as one turn of that session.
- **Automatic delegation** (`--pack`, `--delegate`, and `pack()` in code), where a lead agent
  hands tasks to others without asking you each time. The command line starts it only when you
  ask and set a session budget. Claude Code requires API billing. Agents
  with an API key set join a team by themselves; an agent on its own sign-in (Antigravity, Codex, Copilot CLI,
  opencode, Muse) joins only when you name it on the command line. Naming it records your choice;
  whether that provider's terms allow it is yours to check. See [Work with a pack](cli.md#work-with-a-pack).

The command line's `--pack` and `--delegate` are built so that automatic delegation, an agent on
its own sign-in and an agent a budget cannot follow each need you to ask for them. That is a
design aim for those two flags, not a guarantee about your account or your bill: a budget is a
threshold on the usage agents report, and GenAIcode cannot see which plan or project a provider
charges. In a chat, switching agents hands the next one a recap of the conversation, on
that agent's own sign-in too. Antigravity on your Google sign-in is the exception: it gets your
prompt as you wrote it, with no recap and no reminder about tools, so it starts without the
earlier conversation. This
page describes how GenAIcode reads the providers' terms on the day of a release; it is not legal
advice, and the terms can change.

A library caller that builds its own `pack()`, a `--fallback` list or a script around
`genaicode run` chooses the drivers and their credentials, and is responsible for the terms that
apply to them. Review what delegated agents changed before you merge it.

## What GenAIcode sends over the network

GenAIcode has no telemetry, analytics or crash reporting, and no account of its own. Besides
the traffic of the agents and providers you run, it makes these requests:

| When                                                               | Request                                                                                                       | Turn it off                                                   |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Desktop app: at start, every 30 minutes, **Check for Updates…**    | `latest.json` of the newest [GitHub Release](https://github.com/gtanczyk/genaicode/releases), then the update | It never installs without your click                          |
| `genaicode` installed with `genaicode install`: at most once a day | the newest version from `registry.npmjs.org`, then `npm install` of it                                        | `genaicode update --auto off` or `GENAICODE_NO_AUTO_UPDATE=1` |
| `npx genaicode`, `npm install genaicode`                           | npm downloads the package                                                                                     | Pin a version                                                 |
| `sessions --cloud`                                                 | GitHub through your `gh`, `codex cloud list`, your cloud agents' APIs                                         | Leave out `--cloud`                                           |
| An artifact you open, only with `--artifact-cdn` or the CDN switch | scripts, styles and fonts from the CDN hosts you allowed                                                      | Off by default                                                |

The browser UI (`genaicode ui`) listens only on `127.0.0.1`, with a token per run; the dev
overlays run inside your own dev server. Help links in the app open GitHub in your browser.
Handoff transcripts, session indexes and caches stay on your disk under `~/.genaicode` and
`.genaicode/`.

## Third-party software

The desktop app bundles Node.js and Tauri, under their own open source licenses. npm
dependencies keep their licenses, listed in each package. Agent CLIs are not bundled.
