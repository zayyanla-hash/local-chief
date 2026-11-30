import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getOverlayPaths, resolveImsgBin, resolveRepoRoot, type OverlayPaths } from "../config/paths.js";
import type { ContactEntry } from "../config/schemas.js";

export interface RenderOpenClawOptions {
  paths?: OverlayPaths;
  repoRoot?: string;
  imsgPath?: string;
  chatDbPath?: string;
  telegramBotToken?: string;
  telegramUserId?: string;
  allowFrom?: string[];
  contacts?: ContactEntry[];
}

export function renderOpenClawConfig(options: RenderOpenClawOptions = {}): Record<string, unknown> {
  const repoRoot = options.repoRoot ?? resolveRepoRoot();
  const paths = options.paths ?? getOverlayPaths();
  const templatePath = path.join(repoRoot, "templates", "openclaw.template.json");
  const rawTemplate = fs.readFileSync(templatePath, "utf8");

  const imsgPath = options.imsgPath ?? resolveImsgBin() ?? "/opt/homebrew/bin/imsg";
  const chatDbPath = options.chatDbPath ?? path.join(os.homedir(), "Library", "Messages", "chat.db");
  const telegramBotToken = options.telegramBotToken ?? "${TELEGRAM_BOT_TOKEN}";
  const telegramUserId = options.telegramUserId ?? "${TELEGRAM_USER_ID}";
  const firstAllow = options.allowFrom?.[0] ?? "+15550100000";

  const substituted = rawTemplate
    .replaceAll("{{OVERLAY_DIR}}", paths.overlayDir)
    .replaceAll("{{REPO_DIR}}", repoRoot)
    .replaceAll("{{IMSG_PATH}}", imsgPath)
    .replaceAll("{{CHAT_DB_PATH}}", chatDbPath)
    .replaceAll("{{TELEGRAM_BOT_TOKEN}}", telegramBotToken)
    .replaceAll("{{TELEGRAM_USER_ID}}", telegramUserId)
    .replaceAll("{{IMESSAGE_ALLOWLIST_PLACEHOLDER}}", firstAllow);

  const parsed = JSON.parse(substituted) as Record<string, unknown>;

  if (options.allowFrom && options.allowFrom.length > 0) {
    const channels = parsed.channels as Record<string, Record<string, unknown>>;
    channels.imessage.allowFrom = options.allowFrom;
  }

  // If no Telegram token was configured yet, disable telegram channel cleanly so OpenClaw stays valid
  if (!options.telegramBotToken || options.telegramBotToken.startsWith("${")) {
    if (!process.env.TELEGRAM_BOT_TOKEN) {
      const channels = parsed.channels as Record<string, Record<string, unknown>>;
      channels.telegram.enabled = false;
    }
  }

  return parsed;
}
