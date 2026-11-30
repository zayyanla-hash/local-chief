import type { OverlayPaths } from "../config/paths.js";
import {
  AuditActionSchema,
  type AuditAction,
  type ContactEntry,
  type ContactTier,
  type ContactsFile,
  type OutboundIntent,
  type StatusConfig,
} from "../config/schemas.js";
import { appendAuditLog, findContact } from "../config/store.js";
import { checkActiveHumanLock, checkBurstPause, checkTier1Cooldown } from "./burst.js";
import { detectEmergency, sendMacNotification, type NotificationResult } from "./emergency.js";
import { validatePostLlm, type PostValidationResult } from "./postValidator.js";

export interface PreLlmDecision {
  allowLlm: boolean;
  tier: ContactTier | "unlisted";
  contact?: ContactEntry;
  action: AuditAction;
  reason: string;
  notification?: NotificationResult;
}

export interface PostLlmDecision {
  action: AuditAction;
  tier: ContactTier | "unlisted";
  contactSlug: string;
  contactName: string;
  handle: string;
  finalReply: string | null;
  approvalCard: string | null;
  reason: string;
  validation?: PostValidationResult;
  notification?: NotificationResult;
}

export function isStatusActive(status: StatusConfig, nowMs: number): boolean {
  if (!status.enabled) return false;
  const expiresMs = Date.parse(status.expires_at);
  if (!Number.isFinite(expiresMs)) return false;
  return nowMs < expiresMs;
}

export function formatApprovalCard(
  contactName: string,
  incomingText: string,
  draft: string,
): string {
  const cleanIncoming = incomingText.replace(/\s+/g, " ").trim().slice(0, 80);
  return `${contactName}: '${cleanIncoming}' -> Draft: '${draft}' [y / edit / skip]`;
}

export function evaluatePreLlm(
  intent: OutboundIntent,
  status: StatusConfig,
  contacts: ContactsFile,
  options: { nowMs?: number; dryRun?: boolean } = {},
): PreLlmDecision {
  const nowMs = options.nowMs ?? (Date.parse(intent.timestamp) || Date.now());
  const dryRun = options.dryRun ?? false;

  // 1. Kill Switch & Stale-Status TTL
  if (!status.enabled) {
    return {
      allowLlm: false,
      tier: "unlisted",
      action: "SILENCE",
      reason: "Away status kill switch is disabled",
    };
  }
  const expiresMs = Date.parse(status.expires_at);
  if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
    return {
      allowLlm: false,
      tier: "unlisted",
      action: "SILENCE",
      reason: "Away status TTL has expired",
    };
  }

  // 2. Contact lookup (must be allowlisted)
  const contact = findContact(contacts, intent.contact_slug) ?? findContact(contacts, intent.handle);
  if (!contact) {
    return {
      allowLlm: false,
      tier: "unlisted",
      action: "SILENCE",
      reason: "Sender is not in allowlisted contacts.yaml",
    };
  }

  // 3. Group chats are always forced to Tier 3 Digest Only
  if (intent.is_group) {
    return {
      allowLlm: false,
      tier: "digest",
      contact,
      action: "QUEUE_DIGEST",
      reason: "Group chat routed to Tier 3 digest queue",
    };
  }

  // 4. Tier 3 Digest Only short-circuits before LLM
  if (contact.tier === "digest") {
    return {
      allowLlm: false,
      tier: "digest",
      contact,
      action: "QUEUE_DIGEST",
      reason: "Contact is configured as Tier 3 (digest only)",
    };
  }

  // 5. Emergency Bypass (Pre-LLM)
  const emergency = detectEmergency(intent.incoming_text);
  if (emergency.triggered) {
    const notification = sendMacNotification(
      `local-chief Urgent: ${contact.name}`,
      `Emergency keyword (${emergency.matchedKeywords.join(", ")}) from ${contact.name}`,
      dryRun,
    );
    return {
      allowLlm: false,
      tier: contact.tier,
      contact,
      action: "SILENCE",
      reason: `Emergency bypass triggered (${emergency.matchedKeywords.join(", ")})`,
      notification,
    };
  }

  // 6. Active-Human Lock (10m)
  const humanLock = checkActiveHumanLock(intent.recent_user_reply_at, nowMs);
  if (humanLock.blocked) {
    return {
      allowLlm: false,
      tier: contact.tier,
      contact,
      action: "SILENCE",
      reason: humanLock.reason ?? "Active-human lock engaged",
    };
  }

  // 7. Tier 1-specific guards: Cooldown (3h) and Burst Pause (>=2 msgs within 5m)
  if (contact.tier === "auto") {
    const cooldown = checkTier1Cooldown(intent.recent_proxy_reply_at, nowMs);
    if (cooldown.blocked) {
      return {
        allowLlm: false,
        tier: "auto",
        contact,
        action: "SILENCE",
        reason: cooldown.reason ?? "Tier 1 cooldown active",
      };
    }

    const burst = checkBurstPause(
      intent.consecutive_inbound_timestamps,
      intent.recent_user_reply_at,
      nowMs,
    );
    if (burst.blocked) {
      const notification = sendMacNotification(
        `local-chief Burst Pause: ${contact.name}`,
        `Multiple consecutive messages from ${contact.name}; auto-reply paused.`,
        dryRun,
      );
      return {
        allowLlm: false,
        tier: "auto",
        contact,
        action: "SILENCE",
        reason: burst.reason ?? "Burst pause engaged",
        notification,
      };
    }
  }

  return {
    allowLlm: true,
    tier: contact.tier,
    contact,
    action: contact.tier === "auto" ? "AUTO_SEND" : "QUEUE_APPROVAL",
    reason: `Pre-LLM checks passed for Tier ${contact.tier === "auto" ? "1 (auto)" : "2 (approve)"}`,
  };
}

