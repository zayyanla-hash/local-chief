import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import {
  getOverlayPaths,
  resolveImsgBin,
  resolveOpenClawBin,
  resolveRepoRoot,
} from "../config/paths.js";
import {
  atomicWriteFile,
  ensureOverlayStructure,
  readContacts,
  readStatus,
  writeContacts,
  writeStatus,
} from "../config/store.js";
import { renderOpenClawConfig } from "./renderOpenClaw.js";

function findGgufModels(): string[] {
  const modelsDir = path.join(os.homedir(), ".models");
  if (!fs.existsSync(modelsDir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(modelsDir, { withFileTypes: true })) {
    const full = path.join(modelsDir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".gguf")) {
      results.push(full);
    } else if (entry.isDirectory()) {
      for (const sub of fs.readdirSync(full)) {
        if (sub.toLowerCase().endsWith(".gguf")) {
          results.push(path.join(full, sub));
        }
      }
    }
  }
  return results;
}

function checkCommand(cmd: string): string | null {
  try {
    return execFileSync("which", [cmd], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

function copyWorkspaceTemplates(repoRoot: string, overlayPaths: ReturnType<typeof getOverlayPaths>): void {
  const copyIfMissing = (src: string, dst: string) => {
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, 0o600);
    }
  };

  copyIfMissing(
    path.join(repoRoot, "templates", "chief", "SOUL.md"),
    path.join(overlayPaths.chiefWorkspace, "SOUL.md"),
  );
  copyIfMissing(
    path.join(repoRoot, "templates", "chief", "AGENTS.md"),
    path.join(overlayPaths.chiefWorkspace, "AGENTS.md"),
  );
  copyIfMissing(
    path.join(repoRoot, "templates", "chief", "skills", "proactive-checkin", "SKILL.md"),
    path.join(overlayPaths.chiefWorkspace, "skills", "proactive-checkin", "SKILL.md"),
  );
  copyIfMissing(
    path.join(repoRoot, "templates", "chief", "skills", "memory-forget", "SKILL.md"),
    path.join(overlayPaths.chiefWorkspace, "skills", "memory-forget", "SKILL.md"),
  );

  const memoryMd = path.join(overlayPaths.chiefWorkspace, "MEMORY.md");
  if (!fs.existsSync(memoryMd)) {
    atomicWriteFile(
      memoryMd,
      "# MEMORY.md\n\nInspectable personal memory managed by Chief. Use `/forget <topic>` anytime to delete entries.\n",
      0o600,
    );
  }

  copyIfMissing(
    path.join(repoRoot, "templates", "proxy", "SOUL.md"),
    path.join(overlayPaths.proxyWorkspace, "SOUL.md"),
  );
  copyIfMissing(
    path.join(repoRoot, "templates", "proxy", "AGENTS.md"),
    path.join(overlayPaths.proxyWorkspace, "AGENTS.md"),
  );
}

export async function runInitWizard(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const paths = getOverlayPaths();
  const repoRoot = resolveRepoRoot();

  try {
    console.log("\nlocal-chief Setup Wizard");
    console.log("========================\n");

    // 1. Environment & Permissions Check
    const openclawBin = resolveOpenClawBin();
    const imsgBin = resolveImsgBin();
    const llamaBin = checkCommand("llama-server");
    const chatDbPath = path.join(os.homedir(), "Library", "Messages", "chat.db");
    let chatDbReadable = false;
    try {
      fs.accessSync(chatDbPath, fs.constants.R_OK);
      chatDbReadable = true;
    } catch {
      chatDbReadable = false;
    }

    console.log("1. Environment & macOS Permissions Check:");
    console.log(`   • Node.js:       ${process.version}`);
    console.log(`   • OpenClaw CLI:  ${openclawBin ?? "NOT FOUND"}`);
    console.log(`   • imsg CLI:      ${imsgBin ?? "NOT FOUND (run: brew install steipete/tap/imsg)"}`);
    console.log(`   • llama-server:  ${llamaBin ?? "NOT FOUND (run: brew install llama.cpp)"}`);
    console.log(
      `   • chat.db FDA:   ${chatDbReadable ? "Readable (Full Disk Access OK)" : "NOT READABLE — grant Full Disk Access to your terminal in System Settings > Privacy & Security"}`,
    );

    const models = findGgufModels();
    if (models.length > 0) {
      console.log(`   • Local GGUF:    ${models[0]}`);
    } else {
      console.log(
        "   • Local GGUF:    None in ~/.models/ (download Ternary-Bonsai-2.5-27B-GGUF or Ternary-Bonsai-2-9B before live replies)",
      );
    }

    // 2. Scaffold private overlay
    console.log(`\n2. Private Overlay Directory: ${paths.overlayDir}`);
    ensureOverlayStructure(paths);
    copyWorkspaceTemplates(repoRoot, paths);
    if (!fs.existsSync(paths.contactsFile)) {
      writeContacts({ contacts: [] }, paths);
    }
    if (!fs.existsSync(paths.statusFile)) {
      writeStatus(readStatus(paths), paths);
    }
    console.log("   • Isolated workspaces & agentDirs created (0700/0600 permissions).");

    // 3. Channel & Optional Frontier Credentials (written only to ~/.local-chief/.env)
    console.log("\n3. Chief Private Channel (Telegram) & Optional Fallback:");
    const tgToken = (
      await rl.question("   Telegram Bot Token for Chief (press Enter to skip for local dry-run): ")
    ).trim();
    let tgUserId = "";
    if (tgToken) {
      tgUserId = (await rl.question("   Your Telegram numeric User/Chat ID: ")).trim();
    }
    const frontierKey = (
      await rl.question(
        "   Optional frontier fallback API key for Chief only (never passed to proxy; Enter to skip): ",
      )
    ).trim();

    const envLines: string[] = [];
    if (tgToken) envLines.push(`TELEGRAM_BOT_TOKEN=${tgToken}`);
    if (tgUserId) envLines.push(`TELEGRAM_USER_ID=${tgUserId}`);
    if (frontierKey) envLines.push(`CHIEF_FALLBACK_API_KEY=${frontierKey}`);
    if (envLines.length > 0) {
      atomicWriteFile(paths.envFile, envLines.join("\n") + "\n", 0o600);
      console.log(`   • Saved secrets securely to ${paths.envFile} (mode 0600).`);
    }

    // 4. Optional first contact
    const existingContacts = readContacts(paths);
    if (existingContacts.contacts.length === 0) {
      const addFirst = (await rl.question("\n4. Add your first allowlisted contact now? [y/N]: "))
        .trim()
        .toLowerCase();
      if (addFirst === "y" || addFirst === "yes") {
        const name = (await rl.question("   Contact display name (e.g. Alex): ")).trim();
        const handle = (
          await rl.question("   Phone (E.164 +1XXXXXXXXXX) or Apple ID email: ")
        ).trim();
        const tierRaw = (
          await rl.question("   Tier [auto / approve / digest] (default: approve): ")
        )
          .trim()
          .toLowerCase();
        const tier =
          tierRaw === "auto" || tierRaw === "digest" || tierRaw === "approve" ? tierRaw : "approve";
        const slug = name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || "contact1";
        existingContacts.contacts.push({ slug, name, handle, tier });
        writeContacts(existingContacts, paths);
        console.log(`   • Added ${name} (${slug}) as Tier '${tier}'.`);
      }
    }

    // 5. Render OpenClaw config & offer safe dry-run patch verification
    const contacts = readContacts(paths).contacts;
    const allowFrom = contacts.map((c) => c.handle);
    const rendered = renderOpenClawConfig({
      paths,
      repoRoot,
      imsgPath: imsgBin ?? "/opt/homebrew/bin/imsg",
      chatDbPath,
      telegramBotToken: tgToken || undefined,
      telegramUserId: tgUserId || undefined,
      allowFrom,
      contacts,
    });
    atomicWriteFile(paths.renderedOpenClawConfig, JSON.stringify(rendered, null, 2) + "\n", 0o600);
    console.log(`\n5. Rendered OpenClaw multi-agent config -> ${paths.renderedOpenClawConfig}`);

    if (openclawBin) {
      const runDryPatch = (
        await rl.question(
          "   Run `openclaw config patch --dry-run` to verify against your live OpenClaw? [Y/n]: ",
        )
      )
        .trim()
        .toLowerCase();
      if (runDryPatch === "" || runDryPatch === "y" || runDryPatch === "yes") {
        try {
          const out = execFileSync(
            openclawBin,
            ["config", "patch", "--file", paths.renderedOpenClawConfig, "--dry-run"],
            { encoding: "utf8" },
          );
          console.log("   • OpenClaw dry-run patch succeeded:\n" + out.trim());
        } catch (err) {
          console.log(
            "   • OpenClaw dry-run patch reported an issue:",
            err instanceof Error ? err.message : String(err),
          );
        }
      }
      console.log(
        `\n   To apply live later (after backing up ~/.openclaw/openclaw.json):\n   ${openclawBin} config patch --file "${paths.renderedOpenClawConfig}"`,
      );
    }

    console.log("\nSetup complete! Next steps:");
    console.log('  • Add contacts & extract style:  chief contacts add');
    console.log('  • Enable away mode (3h):         chief status "in deep work, back at 5" --ttl 3h');
    console.log('  • Test safely without sending:   chief test "Alex" "still down for Fri?" --dry-run\n');
  } finally {
    rl.close();
  }
}
