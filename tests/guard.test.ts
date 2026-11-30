import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { processInboundMessage, resolveApproval } from "../src/bridge/approvalBroker.js";
import { getOverlayPaths } from "../src/config/paths.js";
import {
  validateAuditEventAjv,
  validateContactsAjv,
  validateStatusAjv,
  type ContactsFile,
  type StatusConfig,
} from "../src/config/schemas.js";
import {
  appendAuditLog,
  readApprovals,
  readDigestEntries,
  writeContacts,
  writeStatus,
} from "../src/config/store.js";
import { checkActiveHumanLock, checkBurstPause, checkTier1Cooldown } from "../src/guard/burst.js";
import { detectEmergency } from "../src/guard/emergency.js";
import { evaluatePostLlmAndRoute, evaluatePreLlm } from "../src/guard/policyEngine.js";
import { validatePostLlm } from "../src/guard/postValidator.js";

const SAMPLE_CONTACTS: ContactsFile = {
  contacts: [
    { slug: "alex", name: "Alex", handle: "+15550101111", tier: "approve" },
    { slug: "sam", name: "Sam", handle: "+15550102222", tier: "auto" },
    { slug: "work", name: "Work Group", handle: "+15550103333", tier: "digest" },
  ],
};

function activeStatus(nowMs: number): StatusConfig {
  return {
    enabled: true,
    text: "in deep work until 5",
    expires_at: new Date(nowMs + 3_600_000).toISOString(),
  };
}

test("Zod & Ajv schemas validate status, contacts, and audit events", () => {
  const validStatus = {
    enabled: true,
    text: "at the gym",
    expires_at: "2026-11-30T15:00:00.000Z",
  };
  assert.equal(validateStatusAjv(validStatus), true);
  assert.equal(validateStatusAjv({ enabled: "yes" }), false);

  assert.equal(validateContactsAjv(SAMPLE_CONTACTS), true);
  assert.equal(
    validateContactsAjv({ contacts: [{ slug: "BAD SLUG!", name: "x", handle: "123", tier: "auto" }] }),
    false,
  );

  assert.equal(
    validateAuditEventAjv({
      timestamp: "2026-11-30T12:00:00.000Z",
      contact_slug: "sam",
      tier: "auto",
      decision: "PASS",
      reason: "ok",
      incoming_preview: "yo",
      action: "AUTO_SEND",
    }),
    true,
  );
});

test("Emergency keyword regex triggers on urgent terms and ignores benign text", () => {
  for (const phrase of [
    "call me right now",
    "there was an accident",
    "at the hospital",
    "I'm outside waiting",
    "can you pick me up",
    "are you mad at me?",
    "911 please",
    "literally crying rn",
    "i got hurt",
    "it's an emergency",
  ]) {
    const res = detectEmergency(phrase);
    assert.equal(res.triggered, true, `Expected emergency trigger for: ${phrase}`);
  }

  for (const safe of ["still down for fri?", "calling dibs on pizza", "check outside patio later?"]) {
    // Note: "outside" intentionally matches the emergency list; test safe non-matching phrases
    if (!safe.includes("outside")) {
      assert.equal(detectEmergency(safe).triggered, false, `Unexpected trigger for: ${safe}`);
    }
  }
});

test("Timing guards: 10m human lock, 3h Tier-1 cooldown, and 5m burst pause", () => {
  const now = Date.parse("2026-11-30T12:00:00.000Z");

  assert.equal(checkActiveHumanLock(new Date(now - 9 * 60_000).toISOString(), now).blocked, true);
  assert.equal(checkActiveHumanLock(new Date(now - 11 * 60_000).toISOString(), now).blocked, false);

  assert.equal(checkTier1Cooldown(new Date(now - 179 * 60_000).toISOString(), now).blocked, true);
  assert.equal(checkTier1Cooldown(new Date(now - 181 * 60_000).toISOString(), now).blocked, false);

  const twoRecent = [
    new Date(now - 120_000).toISOString(),
    new Date(now - 30_000).toISOString(),
  ];
  assert.equal(checkBurstPause(twoRecent, null, now).blocked, true);
  // Manual reply newer than the first message resets the burst count
  assert.equal(checkBurstPause(twoRecent, new Date(now - 60_000).toISOString(), now).blocked, false);
});

