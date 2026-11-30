import crypto from "node:crypto";
import { getOverlayPaths, type OverlayPaths } from "../config/paths.js";
import type { ApprovalItem, ContactsFile, OutboundIntent, StatusConfig } from "../config/schemas.js";
import {
  appendAuditLog,
  appendDigestEntry,
  enqueueApproval,
  readApprovals,
  readBurstState,
  readContacts,
  readStatus,
  writeApprovals,
  writeBurstState,
} from "../config/store.js";
import { checkActiveHumanLock } from "../guard/burst.js";
import { evaluatePostLlmAndRoute, evaluatePreLlm, type PostLlmDecision, type PreLlmDecision } from "../guard/policyEngine.js";
import { validatePostLlm } from "../guard/postValidator.js";
import { getLatestManualReplyIso, sendImsgReply, type SendMessageResult } from "./imsgAdapter.js";
import { generateProxyReply, type LlmGenerationResult } from "./llmClient.js";
import { retrieveStyleExamples, type StylePair } from "./styleBridge.js";

export interface ProcessInboundOptions {
  paths?: OverlayPaths;
  dryRun?: boolean;
  liveLlm?: boolean;
  statusOverride?: StatusConfig;
  contactsOverride?: ContactsFile;
  rawLlmOverride?: string;
  nowMs?: number;
  skipJitter?: boolean;
}

