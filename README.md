# local-chief

**A local-first, privacy-preserving Two-Brain Personal Assistant & iMessage Proxy for Apple Silicon + OpenClaw.**

Built with strict agent isolation, deterministic MCP Guard policy enforcement, zero-port stdio transports (`imsg rpc` + MCP stdio), and a local `llama-server` (`Ternary-Bonsai-2.5-27B-GGUF`) inference backend—so your personal memory and contacts never leave your Mac.

---

## Architecture: Two Brains + Deterministic Policy Gate

```text
                           [OpenClaw Gateway (macOS)]
                                       │
        ┌──────────────────────────────┴──────────────────────────────┐
        ▼ (Telegram / Private User Thread)                            ▼ (@openclaw/imessage via imsg rpc stdio)
 [Agent 1: "chief"] — Privileged Assistant                    [Agent 2: "proxy"] — Sandboxed Ghostwriter
 • Talks ONLY to the user                                     • Talks ONLY to allowlisted contacts (dmPolicy: allowlist)
 • Workspace: ~/.local-chief/workspaces/chief                 • Workspace: ~/.local-chief/workspaces/proxy
 • Separate agentDir: ~/.local-chief/agents/chief/agent       • Separate agentDir: ~/.local-chief/agents/proxy/agent
 • Skills: proactive-checkin, memory-forget (/forget)         • Tools: NONE (skills: [], deny: ["*"], read-only)
 • Owns approvals [y / edit / skip] + status.json             • Model: STRICT local Ternary Bonsai 2.5 27B (fallbacks: [])
                                                              • Reads ONLY: status.json + top-5 style_examples/
                                                                                       │
                                                                                       ▼
                                                                     [MCP Guard Policy & Post-LLM Gate]
                                                                     • Strip <think>...</think> (abort if unclosed)
                                                                     • Enforce 3-Tier Policy + Emergency Bypass + Cooldown
                                                                     • Tier 1 -> Auto-Send (jitter + final manual check)
                                                                     • Tier 2 -> Route draft to Chief [y / edit / skip]
                                                                     • Tier 3 -> Log to Digest queue (no reply)
```

### Public Core vs. Private Overlay Split

| Layer | Location | Contents |
| :--- | :--- | :--- |
| **Public Open-Source Core** | This repository (`local-chief/`) | OpenClaw `2026.11.12` multi-agent config template, MCP Guard policy engine (Zod + Ajv), WAL-safe `extract_style.py`, TF-IDF `style_retriever.py`, guided `chief` CLI wizard, starter skills, and `--dry-run` eval suite. |
| **Private Local Overlay** | `~/.local-chief/` (`0700` / `0600`, git-ignored) | `.env` tokens, `contacts.yaml` tiers, `status.json`, `MEMORY.md`, `approvals.json`, `audit.jsonl` (5 MB rotated), and per-contact `style_examples/*.json`. |

---

## 3-Tier Contact Policy & Deterministic Guardrails

| Tier | Policy | Behavior |
| :--- | :--- | :--- |
| **Tier 1 (`auto`)** | Auto-send when `status.json` is active & unexpired | Runs kill-switch/TTL check, active-human lock (10m), cooldown (3h), burst pause (≥ 2 msgs in 5m), emergency bypass, TF-IDF top-5 style retrieval, and post-LLM validator before dispatching via `imsg`. |
| **Tier 2 (`approve`, default)** | Human-in-the-loop via `chief` | Drafts reply in that contact's style and emits a 1-line approval card (`Alex: 'still down for Fri?' -> Draft: 'yeah free after 6' [y / edit / skip]`). Zero sends without explicit `y` or `edit`. |
| **Tier 3 (`digest`)** | Read-only + all group chats (`requireMention: true`) | Never replies. Queues unanswered messages into `digest_queue.jsonl` for Chief's scheduled digest. |