export function evaluatePostLlmAndRoute(
  intent: OutboundIntent,
  preResult: PreLlmDecision,
  rawLlmOutput: string | null,
  options: { paths?: OverlayPaths; writeAudit?: boolean } = {},
): PostLlmDecision {
  const contactSlug = preResult.contact?.slug ?? intent.contact_slug;
  const contactName = preResult.contact?.name ?? intent.contact_slug;
  const handle = preResult.contact?.handle ?? intent.handle;

  let decision: PostLlmDecision;

  if (!preResult.allowLlm) {
    decision = {
      action: preResult.action,
      tier: preResult.tier,
      contactSlug,
      contactName,
      handle,
      finalReply: null,
      approvalCard: null,
      reason: preResult.reason,
      notification: preResult.notification,
    };
  } else {
    const validation = validatePostLlm(rawLlmOutput ?? "");
    if (!validation.ok) {
      decision = {
        action: "SILENCE",
        tier: preResult.tier,
        contactSlug,
        contactName,
        handle,
        finalReply: null,
        approvalCard: null,
        reason: validation.reason,
        validation,
      };
    } else if (preResult.tier === "auto") {
      decision = {
        action: "AUTO_SEND",
        tier: "auto",
        contactSlug,
        contactName,
        handle,
        finalReply: validation.sanitized,
        approvalCard: null,
        reason: "Tier 1 auto-send approved by MCP Guard",
        validation,
      };
    } else {
      decision = {
        action: "QUEUE_APPROVAL",
        tier: "approve",
        contactSlug,
        contactName,
        handle,
        finalReply: validation.sanitized,
        approvalCard: formatApprovalCard(contactName, intent.incoming_text, validation.sanitized),
        reason: "Tier 2 draft queued for Chief approval [y / edit / skip]",
        validation,
      };
    }
  }

  if (options.writeAudit) {
    appendAuditLog(
      {
        timestamp: new Date().toISOString(),
        contact_slug: contactSlug,
        tier: decision.tier,
        decision: decision.validation?.verdict ?? decision.action,
        reason: decision.reason,
        incoming_preview: intent.incoming_text.replace(/\s+/g, " ").trim().slice(0, 155),
        draft_preview: decision.finalReply ? decision.finalReply.slice(0, 155) : undefined,
        action: AuditActionSchema.parse(decision.action),
      },
      options.paths,
    );
  }

  return decision;
}
