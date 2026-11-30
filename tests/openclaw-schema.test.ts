import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { renderOpenClawConfig } from "../src/cli/renderOpenClaw.js";
import { resolveOpenClawBin } from "../src/config/paths.js";
import { createAjv } from "../src/config/schemas.js";

test("Rendered openclaw.template.json validates cleanly against installed OpenClaw schema & isolation invariants", () => {
  const rendered = renderOpenClawConfig({
    telegramBotToken: "123456:TEST_TOKEN",
    telegramUserId: "999999999",
    allowFrom: ["+15550101111"],
  });

  // Structural Two-Brain Isolation Invariants
  const agents = rendered.agents as {
    ownership: string;
    entries: {
      chief: {
        agentDir: string;
        workspace: string;
        skills: string[];
      };
      proxy: {
        agentDir: string;
        workspace: string;
        skills: string[];
        model: { primary: string; fallbacks: string[] };
        tools: { profile: string; allow: string[]; deny: string[] };
        memory: { search: { enabled: boolean; rememberAcrossConversations: boolean } };
        newSessionPermissionMode: string;
        params: { maxTokens: number };
      };
    };
  };

  assert.equal(agents.ownership, "explicit");
  assert.notEqual(agents.entries.chief.agentDir, agents.entries.proxy.agentDir);
  assert.notEqual(agents.entries.chief.workspace, agents.entries.proxy.workspace);
  assert.deepEqual(agents.entries.proxy.skills, []);
  assert.deepEqual(agents.entries.proxy.model.fallbacks, []);
  assert.equal(agents.entries.proxy.model.primary, "local/ternary-bonsai-2.5-27b");
  assert.deepEqual(agents.entries.proxy.tools.allow, []);
  assert.equal(agents.entries.proxy.tools.deny.includes("*"), true);
  assert.equal(agents.entries.proxy.memory.search.enabled, false);
  assert.equal(agents.entries.proxy.newSessionPermissionMode, "read-only");
  assert.equal(agents.entries.proxy.params.maxTokens, 768);

  const channels = rendered.channels as {
    imessage: {
      dmPolicy: string;
      groupPolicy: string;
      sendTransport: string;
      configWrites: boolean;
      groups: Record<string, { requireMention: boolean }>;
    };
  };
  assert.equal(channels.imessage.dmPolicy, "allowlist");
  assert.equal(channels.imessage.groupPolicy, "allowlist");
  assert.equal(channels.imessage.sendTransport, "applescript");
  assert.equal(channels.imessage.configWrites, false);
  assert.equal(channels.imessage.groups["*"].requireMention, true);

  const openclawBin = resolveOpenClawBin();
  assert.ok(openclawBin, "OpenClaw CLI must be present to verify schema");

  // 1. Ajv section-by-section validation against live `openclaw config schema`
  const rawSchemaOut = execFileSync(openclawBin, ["config", "schema"], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const jsonStart = rawSchemaOut.indexOf("{");
  assert.notEqual(jsonStart, -1, "openclaw config schema must output JSON");
  const rootSchema = JSON.parse(rawSchemaOut.slice(jsonStart)) as {
    properties: Record<string, Record<string, unknown>>;
  };

  const ajv = createAjv();
  for (const [sectionKey, sectionValue] of Object.entries(rendered)) {
    const sectionSchema = rootSchema.properties[sectionKey];
    assert.ok(sectionSchema, `Top-level key '${sectionKey}' missing in OpenClaw schema`);
    const validate = ajv.compile(sectionSchema);
    const ok = validate(sectionValue);
    assert.equal(
      ok,
      true,
      `Section '${sectionKey}' failed Ajv schema validation: ${JSON.stringify(validate.errors, null, 2)}`,
    );
  }

  // 2. Native `openclaw config validate --json` check against a temp config file
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-chief-ocval-"));
  try {
    const cfgPath = path.join(tmpDir, "openclaw.json");
    fs.writeFileSync(cfgPath, JSON.stringify(rendered, null, 2), "utf8");
    const out = execFileSync(openclawBin, ["config", "validate", "--json"], {
      encoding: "utf8",
      env: { ...process.env, OPENCLAW_CONFIG_PATH: cfgPath },
    });
    const parsed = JSON.parse(out) as { valid: boolean; warnings: unknown[] };
    assert.equal(parsed.valid, true);
    assert.deepEqual(parsed.warnings, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
