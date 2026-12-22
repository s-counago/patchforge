# Using your own AI plan

Forgeware Studio does not include an AI. It starts the coding app you already have installed and signed in to, on your computer. The usage counts towards your own plan.

Forgeware never asks for, reads, stores or forwards your credentials, and it does not modify the vendor's app.

## What each app is allowed to do

A request is text written by a stranger, so Studio treats it as hostile.

| App | Files | Commands | Internet for commands |
|---|---|---|---|
| Claude Code | Edits the project copy | No | No |
| Codex | Edits the project copy | Yes, inside its sandbox | Blocked |
| Antigravity | Edits the project copy | No | No |

The exact flags are in `LOCAL_AGENTS` in `src/agent.ts`. They were tested by hand on Windows on 22 December 2026. macOS and Linux have not been tested.

Three more protections apply to all of them:

- Programs are started by their absolute path, so a repository cannot swap in its own `git.exe` or `claude.exe`.
- The change goes through `src/auditor.ts`, which blocks new network access, processes, dependencies, binary files and build script changes.
- Nothing is sent until you have seen the change and pressed a button.

None of this proves a change is harmless. A person still reviews every mod before it is published.

## What the vendors' terms say

Read on 22 December 2026. This is our reading, not legal advice.

**Codex (OpenAI).** `codex exec` is the documented way to run Codex from another program, and signing in with a ChatGPT plan is supported.
Source: <https://developers.openai.com/codex/noninteractive>

**Antigravity (Google).** The terms allow running the unmodified command-line app from another tool. They forbid using its sign-in tokens in other software, reselling access and pooling accounts. Forgeware does none of these.
Source: <https://antigravity.google/terms>

**Claude Code (Anthropic).** Less clear.

- Other products may not offer Claude.ai sign-in, or collect or pass on Claude credentials. Forgeware does neither.
- People may sign in to the unmodified Claude Code app with their own plan, and use through `claude -p` counts towards that plan.
- The same page says that running Claude Code inside your own product or service requires accepting the Commercial Terms. Studio starts the user's own copy, but it could be read as falling under that rule.

We offer it because each person runs their own copy, on their own computer, with their own plan. If Anthropic objects, set `featured: false` for `claude` in `src/agent.ts` and Studio stops offering it.
Source: <https://code.claude.com/docs/en/legal-and-compliance>

## Wording rules

- Say "uses the plan you already pay for". Do not say "free AI" or "unlimited".
- Use product names as plain text. No vendor logos, and nothing that suggests a partnership.
