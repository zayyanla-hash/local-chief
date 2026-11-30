#!/usr/bin/env node
import {
  handleApproveCommand,
  handleContactsCommand,
  handleDigestCommand,
  handleStatusCommands,
  handleTestCommand,
} from "../src/cli/commands.js";
import { runInitWizard } from "../src/cli/initWizard.js";

function printHelp(): void {
  console.log(`local-chief — Privacy-Preserving Two-Brain Assistant & iMessage Proxy

Usage:
  chief init                              Guided setup wizard (no raw JSON editing)
  chief contacts [list|add|tier|extract]  Manage allowlisted contacts & style extraction
  chief on [--text "..."] [--ttl 3h]      Enable away-mode proxy
  chief off                               Disable away-mode kill switch
  chief status "<text>" [--ttl 3h]        Set away status text & TTL
  chief state                             Show current away status & expiration
  chief approve                           Review pending Tier 2 drafts [y / edit / skip]
  chief digest [--clear]                  Show Tier 3 queued digest messages
  chief test "<contact>" "<msg>" [--dry-run] [--live] [--tier auto|approve|digest]
`);
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;
  if (!command || command === "-h" || command === "--help" || command === "help") {
    printHelp();
    return;
  }

  switch (command) {
    case "init":
      await runInitWizard();
      break;
    case "contacts":
      await handleContactsCommand(rest);
      break;
    case "on":
    case "off":
    case "status":
    case "state":
      handleStatusCommands(command, rest);
      break;
    case "approve":
      await handleApproveCommand();
      break;
    case "digest":
      await handleDigestCommand(rest);
      break;
    case "test":
      await handleTestCommand(rest);
      break;
    default:
      console.error(`Unknown command '${command}'.\n`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Error:", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
