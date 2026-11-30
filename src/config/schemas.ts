import { Ajv, type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";
import { z } from "zod";

export const ContactTierSchema = z.enum(["auto", "approve", "digest"]);
export type ContactTier = z.infer<typeof ContactTierSchema>;

export const StatusSchema = z.object({
  enabled: z.boolean(),
  text: z.string().max(280),
  expires_at: z.string().datetime({ offset: true }),
});
export type StatusConfig = z.infer<typeof StatusSchema>;

export const ContactEntrySchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  name: z.string().min(1).max(80),
  handle: z.string().min(3).max(120),
  tier: ContactTierSchema,
  notes: z.string().max(240).optional(),
});
export type ContactEntry = z.infer<typeof ContactEntrySchema>;

export const ContactsFileSchema = z.object({
  contacts: z.array(ContactEntrySchema),
});
export type ContactsFile = z.infer<typeof ContactsFileSchema>;

export const OutboundIntentSchema = z.object({
  contact_slug: z.string().min(1),
  handle: z.string().min(1),
  incoming_text: z.string().min(1).max(4000),
  is_group: z.boolean().default(false),
  timestamp: z.string().datetime({ offset: true }),
  recent_user_reply_at: z.string().datetime({ offset: true }).nullable().optional(),
  recent_proxy_reply_at: z.string().datetime({ offset: true }).nullable().optional(),
  consecutive_inbound_timestamps: z.array(z.string().datetime({ offset: true })).optional(),
});
export type OutboundIntent = z.infer<typeof OutboundIntentSchema>;

export const ApprovalStatusSchema = z.enum(["pending", "approved", "edited", "skipped"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalItemSchema = z.object({
  id: z.string().min(1),
  contact_slug: z.string().min(1),
  contact_name: z.string().min(1),
  handle: z.string().min(1),
  incoming_text: z.string(),
  draft: z.string(),
  status: ApprovalStatusSchema,
  created_at: z.string().datetime({ offset: true }),
  resolved_at: z.string().datetime({ offset: true }).optional(),
  final_text: z.string().optional(),
});
export type ApprovalItem = z.infer<typeof ApprovalItemSchema>;

export const ApprovalsFileSchema = z.object({
  items: z.array(ApprovalItemSchema),
});
export type ApprovalsFile = z.infer<typeof ApprovalsFileSchema>;

export const AuditActionSchema = z.enum([
  "AUTO_SEND",
  "QUEUE_APPROVAL",
  "QUEUE_DIGEST",
  "SILENCE",
  "APPROVAL_RESOLVED",
]);
export type AuditAction = z.infer<typeof AuditActionSchema>;

export const AuditEventSchema = z.object({
  timestamp: z.string().datetime({ offset: true }),
  contact_slug: z.string().min(1),
  tier: z.union([ContactTierSchema, z.literal("unlisted")]),
  decision: z.string().min(1),
  reason: z.string().min(1),
  incoming_preview: z.string().max(160),
  draft_preview: z.string().max(160).optional(),
  action: AuditActionSchema,
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const DigestEntrySchema = z.object({
  timestamp: z.string().datetime({ offset: true }),
  contact_slug: z.string().min(1),
  contact_name: z.string().min(1),
  handle: z.string().min(1),
  is_group: z.boolean(),
  incoming_text: z.string(),
  reason: z.string().min(1),
});
export type DigestEntry = z.infer<typeof DigestEntrySchema>;

// Ajv JSON Schemas for deterministic cross-tool validation (MCP / OpenClaw bridge)
export const StatusJsonSchema = {
  type: "object",
  properties: {
    enabled: { type: "boolean" },
    text: { type: "string", maxLength: 280 },
    expires_at: { type: "string", format: "date-time" },
  },
  required: ["enabled", "text", "expires_at"],
  additionalProperties: false,
} as const;

export const ContactsJsonSchema = {
  type: "object",
  properties: {
    contacts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          slug: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,63}$" },
          name: { type: "string", minLength: 1, maxLength: 80 },
          handle: { type: "string", minLength: 3, maxLength: 120 },
          tier: { type: "string", enum: ["auto", "approve", "digest"] },
          notes: { type: "string", maxLength: 240 },
        },
        required: ["slug", "name", "handle", "tier"],
        additionalProperties: false,
      },
    },
  },
  required: ["contacts"],
  additionalProperties: false,
} as const;

export const AuditEventJsonSchema = {
  type: "object",
  properties: {
    timestamp: { type: "string", format: "date-time" },
    contact_slug: { type: "string", minLength: 1 },
    tier: { type: "string", enum: ["auto", "approve", "digest", "unlisted"] },
    decision: { type: "string", minLength: 1 },
    reason: { type: "string", minLength: 1 },
    incoming_preview: { type: "string", maxLength: 160 },
    draft_preview: { type: "string", maxLength: 160 },
    action: {
      type: "string",
      enum: ["AUTO_SEND", "QUEUE_APPROVAL", "QUEUE_DIGEST", "SILENCE", "APPROVAL_RESOLVED"],
    },
  },
  required: ["timestamp", "contact_slug", "tier", "decision", "reason", "incoming_preview", "action"],
  additionalProperties: false,
} as const;

export function createAjv(): Ajv {
  const ajv = new Ajv({ allErrors: true, strict: false });
  const registerFormats = addFormats as unknown as (instance: Ajv) => void;
  registerFormats(ajv);
  return ajv;
}

const ajvInstance = createAjv();
export const validateStatusAjv: ValidateFunction = ajvInstance.compile(StatusJsonSchema);
export const validateContactsAjv: ValidateFunction = ajvInstance.compile(ContactsJsonSchema);
export const validateAuditEventAjv: ValidateFunction = ajvInstance.compile(AuditEventJsonSchema);