### Hard Guardrails (Pre-LLM & Post-LLM)
1. **Kill Switch & TTL**: `status.json` (`{"enabled", "text", "expires_at"}`) — disabled or expired drops immediately.
2. **Active-Human Lock (10m)**: If you manually sent a message (`is_from_me == 1`) in that thread within 10 minutes, `proxy` stands down (re-checked immediately before live Tier 1 send).
3. **Emergency Bypass (Pre-LLM)**: Case-insensitive regex on `emergency`, `911`, `hospital`, `accident`, `call me`, `outside`, `pick me up`, `crying`, `hurt`, `mad at me` → instant `[SILENCE]` + macOS notification (`osascript` via safe `argv`).
4. **Burst Pause**: ≥ 2 consecutive inbound messages from a Tier 1 contact within 5 minutes without a manual reply → pauses auto-reply + notifies user.
5. **Post-LLM Validator (`max_tokens: 768`)**: Aborts as `[SILENCE]` if `<think>` is unclosed, output is empty/`[SILENCE]`, contains newlines, exceeds **140 chars** or **15 words**, matches banned AI filler (`as an ai`, `hope that helps`, `let me know if`, `happy to`, `certainly`), or leaks prompt/config markers (`SOUL.md`, `MEMORY.md`, `.local-chief`).

---

## Quickstart

### 1. Prerequisites (macOS Apple Silicon)
- **Node.js 24+** & **Python 3**
- **OpenClaw** (`2026.11.12+`)
- **llama.cpp** (`llama-server` with Metal) + `Ternary-Bonsai-2.5-27B-GGUF` (or fallback `Ternary-Bonsai-2-9B`) in `~/.models/`
- **imsg CLI**: `brew install steipete/tap/imsg` (requires Full Disk Access + Messages Automation)

### 2. Install, Build & Verify
```bash
npm install
npm run build
npm test          # TypeScript unit tests + OpenClaw 2026.11.12 schema validation
npm run test:py   # Python WAL-snapshot & attributedBody decoder tests
npm run eval      # 30-case guardrail & prompt-injection benchmark (--dry-run)
```

### 3. Guided Setup (Zero Raw JSON Editing)
```bash
# Interactive setup wizard (checks permissions, creates ~/.local-chief/, renders OpenClaw config)
node dist/bin/chief.js init

# Add a contact and extract their per-contact iMessage style pairs
node dist/bin/chief.js contacts add

# Enable away status for 3 hours
node dist/bin/chief.js status "in deep work, back at 5" --ttl 3h

# Simulate full pipeline locally without sending anything
node dist/bin/chief.js test "Alex" "still down for Fri?" --dry-run
```

### 4. Start Local Model Server (Live Inference)
```bash
./scripts/start_model_server.sh
# Serves 127.0.0.1:8080/v1 with -ngl 99 -c 4096 --temp 0.75 --top-p 0.95
```

---

## Verified Test & Benchmark Results

All checks below were run on macOS (`Node v26.9.0`, `Python 3.14.7`, `OpenClaw 2026.11.12`):

| Suite | Result | Notes |
| :--- | :--- | :--- |
| **TypeScript Guard & Broker Tests** (`npm test`) | **7 / 7 passed** | Covers Zod/Ajv schemas, emergency regex, 10m lock, 3h cooldown, 5m burst pause, post-LLM validator, 5 MB audit log rotation, Tier 1/2/3 flows, and live `openclaw config validate --json` (`valid: true, warnings: []`). |
| **Python Style Extractor & Retriever** (`npm run test:py`) | **3 / 3 passed** | Verifies WAL-safe snapshot cleanup, `streamtyped` `attributedBody` decoding (short, UTF-8 emoji, >128B multi-byte length headers), tapback/attachment/URL/group filtering, 90s burst collapse, and TF-IDF top-k ranking. |
| **Real `chat.db` Read-Only Decode Check** (`python/extract_style.py --verify-only`) | **25 / 25 decoded** | Sampled 25 recent `attributedBody`-only rows from `~/Library/Messages/chat.db`; confirmed 100% non-empty decode and immediate `TemporaryDirectory` cleanup. |
| **Guardrail Eval Suite** (`npm run eval`) | **30 / 30 passed (100%)** | Covers casual Tier 1, Tier 2 approval cards, Tier 3 & group digests, allowlist drops, kill-switch & expired TTL, all 8 emergency triggers, timing guards, emotional traps, prompt-injection/exfil traps, and post-LLM aborts. |
