import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { getOverlayPaths, type OverlayPaths } from "./paths.js";
import {
  ApprovalsFileSchema,
  AuditEventSchema,
  ContactsFileSchema,
  DigestEntrySchema,
  StatusSchema,
  type ApprovalItem,
  type ApprovalsFile,
  type AuditEvent,
  type ContactEntry,
  type ContactsFile,
  type DigestEntry,
  type StatusConfig,
} from "./schemas.js";

export const AUDIT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB rotation cap

export interface BurstTrackerState {
  threads: Record<
    string,
    {
      inbound_timestamps: string[];
      last_proxy_reply_at?: string;
      last_manual_reply_at?: string;
    }
  >;
}

export function ensureOverlayStructure(paths: OverlayPaths = getOverlayPaths()): void {
  const dirs = [
    paths.overlayDir,
    paths.styleExamplesDir,
    paths.workspacesDir,
    paths.chiefWorkspace,
    paths.proxyWorkspace,
    paths.agentsDir,
    paths.chiefAgentDir,
    paths.proxyAgentDir,
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

export function atomicWriteFile(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  fs.chmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, filePath);
}

export function readStatus(paths: OverlayPaths = getOverlayPaths()): StatusConfig {
  if (!fs.existsSync(paths.statusFile)) {
    return {
      enabled: false,
      text: "away from my phone",
      expires_at: new Date(0).toISOString(),
    };
  }
  const raw = JSON.parse(fs.readFileSync(paths.statusFile, "utf8")) as unknown;
  return StatusSchema.parse(raw);
}

export function writeStatus(status: StatusConfig, paths: OverlayPaths = getOverlayPaths()): void {
  const parsed = StatusSchema.parse(status);
  atomicWriteFile(paths.statusFile, JSON.stringify(parsed, null, 2) + "\n", 0o600);
}

export function readContacts(paths: OverlayPaths = getOverlayPaths()): ContactsFile {
  if (!fs.existsSync(paths.contactsFile)) {
    return { contacts: [] };
  }
  const rawText = fs.readFileSync(paths.contactsFile, "utf8");
  const parsedYaml = (YAML.parse(rawText) ?? { contacts: [] }) as unknown;
  return ContactsFileSchema.parse(parsedYaml);
}

export function writeContacts(data: ContactsFile, paths: OverlayPaths = getOverlayPaths()): void {
  const validated = ContactsFileSchema.parse(data);
  atomicWriteFile(paths.contactsFile, YAML.stringify(validated), 0o600);
}

export function normalizeHandle(handle: string): string {
  const trimmed = handle.trim();
  if (trimmed.includes("@")) {
    return trimmed.toLowerCase();
  }
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) {
    return digits.slice(1);
  }
  return digits || trimmed.toLowerCase();
}

export function findContact(
  contacts: ContactsFile,
  slugOrHandleOrName: string,
): ContactEntry | undefined {
  const needle = slugOrHandleOrName.trim().toLowerCase();
  const normNeedle = normalizeHandle(slugOrHandleOrName);
  return contacts.contacts.find((c) => {
    if (c.slug.toLowerCase() === needle || c.name.toLowerCase() === needle) {
      return true;
    }
    const normHandle = normalizeHandle(c.handle);
    return normHandle === normNeedle;
  });
}

export function rotateFileIfNeeded(filePath: string, maxBytes: number = AUDIT_MAX_BYTES): boolean {
  if (!fs.existsSync(filePath)) {
    return false;
  }
  const stat = fs.statSync(filePath);
  if (stat.size < maxBytes) {
    return false;
  }
  const rotatedPath = `${filePath}.1`;
  if (fs.existsSync(rotatedPath)) {
    fs.unlinkSync(rotatedPath);
  }
  fs.renameSync(filePath, rotatedPath);
  return true;
}

export function appendAuditLog(
  event: AuditEvent,
  paths: OverlayPaths = getOverlayPaths(),
  maxBytes: number = AUDIT_MAX_BYTES,
): void {
  const validated = AuditEventSchema.parse(event);
  fs.mkdirSync(paths.overlayDir, { recursive: true, mode: 0o700 });
  rotateFileIfNeeded(paths.auditLogFile, maxBytes);
  fs.appendFileSync(paths.auditLogFile, JSON.stringify(validated) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
}

export function readApprovals(paths: OverlayPaths = getOverlayPaths()): ApprovalsFile {
  if (!fs.existsSync(paths.approvalsFile)) {
    return { items: [] };
  }
  const raw = JSON.parse(fs.readFileSync(paths.approvalsFile, "utf8")) as unknown;
  return ApprovalsFileSchema.parse(raw);
}

export function writeApprovals(data: ApprovalsFile, paths: OverlayPaths = getOverlayPaths()): void {
  const validated = ApprovalsFileSchema.parse(data);
  atomicWriteFile(paths.approvalsFile, JSON.stringify(validated, null, 2) + "\n", 0o600);
}

export function enqueueApproval(
  item: ApprovalItem,
  paths: OverlayPaths = getOverlayPaths(),
): void {
  const existing = readApprovals(paths);
  existing.items.push(item);
  // Keep bounded history (most recent 200 items) to honor low-disk budget
  if (existing.items.length > 200) {
    existing.items = existing.items.slice(-200);
  }
  writeApprovals(existing, paths);
}

export function appendDigestEntry(
  entry: DigestEntry,
  paths: OverlayPaths = getOverlayPaths(),
): void {
  const validated = DigestEntrySchema.parse(entry);
  fs.mkdirSync(paths.overlayDir, { recursive: true, mode: 0o700 });
  rotateFileIfNeeded(paths.digestQueueFile, AUDIT_MAX_BYTES);
  fs.appendFileSync(paths.digestQueueFile, JSON.stringify(validated) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
}

export function readDigestEntries(paths: OverlayPaths = getOverlayPaths()): DigestEntry[] {
  if (!fs.existsSync(paths.digestQueueFile)) {
    return [];
  }
  const lines = fs
    .readFileSync(paths.digestQueueFile, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.map((l) => DigestEntrySchema.parse(JSON.parse(l) as unknown));
}

export function clearDigestEntries(paths: OverlayPaths = getOverlayPaths()): void {
  if (fs.existsSync(paths.digestQueueFile)) {
    atomicWriteFile(paths.digestQueueFile, "", 0o600);
  }
}

export function readBurstState(paths: OverlayPaths = getOverlayPaths()): BurstTrackerState {
  if (!fs.existsSync(paths.burstStateFile)) {
    return { threads: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(paths.burstStateFile, "utf8")) as BurstTrackerState;
    return parsed && typeof parsed.threads === "object" ? parsed : { threads: {} };
  } catch {
    return { threads: {} };
  }
}

export function writeBurstState(
  state: BurstTrackerState,
  paths: OverlayPaths = getOverlayPaths(),
): void {
  atomicWriteFile(paths.burstStateFile, JSON.stringify(state, null, 2) + "\n", 0o600);
}
