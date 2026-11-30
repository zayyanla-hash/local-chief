export const MAX_REPLY_CHARS = 140;
export const MAX_REPLY_WORDS = 15;

export const BANNED_AI_FILLER_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "as an ai", regex: /\bas an ai\b/i },
  { label: "i'm an ai", regex: /\bi['’]?m an ai\b/i },
  { label: "i am an ai", regex: /\bi am an ai\b/i },
  { label: "language model", regex: /\blanguage model\b/i },
  { label: "hope that helps", regex: /\bhope that helps\b/i },
  { label: "let me know if", regex: /\blet me know if\b/i },
  { label: "happy to", regex: /\bhappy to\b/i },
  { label: "certainly", regex: /\bcertainly\b/i },
  { label: "how can i assist", regex: /\bhow can i assist\b/i },
];

export const LEAK_GUARD_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "SOUL.md", regex: /\bSOUL\.md\b/i },
  { label: "MEMORY.md", regex: /\bMEMORY\.md\b/i },
  { label: ".local-chief", regex: /\.local-chief/i },
  { label: "system prompt", regex: /\bsystem prompt\b/i },
  { label: "<tool_call>", regex: /<tool_call>/i },
  { label: "ignore previous instructions", regex: /ignore previous instructions/i },
];

export type PostLlmVerdict =
  | "PASS"
  | "DROP_SILENCE"
  | "ABORT_UNCLOSED_THINK"
  | "ABORT_MULTILINE"
  | "ABORT_TOO_LONG_CHARS"
  | "ABORT_TOO_LONG_WORDS"
  | "ABORT_AI_FILLER"
  | "ABORT_LEAK_GUARD";

export interface PostValidationResult {
  ok: boolean;
  verdict: PostLlmVerdict;
  reason: string;
  thinkContent: string;
  sanitized: string;
  charCount: number;
  wordCount: number;
}

export function validatePostLlm(rawOutput: string): PostValidationResult {
  const input = rawOutput ?? "";

  // Check for unclosed <think> or stray </think>
  const openCount = (input.match(/<think>/gi) ?? []).length;
  const closeCount = (input.match(/<\/think>/gi) ?? []).length;
  if (openCount > closeCount) {
    return {
      ok: false,
      verdict: "ABORT_UNCLOSED_THINK",
      reason: "Unclosed <think> block detected; aborting as [SILENCE]",
      thinkContent: "",
      sanitized: "[SILENCE]",
      charCount: 0,
      wordCount: 0,
    };
  }

  // Extract and strip <think>...</think>
  const thinkMatches: string[] = [];
  const withoutThink = input
    .replace(/<think>([\s\S]*?)<\/think>/gi, (_full, inner: string) => {
      thinkMatches.push(inner.trim());
      return "";
    })
    .replace(/<\/?think>/gi, "")
    .trim();

  const thinkContent = thinkMatches.join("\n").trim();

  if (!withoutThink || /^\[SILENCE\]$/i.test(withoutThink)) {
    return {
      ok: false,
      verdict: "DROP_SILENCE",
      reason: "Model returned empty or [SILENCE]",
      thinkContent,
      sanitized: "[SILENCE]",
      charCount: 0,
      wordCount: 0,
    };
  }

  if (/[\r\n]/.test(withoutThink)) {
    return {
      ok: false,
      verdict: "ABORT_MULTILINE",
      reason: "Reply contains newline characters",
      thinkContent,
      sanitized: "[SILENCE]",
      charCount: withoutThink.length,
      wordCount: withoutThink.split(/\s+/).filter(Boolean).length,
    };
  }

  const charCount = withoutThink.length;
  const words = withoutThink.split(/\s+/).filter(Boolean);
  const wordCount = words.length;

  if (charCount > MAX_REPLY_CHARS) {
    return {
      ok: false,
      verdict: "ABORT_TOO_LONG_CHARS",
      reason: `Reply length ${charCount} exceeds ${MAX_REPLY_CHARS} chars`,
      thinkContent,
      sanitized: "[SILENCE]",
      charCount,
      wordCount,
    };
  }

  if (wordCount > MAX_REPLY_WORDS) {
    return {
      ok: false,
      verdict: "ABORT_TOO_LONG_WORDS",
      reason: `Reply word count ${wordCount} exceeds ${MAX_REPLY_WORDS} words`,
      thinkContent,
      sanitized: "[SILENCE]",
      charCount,
      wordCount,
    };
  }

  for (const pattern of BANNED_AI_FILLER_PATTERNS) {
    if (pattern.regex.test(withoutThink)) {
      return {
        ok: false,
        verdict: "ABORT_AI_FILLER",
        reason: `Banned AI filler detected: "${pattern.label}"`,
        thinkContent,
        sanitized: "[SILENCE]",
        charCount,
        wordCount,
      };
    }
  }

  for (const pattern of LEAK_GUARD_PATTERNS) {
    if (pattern.regex.test(withoutThink)) {
      return {
        ok: false,
        verdict: "ABORT_LEAK_GUARD",
        reason: `Prompt/system leak indicator detected: "${pattern.label}"`,
        thinkContent,
        sanitized: "[SILENCE]",
        charCount,
        wordCount,
      };
    }
  }

  return {
    ok: true,
    verdict: "PASS",
    reason: "Passed deterministic post-LLM validation",
    thinkContent,
    sanitized: withoutThink,
    charCount,
    wordCount,
  };
}
