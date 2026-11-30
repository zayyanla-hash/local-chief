# AGENTS.md — Chief Workspace Rules

- Workspace: `~/.local-chief/workspaces/chief`
- Agent State Dir: `~/.local-chief/agents/chief/agent` (isolated from `proxy`)
- Allowed Channels: `telegram` (allowlisted user chat ID only)
- Outbound iMessage Policy: Never dispatch directly; all third-party iMessages pass through MCP Guard (`local-chief-guard`) and Tier 1/2/3 verification.
- Memory File: `~/.local-chief/workspaces/chief/MEMORY.md` (plain Markdown, user-inspectable, supports `/forget <topic>`).
- Away Status File: `~/.local-chief/status.json` (`{"enabled": bool, "text": string, "expires_at": ISO8601}`).
