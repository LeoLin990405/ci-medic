// File-backed PromptStore loading versioned prompt resources (D9, C5-CTX-02, D-7).

import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PromptResource, PromptStore } from "../../ports/ports.js";

const PROMPT_VERSION_RE = /^p[0-9]{1,4}$/;
const HEADER_VERSION_RE = /^prompt_version:\s*(\S+)\s*$/;
const TOOL_DESC_SECTION = "\n## Tool Descriptions\n";
const ALLOWED_TOOLS_PLACEHOLDER = "{{allowed_tools}}";
const MAX_PROMPT_FILE_BYTES = 256 * 1024;
const READ_CHUNK_BYTES = 8192;

export const DEFAULT_PROMPTS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../prompts",
);

export class PromptStartupError extends Error {
  readonly exitCode = 78;
  constructor(message: string) {
    super(message);
    this.name = "PromptStartupError";
  }
}

export interface FilePromptStoreOptions {
  prompts_dir?: string;
  prompt_file?: string;
}

function parseMarkdownPrompt(raw: string): PromptResource {
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const firstLine = lines[0]?.trim() ?? "";
  const match = HEADER_VERSION_RE.exec(firstLine);
  if (!match) {
    throw new PromptStartupError("prompt version invalid");
  }
  const version = match[1]!;
  if (!PROMPT_VERSION_RE.test(version)) {
    throw new PromptStartupError("prompt version invalid");
  }

  const sectionIdx = normalized.indexOf(TOOL_DESC_SECTION);
  const templatePart =
    sectionIdx >= 0 ? normalized.slice(0, sectionIdx).trimEnd() : normalized.trimEnd();
  if (templatePart.trim().length === 0) {
    throw new PromptStartupError("prompt resource missing");
  }
  // R18-04 (Auditor 2 #2 / C5-CTX-02): Require explicit {{allowed_tools}} placeholder in the
  // system template body (before ## Tool Descriptions) so startup rejects incomplete prompt files.
  if (!templatePart.includes(ALLOWED_TOOLS_PLACEHOLDER)) {
    throw new PromptStartupError("prompt missing allowed_tools placeholder");
  }

  const toolDescriptions: Record<string, string> = {};
  if (sectionIdx >= 0) {
    const descLines = normalized.slice(sectionIdx + TOOL_DESC_SECTION.length).split("\n");
    for (const line of descLines) {
      const m = /^-\s*([a-z_]+):\s*(.+)$/.exec(line.trim());
      if (m) {
        toolDescriptions[m[1]!] = m[2]!.trim();
      }
    }
  }

  return {
    prompt_version: version,
    system_template: templatePart,
    tool_descriptions: toolDescriptions,
  };
}

function parseJsonPrompt(raw: string): PromptResource {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new PromptStartupError("prompt resource missing");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PromptStartupError("prompt resource missing");
  }
  const obj = parsed as Record<string, unknown>;
  const version = obj["prompt_version"];
  if (typeof version !== "string" || !PROMPT_VERSION_RE.test(version)) {
    throw new PromptStartupError("prompt version invalid");
  }

  const systemTemplate = obj["system_template"];
  if (typeof systemTemplate !== "string" || systemTemplate.trim().length === 0) {
    throw new PromptStartupError("prompt resource missing");
  }
  // R18-04 (Auditor 2 #2 / C5-CTX-02): Require explicit {{allowed_tools}} placeholder in JSON prompts too.
  if (!systemTemplate.includes(ALLOWED_TOOLS_PLACEHOLDER)) {
    throw new PromptStartupError("prompt missing allowed_tools placeholder");
  }

  const rawDescs = obj["tool_descriptions"];
  const toolDescriptions: Record<string, string> = {};
  if (rawDescs && typeof rawDescs === "object" && !Array.isArray(rawDescs)) {
    for (const [k, v] of Object.entries(rawDescs as Record<string, unknown>)) {
      if (typeof v === "string") {
        toolDescriptions[k] = v;
      }
    }
  }

  return {
    prompt_version: version,
    system_template: systemTemplate,
    tool_descriptions: toolDescriptions,
  };
}

type BoundedReadResult =
  | { status: "ok"; raw: string }
  | { status: "missing" }
  | { status: "invalid" };

// R17-04 (Auditor 2 #3): Single-FD non-blocking bounded reader. Rejects FIFOs, devices,
// directories, symlinks (O_NOFOLLOW), and oversize files (> 256 KiB) without blocking the host.
function readRegularPromptFileBounded(targetPath: string): BoundedReadResult {
  const openFlags =
    fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(targetPath, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "invalid" };
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_PROMPT_FILE_BYTES) {
      return { status: "invalid" };
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    for (;;) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > MAX_PROMPT_FILE_BYTES) {
        return { status: "invalid" };
      }
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }
    return {
      status: "ok",
      raw: Buffer.concat(chunks, totalBytes).toString("utf8"),
    };
  } catch {
    return { status: "invalid" };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Best-effort close on already-failed descriptor.
    }
  }
}

export class FilePromptStore implements PromptStore {
  private readonly promptsDir: string;
  private readonly promptFile: string | undefined;
  private cached: PromptResource | null = null;

  constructor(opts: FilePromptStoreOptions = {}) {
    this.promptsDir = opts.prompts_dir ?? DEFAULT_PROMPTS_DIR;
    this.promptFile = opts.prompt_file;
  }

  async load(): Promise<PromptResource> {
    if (this.cached !== null) {
      return structuredClone(this.cached);
    }

    let targetPath: string;
    let raw: string;
    if (this.promptFile !== undefined) {
      targetPath = join(this.promptsDir, this.promptFile);
      const readRes = readRegularPromptFileBounded(targetPath);
      if (readRes.status !== "ok") {
        throw new PromptStartupError("prompt resource missing");
      }
      raw = readRes.raw;
    } else {
      const mdPath = join(this.promptsDir, "p1.md");
      const mdRes = readRegularPromptFileBounded(mdPath);
      if (mdRes.status === "ok") {
        targetPath = mdPath;
        raw = mdRes.raw;
      } else if (mdRes.status === "invalid") {
        // Never silently fall back from a poisoned p1.md (FIFO/symlink/oversize) to p1.json.
        throw new PromptStartupError("prompt resource missing");
      } else {
        const jsonPath = join(this.promptsDir, "p1.json");
        const jsonRes = readRegularPromptFileBounded(jsonPath);
        if (jsonRes.status !== "ok") {
          throw new PromptStartupError("prompt resource missing");
        }
        targetPath = jsonPath;
        raw = jsonRes.raw;
      }
    }

    const parsed = targetPath.endsWith(".json")
      ? parseJsonPrompt(raw)
      : parseMarkdownPrompt(raw);
    this.cached = structuredClone(parsed);
    return structuredClone(parsed);
  }
}

export function createPromptStore(opts: FilePromptStoreOptions = {}): PromptStore {
  return new FilePromptStore(opts);
}
