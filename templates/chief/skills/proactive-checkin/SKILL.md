---
name: proactive-checkin
description: Deliver morning/evening digests, Tier 3 iMessage batch summaries, and Tier 2 approval cards to the user via Chief's private thread.
---

# Proactive Check-In & Digest Skill

When triggered on a schedule or by the user:
1. Read `~/.local-chief/status.json` and report whether away-mode is active and when it expires.
2. Read pending Tier 2 approval items from `~/.local-chief/approvals.json` and render each as:
   `<Name>: '<incoming>' -> Draft: '<draft>' [y / edit / skip]`
3. Read queued Tier 3 / group-chat messages from `~/.local-chief/digest_queue.jsonl`, group by contact/thread, and summarize unanswered messages concisely.
4. Highlight any emergency bypass or burst-pause alerts logged in `~/.local-chief/audit.jsonl`.
5. Keep updates crisp, scannable, and under 12 lines unless the user asks to expand a thread.
