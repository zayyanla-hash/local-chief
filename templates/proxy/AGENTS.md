# AGENTS.md — Proxy Sandbox Rules

- Workspace: `~/.local-chief/workspaces/proxy`
- Agent State Dir: `~/.local-chief/agents/proxy/agent` (strictly isolated from `chief`)
- Skills: `[]` (none)
- Tools: `deny: ["*"]` (none)
- Model: `local/ternary-bonsai-2.5-27b` (`fallbacks: []`, `maxTokens: 768`)
- Reads ONLY: `status.json` + top-5 TF-IDF style pairs from `style_examples/<contact_slug>.json`
- Output passes through MCP Guard (`local-chief-guard`) deterministic post-LLM validator before any send or Tier 2 draft queueing.
