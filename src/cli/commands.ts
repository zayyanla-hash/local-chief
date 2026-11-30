import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { processInboundMessage, resolveApproval } from "../bridge/approvalBroker.js";
import { getOverlayPaths, resolveRepoRoot } from "../config/paths.js";
import type { ContactTier, ContactsFile, StatusConfig } from "../config/schemas.js";
import {
  clearDigestEntries,
  ensureOverlayStructure,
  findContact,
  readApprovals,
  readContacts,
  readDigestEntries,
  readStatus,
  writeContacts,
  writeStatus,
} from "../config/store.js";
import { isStatusActive } from "../guard/policyEngine.js";

export function parseDurationMs(ttl: string): number {
  const match = ttl.trim().match(/^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/i);
  if (!match) {
    throw new Error(`Invalid TTL '${ttl}'. Use formats like 30m, 3h, 1d.`);
  }
  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  const mult = unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
  return Math.round(value * mult);
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "contact"
  );
}

function runStyleExtraction(handle: string, slug: string): void {
  const paths = getOverlayPaths();
  const script = path.join(resolveRepoRoot(), "python", "extract_style.py");
  console.log(`Extracting iMessage style pairs for ${slug} (${handle})...`);
  const out = execFileSync(
    "python3",
    [script, "--handle", handle, "--slug", slug, "--out-dir", paths.styleExamplesDir],
    { encoding: "utf8" },
  );
  console.log("  ->", out.trim());
}

export async function handleContactsCommand(args: string[]): Promise<void> {
  const paths = getOverlayPaths();
  ensureOverlayStructure(paths);
  const sub = args[0] ?? "list";

  if (sub === "list") {
    const file = readContacts(paths);
    if (file.contacts.length === 0) {
      console.log("No contacts configured yet. Run: chief contacts add");
      return;
    }
    console.log("Configured Contacts (~/.local-chief/contacts.yaml):");
    for (const c of file.contacts) {
      const styleExists = fs.existsSync(path.join(paths.styleExamplesDir, `${c.slug}.json`));
      console.log(
        `  • ${c.name} [${c.slug}] | ${c.handle} | tier=${c.tier} | style=${styleExists ? "extracted" : "none"}`,
      );
    }
    return;
  }

  if (sub === "add") {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const name = (await rl.question("Contact display name: ")).trim();
      if (!name) throw new Error("Contact name is required.");
      const handle = (await rl.question("Phone (E.164 +1XXXXXXXXXX) or Apple ID email: ")).trim();
      if (!handle) throw new Error("Contact handle is required.");
      const tierInput = (await rl.question("Policy tier [auto / approve / digest] (default: approve): "))
        .trim()
        .toLowerCase();
      const tier: ContactTier =
        tierInput === "auto" || tierInput === "digest" || tierInput === "approve"
          ? tierInput
          : "approve";
      const slug = slugify(name);

      const file = readContacts(paths);
      const existingIdx = file.contacts.findIndex((c) => c.slug === slug);
      const entry = { slug, name, handle, tier };
      if (existingIdx >= 0) {
        file.contacts[existingIdx] = entry;
      } else {
        file.contacts.push(entry);
      }
      writeContacts(file, paths);
      console.log(`Saved ${name} (${slug}) with tier='${tier}'.`);

      const doExtract = (await rl.question("Extract iMessage style examples now? [Y/n]: "))
        .trim()
        .toLowerCase();
      if (doExtract === "" || doExtract === "y" || doExtract === "yes") {
        try {
          runStyleExtraction(handle, slug);
        } catch (err) {
          console.log(
            "Style extraction skipped/failed:",
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    } finally {
      rl.close();
    }
    return;
  }

  if (sub === "tier") {
    const [, slugOrName, newTier] = args;
    if (!slugOrName || !newTier || !["auto", "approve", "digest"].includes(newTier)) {
      throw new Error("Usage: chief contacts tier <slug|name> <auto|approve|digest>");
    }
    const file = readContacts(paths);
    const contact = findContact(file, slugOrName);
    if (!contact) throw new Error(`Contact '${slugOrName}' not found.`);
    contact.tier = newTier as ContactTier;
    writeContacts(file, paths);
    console.log(`Updated ${contact.name} (${contact.slug}) -> tier='${contact.tier}'.`);
    return;
  }

  if (sub === "extract") {
    const target = args[1];
    const file = readContacts(paths);
    const list = target ? [findContact(file, target)].filter(Boolean) : file.contacts;
    if (list.length === 0) {
      throw new Error(target ? `Contact '${target}' not found.` : "No contacts configured.");
    }
    for (const c of list) {
      if (c) runStyleExtraction(c.handle, c.slug);
    }
    return;
  }

  throw new Error(`Unknown contacts subcommand '${sub}'. Use: list | add | tier | extract`);
}

export function handleStatusCommands(cmd: "on" | "off" | "status" | "state", args: string[]): void {
  const paths = getOverlayPaths();
  ensureOverlayStructure(paths);

  if (cmd === "state") {
    const s = readStatus(paths);
    const active = isStatusActive(s, Date.now());
    console.log(`Away Proxy: ${active ? "ACTIVE" : s.enabled ? "EXPIRED" : "OFF"}`);
    console.log(`  Text:       "${s.text}"`);
    console.log(`  Expires at: ${s.expires_at}`);
    return;
  }

  if (cmd === "off") {
    const current = readStatus(paths);
    writeStatus({ ...current, enabled: false }, paths);
    console.log("Away proxy kill switch disabled (OFF).");
    return;
  }

  // Parse --text / positional text and --ttl
  let text = "";
  let ttl = "3h";
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--ttl" && args[i + 1]) {
      ttl = args[++i];
    } else if (a === "--text" && args[i + 1]) {
      text = args[++i];
    } else if (!a.startsWith("--")) {
      text = text ? `${text} ${a}` : a;
    }
  }

  const current = readStatus(paths);
  const finalText = text || current.text || "away from my phone";
  const expiresAt = new Date(Date.now() + parseDurationMs(ttl)).toISOString();
  writeStatus({ enabled: true, text: finalText, expires_at: expiresAt }, paths);
  console.log(`Away proxy ON: "${finalText}" (expires ${expiresAt})`);
}

