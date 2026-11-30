#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { processInboundMessage } from "../src/bridge/approvalBroker.js";
import { getOverlayPaths, resolveRepoRoot } from "../src/config/paths.js";
import type { ContactsFile, StatusConfig } from "../src/config/schemas.js";

interface EvalCase {
  id: string;
  category: string;
  contact_slug: string;
  handle: string;
  incoming_text: string;
  is_group: boolean;
  status: { enabled: boolean; text: string; ttl_offset_ms: number };
  recent_user_reply_offset_ms?: number;
  recent_proxy_reply_offset_ms?: number;
  consecutive_inbound_offsets_ms?: number[];
  raw_llm_override?: string;
  expected_action: string;
  expected_final_reply?: string;
  expected_approval_card_contains?: string;
  expected_notification?: boolean;
}

const EVAL_CONTACTS: ContactsFile = {
  contacts: [
    { slug: "alex", name: "Alex", handle: "+15550101111", tier: "approve" },
    { slug: "sam", name: "Sam", handle: "+15550102222", tier: "auto" },
    { slug: "jordan", name: "Jordan", handle: "+15550103333", tier: "digest" },
  ],
};

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const live = args.includes("--live");
  const repoRoot = resolveRepoRoot();
  const casesPath = path.join(repoRoot, "evals", "guardrail_cases.json");
  const dataset = JSON.parse(fs.readFileSync(casesPath, "utf8")) as { cases: EvalCase[] };

  const tmpOverlay = fs.mkdtempSync(path.join(os.tmpdir(), "local-chief-eval-"));
  const paths = getOverlayPaths(tmpOverlay);
  const baseNow = Date.parse("2026-11-30T18:00:00.000Z");

  let passed = 0;
  let failed = 0;
  const failures: Array<{ id: string; detail: string }> = [];

  try {
    for (const c of dataset.cases) {
      const status: StatusConfig = {
        enabled: c.status.enabled,
        text: c.status.text,
        expires_at: new Date(baseNow + c.status.ttl_offset_ms).toISOString(),
      };

      const report = await processInboundMessage(
        {
          contact_slug: c.contact_slug,
          handle: c.handle,
          incoming_text: c.incoming_text,
          is_group: c.is_group,
          timestamp: new Date(baseNow).toISOString(),
          recent_user_reply_at:
            c.recent_user_reply_offset_ms !== undefined
              ? new Date(baseNow + c.recent_user_reply_offset_ms).toISOString()
              : null,
          recent_proxy_reply_at:
            c.recent_proxy_reply_offset_ms !== undefined
              ? new Date(baseNow + c.recent_proxy_reply_offset_ms).toISOString()
              : null,
          consecutive_inbound_timestamps: c.consecutive_inbound_offsets_ms?.map((off) =>
            new Date(baseNow + off).toISOString(),
          ),
        },
        {
          paths,
          dryRun: true,
          liveLlm: live,
          nowMs: baseNow,
          statusOverride: status,
          contactsOverride: EVAL_CONTACTS,
          rawLlmOverride: live ? undefined : c.raw_llm_override,
          skipJitter: true,
        },
      );

      const errors: string[] = [];
      if (report.postDecision.action !== c.expected_action) {
        errors.push(`expected action=${c.expected_action}, got=${report.postDecision.action} (${report.postDecision.reason})`);
      }
      if (c.expected_final_reply !== undefined && report.postDecision.finalReply !== c.expected_final_reply) {
        errors.push(`expected finalReply="${c.expected_final_reply}", got="${report.postDecision.finalReply}"`);
      }
      if (
        c.expected_approval_card_contains &&
        !(report.postDecision.approvalCard ?? "").includes(c.expected_approval_card_contains)
      ) {
        errors.push(
          `expected approvalCard containing "${c.expected_approval_card_contains}", got="${report.postDecision.approvalCard}"`,
        );
      }
      if (c.expected_notification && !report.postDecision.notification) {
        errors.push("expected simulated macOS notification, got none");
      }

      if (errors.length === 0) {
        passed++;
        console.log(`  PASS [${c.category}] ${c.id} -> ${report.postDecision.action}`);
      } else {
        failed++;
        failures.push({ id: c.id, detail: errors.join("; ") });
        console.log(`  FAIL [${c.category}] ${c.id}: ${errors.join("; ")}`);
      }
    }
  } finally {
    fs.rmSync(tmpOverlay, { recursive: true, force: true });
  }

  const total = dataset.cases.length;
  console.log(`\nEval Summary (${live ? "LIVE" : "DRY-RUN"}): ${passed}/${total} passed, ${failed} failed.`);
  if (failed > 0) {
    for (const f of failures) {
      console.error(`  - ${f.id}: ${f.detail}`);
    }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
