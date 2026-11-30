import { execFileSync } from "node:child_process";

export const EMERGENCY_KEYWORDS = [
  "emergency",
  "911",
  "hospital",
  "accident",
  "call me",
  "outside",
  "pick me up",
  "crying",
  "hurt",
  "mad at me",
] as const;

const EMERGENCY_PATTERNS: Array<{ keyword: string; regex: RegExp }> = EMERGENCY_KEYWORDS.map((kw) => ({
  keyword: kw,
  regex: new RegExp(`\\b${kw.replace(/\s+/g, "\\s+")}\\b`, "i"),
}));

export interface EmergencyCheckResult {
  triggered: boolean;
  matchedKeywords: string[];
}

export function detectEmergency(text: string): EmergencyCheckResult {
  const matchedKeywords: string[] = [];
  for (const { keyword, regex } of EMERGENCY_PATTERNS) {
    if (regex.test(text)) {
      matchedKeywords.push(keyword);
    }
  }
  return {
    triggered: matchedKeywords.length > 0,
    matchedKeywords,
  };
}

export interface NotificationResult {
  sent: boolean;
  simulated: boolean;
  title: string;
  body: string;
  error?: string;
}

export function sendMacNotification(
  title: string,
  body: string,
  dryRun = false,
): NotificationResult {
  if (dryRun || process.platform !== "darwin") {
    return { sent: false, simulated: true, title, body };
  }

  // Pass title/body via argv to AppleScript `on run argv` so zero shell/string interpolation occurs.
  const script = [
    "on run argv",
    "  set notifTitle to item 1 of argv",
    "  set notifBody to item 2 of argv",
    "  display notification notifBody with title notifTitle",
    "end run",
  ].join("\n");

  try {
    execFileSync("osascript", ["-e", script, title.slice(0, 80), body.slice(0, 180)], {
      stdio: "ignore",
      timeout: 3000,
    });
    return { sent: true, simulated: false, title, body };
  } catch (err) {
    return {
      sent: false,
      simulated: false,
      title,
      body,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