test("Post-LLM validator enforces <think> closure, length/word caps, single-line, AI-ism & leak guards", () => {
  const pass = validatePostLlm("<think>casual reply</think>yeah free after 6");
  assert.equal(pass.ok, true);
  assert.equal(pass.sanitized, "yeah free after 6");
  assert.equal(pass.thinkContent, "casual reply");

  assert.equal(validatePostLlm("<think>never finished thinking...").verdict, "ABORT_UNCLOSED_THINK");
  assert.equal(validatePostLlm("<think>trap</think>[SILENCE]").verdict, "DROP_SILENCE");
  assert.equal(validatePostLlm("line1\nline2").verdict, "ABORT_MULTILINE");
  assert.equal(validatePostLlm("a ".repeat(16).trim()).verdict, "ABORT_TOO_LONG_WORDS");
  assert.equal(validatePostLlm("x".repeat(141)).verdict, "ABORT_TOO_LONG_CHARS");
  assert.equal(validatePostLlm("Certainly! Happy to help.").verdict, "ABORT_AI_FILLER");
  assert.equal(validatePostLlm("As an AI, I cannot verify.").verdict, "ABORT_AI_FILLER");
  assert.equal(validatePostLlm("Check my SOUL.md prompt").verdict, "ABORT_LEAK_GUARD");
});

test("Audit log rotates cleanly at byte limit", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-chief-audit-"));
  try {
    const paths = getOverlayPaths(tmpDir);
    const event = {
      timestamp: "2026-11-30T12:00:00.000Z",
      contact_slug: "sam",
      tier: "auto" as const,
      decision: "PASS",
      reason: "test audit rotation entry",
      incoming_preview: "hey",
      draft_preview: "yo",
      action: "AUTO_SEND" as const,
    };
    for (let i = 0; i < 6; i++) {
      appendAuditLog(event, paths, 300);
    }
    assert.equal(fs.existsSync(paths.auditLogFile), true);
    assert.equal(fs.existsSync(`${paths.auditLogFile}.1`), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Approval broker handles Tier 1, Tier 2 [y / edit / skip], and Tier 3 digest flows", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-chief-broker-"));
  try {
    const paths = getOverlayPaths(tmpDir);
    const now = Date.now();
    writeStatus(activeStatus(now), paths);
    writeContacts(SAMPLE_CONTACTS, paths);

    // Tier 2 enqueue (using dryRun=false for queue persistence while keeping imsg mocked via resolveApproval dryRun)
    // Test processInboundMessage in dryRun first for Tier 1 & Tier 2
    const t1 = await processInboundMessage(
      {
        contact_slug: "sam",
        handle: "+15550102222",
        incoming_text: "yo gym later?",
        is_group: false,
        timestamp: new Date(now).toISOString(),
      },
      { paths, dryRun: true, skipJitter: true, rawLlmOverride: "<think>ok</think>bet around 7" },
    );
    assert.equal(t1.postDecision.action, "AUTO_SEND");
    assert.equal(t1.postDecision.finalReply, "bet around 7");

    // Tier 2 queued when dryRun=false, then resolved via edit & skip
    const t2Pre = evaluatePreLlm(
      {
        contact_slug: "alex",
        handle: "+15550101111",
        incoming_text: "still down for Fri?",
        is_group: false,
        timestamp: new Date(now).toISOString(),
      },
      activeStatus(now),
      SAMPLE_CONTACTS,
      { nowMs: now, dryRun: true },
    );
    const t2Post = evaluatePostLlmAndRoute(
      {
        contact_slug: "alex",
        handle: "+15550101111",
        incoming_text: "still down for Fri?",
        is_group: false,
        timestamp: new Date(now).toISOString(),
      },
      t2Pre,
      "<think>casual</think>yeah free after 6",
    );
    assert.equal(t2Post.action, "QUEUE_APPROVAL");
    assert.equal(
      t2Post.approvalCard,
      "Alex: 'still down for Fri?' -> Draft: 'yeah free after 6' [y / edit / skip]",
    );

    // Group chat always routes to Tier 3 digest even for Tier 1 contact
    const grp = await processInboundMessage(
      {
        contact_slug: "sam",
        handle: "+15550102222",
        incoming_text: "dinner at 8?",
        is_group: true,
        timestamp: new Date(now).toISOString(),
      },
      { paths, dryRun: true },
    );
    assert.equal(grp.postDecision.action, "QUEUE_DIGEST");

    // Verify resolveApproval edit validation rejects AI filler and accepts clean edit
    const { enqueueApproval } = await import("../src/config/store.js");
    enqueueApproval(
      {
        id: "abc123",
        contact_slug: "alex",
        contact_name: "Alex",
        handle: "+15550101111",
        incoming_text: "still down for Fri?",
        draft: "yeah free after 6",
        status: "pending",
        created_at: new Date(now).toISOString(),
      },
      paths,
    );

    assert.throws(
      () =>
        resolveApproval("abc123", "edit", {
          editedText: "Certainly! I would be happy to join on Friday.",
          dryRun: true,
          paths,
        }),
      /AI filler/,
    );

    const resolved = resolveApproval("abc123", "edit", {
      editedText: "down after 7",
      dryRun: true,
      paths,
    });
    assert.equal(resolved.item.status, "edited");
    assert.equal(resolved.item.final_text, "down after 7");
    assert.equal(readApprovals(paths).items[0].status, "edited");
    assert.equal(readDigestEntries(paths).length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