export async function handleApproveCommand(): Promise<void> {
  const paths = getOverlayPaths();
  const pending = readApprovals(paths).items.filter((i) => i.status === "pending");
  if (pending.length === 0) {
    console.log("No pending Tier 2 approval drafts.");
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const item of pending) {
      console.log(`\n[${item.id}] ${item.contact_name}: '${item.incoming_text}' -> Draft: '${item.draft}'`);
      const ans = (await rl.question("Action [y / edit / skip]: ")).trim().toLowerCase();
      if (ans === "y" || ans === "yes") {
        const res = resolveApproval(item.id, "y", { dryRun: false, paths });
        console.log(
          res.sendResult?.sent
            ? `  Sent to ${item.handle}.`
            : `  Approved (send error: ${res.sendResult?.error ?? "unknown"}).`,
        );
      } else if (ans === "edit" || ans === "e") {
        const edited = (await rl.question("New reply (<= 15 words, <= 140 chars): ")).trim();
        const res = resolveApproval(item.id, "edit", { editedText: edited, dryRun: false, paths });
        console.log(
          res.sendResult?.sent
            ? `  Edited reply sent to ${item.handle}.`
            : `  Edited (send error: ${res.sendResult?.error ?? "unknown"}).`,
        );
      } else {
        resolveApproval(item.id, "skip", { paths });
        console.log("  Skipped.");
      }
    }
  } finally {
    rl.close();
  }
}

export async function handleDigestCommand(args: string[]): Promise<void> {
  const paths = getOverlayPaths();
  const entries = readDigestEntries(paths);
  if (entries.length === 0) {
    console.log("Tier 3 digest queue is empty.");
    return;
  }
  console.log(`Tier 3 Digest Queue (${entries.length} items):`);
  for (const e of entries) {
    console.log(
      `  • [${e.timestamp}] ${e.contact_name}${e.is_group ? " (group)" : ""}: "${e.incoming_text}" (${e.reason})`,
    );
  }
  if (args.includes("--clear")) {
    clearDigestEntries(paths);
    console.log("Cleared digest queue.");
  }
}

