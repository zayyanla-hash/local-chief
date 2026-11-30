import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { resolveImsgBin } from "../config/paths.js";

export interface SendMessageResult {
  sent: boolean;
  simulated: boolean;
  handle: string;
  text: string;
  transport: "imsg" | "dry-run";
  error?: string;
}

export function sendImsgReply(
  handle: string,
  text: string,
  options: { dryRun?: boolean } = {},
): SendMessageResult {
  if (options.dryRun) {
    return {
      sent: false,
      simulated: true,
      handle,
      text,
      transport: "dry-run",
    };
  }

  const imsgBin = resolveImsgBin();
  if (!imsgBin) {
    return {
      sent: false,
      simulated: false,
      handle,
      text,
      transport: "imsg",
      error: "imsg CLI not found (install via: brew install steipete/tap/imsg)",
    };
  }

  try {
    execFileSync(imsgBin, ["send", "--to", handle, "--text", text], {
      encoding: "utf8",
      timeout: 15000,
    });
    return {
      sent: true,
      simulated: false,
      handle,
      text,
      transport: "imsg",
    };
  } catch (err) {
    return {
      sent: false,
      simulated: false,
      handle,
      text,
      transport: "imsg",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Checks ~/Library/Messages/chat.db (read-only) for the latest manual is_from_me=1 message
 * to enforce a final active-human race check immediately before live Tier 1 dispatch.
 */
export function getLatestManualReplyIso(handle: string): string | null {
  const dbPath = path.join(os.homedir(), "Library", "Messages", "chat.db");
  const script = `
import json, os, re, sqlite3, sys
from datetime import datetime, timezone
db_path, target = sys.argv[1], sys.argv[2]
if not os.path.exists(db_path):
    print("null"); sys.exit(0)
def norm(h):
    if "@" in h: return h.lower().strip()
    d = re.sub(r"\\D", "", h)
    return d[1:] if len(d) == 11 and d.startswith("1") else d
tn = norm(target)
con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
rows = con.execute("""
SELECT h.id, MAX(m.date) FROM message m
JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
JOIN chat_handle_join chj ON chj.chat_id = cmj.chat_id
JOIN handle h ON h.ROWID = chj.handle_id
WHERE m.is_from_me = 1 AND m.date > 0
GROUP BY h.id
""").fetchall()
con.close()
best = None
for hid, dt in rows:
    hn = norm(hid or "")
    if hn == tn or (len(tn) >= 7 and (hn.endswith(tn) or tn.endswith(hn))):
        val = float(dt)
        if abs(val) > 1e12: val /= 1e9
        ts = val + 978307200
        if best is None or ts > best: best = ts
print(json.dumps(datetime.fromtimestamp(best, tz=timezone.utc).isoformat() if best else None))
`;
  try {
    const out = execFileSync("python3", ["-c", script, dbPath, handle], {
      encoding: "utf8",
      timeout: 3000,
    }).trim();
    return JSON.parse(out) as string | null;
  } catch {
    return null;
  }
}