export interface ProcessInboundReport {
  intent: OutboundIntent;
  stylePairs: StylePair[];
  preDecision: PreLlmDecision;
  llmResult?: LlmGenerationResult;
  postDecision: PostLlmDecision;
  sendResult?: SendMessageResult;
  approvalItem?: ApprovalItem;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function processInboundMessage(
  intent: OutboundIntent,
  options: ProcessInboundOptions = {},
): Promise<ProcessInboundReport> {
  const paths = options.paths ?? getOverlayPaths();
  const dryRun = options.dryRun ?? true;
  const liveLlm = options.liveLlm ?? false;
  const nowMs = options.nowMs ?? (Date.parse(intent.timestamp) || Date.now());

  const status = options.statusOverride ?? readStatus(paths);
  const contacts = options.contactsOverride ?? readContacts(paths);

  // Merge burst state unless caller already passed explicit timestamps (e.g. evals/tests)
  const burstState = readBurstState(paths);
  const threadKey = intent.contact_slug;
  const thread = burstState.threads[threadKey] ?? { inbound_timestamps: [] };
  const mergedIntent: OutboundIntent = {
    ...intent,
    recent_proxy_reply_at: intent.recent_proxy_reply_at ?? thread.last_proxy_reply_at ?? null,
    recent_user_reply_at: intent.recent_user_reply_at ?? thread.last_manual_reply_at ?? null,
    consecutive_inbound_timestamps:
      intent.consecutive_inbound_timestamps ?? [...thread.inbound_timestamps, intent.timestamp],
  };

  const preDecision = evaluatePreLlm(mergedIntent, status, contacts, { nowMs, dryRun });
  const stylePairs = preDecision.allowLlm
    ? retrieveStyleExamples(
        preDecision.contact?.slug ?? mergedIntent.contact_slug,
        mergedIntent.incoming_text,
        5,
        paths,
      )
    : [];

  let llmResult: LlmGenerationResult | undefined;
  let rawOutput: string | null = null;

  if (preDecision.allowLlm) {
    if (typeof options.rawLlmOverride === "string") {
      rawOutput = options.rawLlmOverride;
      llmResult = {
        rawOutput,
        model: "override",
        usedDryRunFallback: true,
      };
    } else {
      llmResult = await generateProxyReply(
        {
          contactName: preDecision.contact?.name ?? mergedIntent.contact_slug,
          statusText: status.text,
          incomingText: mergedIntent.incoming_text,
          stylePairs,
        },
        { live: liveLlm },
      );
      rawOutput = llmResult.rawOutput;
    }
  }

  const postDecision = evaluatePostLlmAndRoute(mergedIntent, preDecision, rawOutput, {
    paths,
    writeAudit: !dryRun,
  });

  let sendResult: SendMessageResult | undefined;
  let approvalItem: ApprovalItem | undefined;

  if (postDecision.action === "AUTO_SEND" && postDecision.finalReply) {
    if (!dryRun && !options.skipJitter) {
      const jitterMs = 1500 + Math.floor(Math.random() * 2500);
      await sleep(jitterMs);
      // Final manual-reply check right before dispatch to prevent race with user typing
      const latestManual = getLatestManualReplyIso(postDecision.handle);
      const finalLock = checkActiveHumanLock(latestManual, Date.now());
      if (finalLock.blocked) {
        postDecision.action = "SILENCE";
        postDecision.reason = `Aborted before send: ${finalLock.reason}`;
        postDecision.finalReply = null;
        return { intent: mergedIntent, stylePairs, preDecision, llmResult, postDecision };
      }
    }

    sendResult = sendImsgReply(postDecision.handle, postDecision.finalReply, { dryRun });

    if (!dryRun && sendResult.sent) {
      thread.last_proxy_reply_at = new Date(nowMs).toISOString();
      thread.inbound_timestamps = [];
      burstState.threads[threadKey] = thread;
      writeBurstState(burstState, paths);
    }
  } else if (postDecision.action === "QUEUE_APPROVAL" && postDecision.finalReply) {
    approvalItem = {
      id: crypto.randomUUID().slice(0, 8),
      contact_slug: postDecision.contactSlug,
      contact_name: postDecision.contactName,
      handle: postDecision.handle,
      incoming_text: mergedIntent.incoming_text,
      draft: postDecision.finalReply,
      status: "pending",
      created_at: new Date(nowMs).toISOString(),
    };
    if (!dryRun) {
      enqueueApproval(approvalItem, paths);
    }
  } else if (postDecision.action === "QUEUE_DIGEST") {
    if (!dryRun) {
      appendDigestEntry(
        {
          timestamp: new Date(nowMs).toISOString(),
          contact_slug: postDecision.contactSlug,
          contact_name: postDecision.contactName,
          handle: postDecision.handle,
          is_group: mergedIntent.is_group,
          incoming_text: mergedIntent.incoming_text,
          reason: postDecision.reason,
        },
        paths,
      );
    }
  }

  // Persist inbound timestamp for live burst tracking
  if (!dryRun && preDecision.contact && postDecision.action !== "AUTO_SEND") {
    const recent = [...thread.inbound_timestamps, mergedIntent.timestamp].slice(-10);
    thread.inbound_timestamps = recent;
    burstState.threads[threadKey] = thread;
    writeBurstState(burstState, paths);
  }

  return {
    intent: mergedIntent,
    stylePairs,
    preDecision,
    llmResult,
    postDecision,
    sendResult,
    approvalItem,
  };
}

export function resolveApproval(
  approvalId: string,
  choice: "y" | "edit" | "skip",
  options: { editedText?: string; dryRun?: boolean; paths?: OverlayPaths } = {},
): { item: ApprovalItem; sendResult?: SendMessageResult } {
  const paths = options.paths ?? getOverlayPaths();
  const dryRun = options.dryRun ?? false;
  const file = readApprovals(paths);
  const item = file.items.find((i) => i.id === approvalId);
  if (!item) {
    throw new Error(`Approval item '${approvalId}' not found`);
  }
  if (item.status !== "pending") {
    throw new Error(`Approval item '${approvalId}' is already '${item.status}'`);
  }

  const nowIso = new Date().toISOString();
  if (choice === "skip") {
    item.status = "skipped";
    item.resolved_at = nowIso;
    writeApprovals(file, paths);
    appendAuditLog(
      {
        timestamp: nowIso,
        contact_slug: item.contact_slug,
        tier: "approve",
        decision: "SKIPPED",
        reason: "User skipped Tier 2 draft",
        incoming_preview: item.incoming_text.slice(0, 155),
        draft_preview: item.draft.slice(0, 155),
        action: "APPROVAL_RESOLVED",
      },
      paths,
    );
    return { item };
  }

  const textToSend = choice === "edit" ? (options.editedText ?? "").trim() : item.draft;
  const check = validatePostLlm(textToSend);
  if (!check.ok) {
    throw new Error(`Edited/approved draft failed MCP Guard validation: ${check.reason}`);
  }

  const sendResult = sendImsgReply(item.handle, check.sanitized, { dryRun });
  item.status = choice === "edit" ? "edited" : "approved";
  item.resolved_at = nowIso;
  item.final_text = check.sanitized;
  writeApprovals(file, paths);

  appendAuditLog(
    {
      timestamp: nowIso,
      contact_slug: item.contact_slug,
      tier: "approve",
      decision: choice === "edit" ? "EDITED_AND_SENT" : "APPROVED_AND_SENT",
      reason: dryRun ? "Resolved in dry-run mode" : "Dispatched via imsg after user approval",
      incoming_preview: item.incoming_text.slice(0, 155),
      draft_preview: check.sanitized.slice(0, 155),
      action: "APPROVAL_RESOLVED",
    },
    paths,
  );

  return { item, sendResult };
}
