import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface OverlayPaths {
  overlayDir: string;
  envFile: string;
  statusFile: string;
  contactsFile: string;
  auditLogFile: string;
  digestQueueFile: string;
  approvalsFile: string;
  burstStateFile: string;
  styleExamplesDir: string;
  workspacesDir: string;
  chiefWorkspace: string;
  proxyWorkspace: string;
  agentsDir: string;
  chiefAgentDir: string;
  proxyAgentDir: string;
  renderedOpenClawConfig: string;
}

export function resolveRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Works both from src/config/ and dist/src/config/
  const candidate = path.resolve(here, "..", "..");
  if (fs.existsSync(path.join(candidate, "package.json"))) {
    return candidate;
  }
  return path.resolve(here, "..", "..", "..");
}

export function resolveOverlayDir(customDir?: string): string {
  const raw = customDir ?? process.env.LOCAL_CHIEF_HOME ?? path.join(os.homedir(), ".local-chief");
  return path.resolve(raw);
}

export function getOverlayPaths(customDir?: string): OverlayPaths {
  const overlayDir = resolveOverlayDir(customDir);
  return {
    overlayDir,
    envFile: path.join(overlayDir, ".env"),
    statusFile: path.join(overlayDir, "status.json"),
    contactsFile: path.join(overlayDir, "contacts.yaml"),
    auditLogFile: path.join(overlayDir, "audit.jsonl"),
    digestQueueFile: path.join(overlayDir, "digest_queue.jsonl"),
    approvalsFile: path.join(overlayDir, "approvals.json"),
    burstStateFile: path.join(overlayDir, "burst_state.json"),
    styleExamplesDir: path.join(overlayDir, "style_examples"),
    workspacesDir: path.join(overlayDir, "workspaces"),
    chiefWorkspace: path.join(overlayDir, "workspaces", "chief"),
    proxyWorkspace: path.join(overlayDir, "workspaces", "proxy"),
    agentsDir: path.join(overlayDir, "agents"),
    chiefAgentDir: path.join(overlayDir, "agents", "chief", "agent"),
    proxyAgentDir: path.join(overlayDir, "agents", "proxy", "agent"),
    renderedOpenClawConfig: path.join(overlayDir, "openclaw.rendered.json"),
  };
}

export function resolveOpenClawBin(): string | null {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "openclaw");
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  const fallback = path.join(os.homedir(), ".openclaw", "bin", "openclaw");
  return fs.existsSync(fallback) ? fallback : null;
}

export function resolveImsgBin(): string | null {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "imsg");
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  for (const candidate of ["/opt/homebrew/bin/imsg", "/usr/local/bin/imsg"]) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}
