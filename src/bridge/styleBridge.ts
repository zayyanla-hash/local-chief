import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getOverlayPaths, resolveRepoRoot, type OverlayPaths } from "../config/paths.js";

export interface StylePair {
  them: string;
  me: string;
  timestamp?: string;
  score?: number;
}

export function retrieveStyleExamples(
  contactSlug: string,
  incomingMessage: string,
  topK = 5,
  paths: OverlayPaths = getOverlayPaths(),
): StylePair[] {
  const examplesFile = path.join(paths.styleExamplesDir, `${contactSlug}.json`);
  if (!fs.existsSync(examplesFile)) {
    return [];
  }
  const scriptPath = path.join(resolveRepoRoot(), "python", "style_retriever.py");
  if (!fs.existsSync(scriptPath)) {
    return [];
  }

  try {
    const out = execFileSync(
      "python3",
      [scriptPath, "--file", examplesFile, "--query", incomingMessage, "--top-k", String(topK)],
      { encoding: "utf8", timeout: 5000 },
    );
    const parsed = JSON.parse(out) as StylePair[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
