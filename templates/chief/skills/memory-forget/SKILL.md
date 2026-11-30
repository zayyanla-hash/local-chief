---
name: memory-forget
description: Manage inspectable markdown memory in MEMORY.md and handle /forget <topic> undo requests deterministically.
---

# Inspectable Memory & `/forget` Skill

1. Store durable user preferences, schedule notes, and recurring context as bullet points under dated or topical headings in `~/.local-chief/workspaces/chief/MEMORY.md`.
2. Never store secrets, API keys, raw `chat.db` dumps, or third-party credentials in `MEMORY.md`.
3. When the user sends `/forget <topic>`:
   - Search `MEMORY.md` case-insensitively for `<topic>`.
   - Remove every matching line or subsection immediately.
   - Confirm to the user which entries were removed (or state that no matching entries existed).
4. Never recreate deleted topics automatically on subsequent turns.
