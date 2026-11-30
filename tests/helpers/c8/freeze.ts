import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { repoPath } from "../repo.js";

export const C8_FROZEN_HASH = "48168d15e7fb7e501563aa7f3fc6d71d0c195b3dfae42aaa0862539f931debce";

export function aggregateC8SpecHash(): string {
  const root = repoPath("docs/changes/c8-ship");
  const files: string[] = [];
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = relative(root, path);
      if (rel === "reports" || rel.startsWith("reports/")) continue;
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name.endsWith(".md")) files.push(path);
    }
  };
  visit(root);
  files.sort((a, b) => Buffer.from(relative(root, a)).compare(Buffer.from(relative(root, b))));
  const hash = createHash("sha256");
  for (const file of files) hash.update(readFileSync(file));
  return hash.digest("hex");
}