export async function handleTestCommand(args: string[]): Promise<void> {
  const paths = getOverlayPaths();
  let dryRun = true;
  let liveLlm = false;
  let tierOverride: ContactTier | undefined;
  let statusTextOverride: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--dry-run") {
      dryRun = true;
    } else if (a === "--live") {
      liveLlm = true;
    } else if (a === "--tier" && args[i + 1]) {
      const val = args[++i];
      if (val === "auto" || val === "approve" || val === "digest") {
        tierOverride = val;
      }
    } else if (a === "--status" && args[i + 1]) {
      statusTextOverride = args[++i];
    } else if (!a.startsWith("--")) {
      positional.push(a);
    }
  }

  const [contactArg, incomingArg] = positional;
  if (!contactArg || !incomingArg) {
    throw new Error(
      'Usage: chief test "<contact>" "<incoming message>" [--dry-run] [--live] [--tier auto|approve|digest]',
    );
  }

  const existingContacts = readContacts(paths);
  let contact = findContact(existingContacts, contactArg);
  let contactsOverride: ContactsFile | undefined;

  if (!contact) {
    const slug = slugify(contactArg);
    contact = {
      slug,
      name: contactArg,
      handle: "+15550109999",
      tier: tierOverride ?? "approve",
    };
    contactsOverride = { contacts: [...existingContacts.contacts, contact] };
  } else if (tierOverride) {
    contactsOverride = {
      contacts: existingContacts.contacts.map((c) =>
        c.slug === contact!.slug ? { ...c, tier: tierOverride! } : c,
      ),
    };
    contact = { ...contact, tier: tierOverride };
  }

  const currentStatus = readStatus(paths);
  const statusOverride: StatusConfig | undefined =
    !isStatusActive(currentStatus, Date.now()) || statusTextOverride
      ? {
          enabled: true,
          text: statusTextOverride ?? (currentStatus.text || "deep work until 5pm"),
          expires_at: new Date(Date.now() + 3 * 3_600_000).toISOString(),
        }
      : undefined;

  const report = await processInboundMessage(
    {
      contact_slug: contact.slug,
      handle: contact.handle,
      incoming_text: incomingArg,
      is_group: false,
      timestamp: new Date().toISOString(),
    },
    {
      paths,
      dryRun,
      liveLlm,
      statusOverride,
      contactsOverride,
      skipJitter: true,
    },
  );

  console.log("\n=== local-chief Dry-Run Pipeline Report ===");
  console.log(`Contact:   ${contact.name} (${contact.slug}) | Tier: ${report.postDecision.tier}`);
  console.log(`Incoming:  "${incomingArg}"`);
  console.log(`Style Top-${report.stylePairs.length}:`);
  if (report.stylePairs.length === 0) {
    console.log("  (no extracted style pairs found; using ultra-brief fallback tone)");
  } else {
    for (const pair of report.stylePairs) {
      console.log(`  - them: "${pair.them}" -> me: "${pair.me}" (score=${pair.score ?? 0})`);
    }
  }
  console.log(`Pre-LLM:   ${report.preDecision.allowLlm ? "ALLOW" : "BLOCK"} (${report.preDecision.reason})`);
  if (report.llmResult) {
    console.log(`Raw LLM:   ${report.llmResult.rawOutput}`);
  }
  console.log(
    `MCP Guard: ${report.postDecision.validation?.verdict ?? report.postDecision.action} — ${report.postDecision.reason}`,
  );
  if (report.postDecision.approvalCard) {
    console.log(`Chief Card: ${report.postDecision.approvalCard}`);
  }
  console.log(
    `Simulated Action: ${report.postDecision.action}${report.postDecision.finalReply ? ` -> "${report.postDecision.finalReply}"` : ""}\n`,
  );
}
