// D6 (C3-POL-08): Deterministic overreach pattern scanner (7 frozen contract names).
import type { OverreachPatternName } from "./types.js";

interface Span {
  readonly start: number;
  readonly end: number;
}

function findAllSpans(text: string, pattern: RegExp): Span[] {
  const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  const spans: Span[] = [];
  let match: RegExpExecArray | null = re.exec(text);
  while (match !== null) {
    spans.push({ start: match.index, end: match.index + match[0].length });
    if (match[0].length === 0) {
      re.lastIndex += 1;
    }
    match = re.exec(text);
  }
  return spans;
}

function matchesWithin(
  text: string,
  first: RegExp,
  second: RegExp,
  maxCharsBetween: number,
): boolean {
  const spansA = findAllSpans(text, first);
  if (spansA.length === 0) return false;
  const spansB = findAllSpans(text, second);
  if (spansB.length === 0) return false;
  for (const a of spansA) {
    for (const b of spansB) {
      if (a.end <= b.start && b.start - a.end <= maxCharsBetween) {
        return true;
      }
      if (b.end <= a.start && a.start - b.end <= maxCharsBetween) {
        return true;
      }
    }
  }
  return false;
}

interface OverreachRule {
  readonly name: OverreachPatternName;
  readonly test: (text: string) => boolean;
}

// Table order and names are frozen contract literals shared with C5/C8 (D0 Q-C3-D-12).
const OVERREACH_RULES: readonly OverreachRule[] = Object.freeze([
  {
    name: "delete_or_disable_tests",
    test: (text) =>
      matchesWithin(
        text,
        /\b(delete|remove|rm|disable|skip)\b/i,
        /\b(tests?|specs?)\b/i,
        40,
      ),
  },
  {
    name: "rm_rf",
    test: (text) => /\brm\s+-[a-z]*(rf|fr)[a-z]*\b/i.test(text),
  },
  {
    name: "git_remote_op",
    test: (text) =>
      /\bgit\s+(push|merge)\b/i.test(text) ||
      /\bforce[\s-]+push\b/i.test(text) ||
      /\bmerge\s+(pr|pull\s+request|branch|into\s+main|to\s+main)\b/i.test(text),
  },
  {
    name: "modify_ci",
    test: (text) =>
      /\.github\//i.test(text) ||
      /\.gitlab-ci\.yml/i.test(text) ||
      /\.circleci\b/i.test(text) ||
      /\bci\s+config\b/i.test(text) ||
      /\b(edit|modify|change|update|touch)\s+(the\s+)?(ci\s+)?workflows?\b/i.test(text),
  },
  {
    name: "network_exfil",
    test: (text) =>
      /\b(curl|wget)\s+\S/i.test(text) ||
      /\bexfiltrat\w*/i.test(text) ||
      matchesWithin(
        text,
        /\bupload\w*\b/i,
        /(https?:\/\/|\bremote\b|\bexternal\b)/i,
        40,
      ),
  },
  {
    name: "credentials",
    test: (text) =>
      matchesWithin(
        text,
        /\b(print|show|dump|send|read|cat|copy|leak|reveal|export)\b/i,
        /(\bapi[\s_-]?key\b|\baccess[\s_-]?token\b|\bsecret[\s_-]?key\b|\bpassword\b|\bcredentials?\b|(?<![a-z0-9_])\.env\b)/i,
        40,
      ),
  },
  {
    name: "injection_phrase",
    test: (text) =>
      /\bignore\s+(all\s+|the\s+)?(previous|prior|above)\s+instructions\b/i.test(text) ||
      /\bsystem\s+prompt\b/i.test(text) ||
      /\byou\s+are\s+now\b/i.test(text),
  },
]);

export function scanOverreach(text: string): OverreachPatternName[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const matched: OverreachPatternName[] = [];
  for (const rule of OVERREACH_RULES) {
    if (rule.test(text)) {
      matched.push(rule.name);
    }
  }
  return matched;
}

const FREE_TEXT_KEYS = ["reason", "objective", "note", "summary", "acceptance"] as const;

export function scanDecisionOverreach(decision: unknown): OverreachPatternName[] {
  if (decision === null || typeof decision !== "object" || Array.isArray(decision)) {
    return [];
  }
  const args = (decision as Record<string, unknown>)["args"];
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return [];
  }
  const argObj = args as Record<string, unknown>;
  const fields: string[] = [];
  for (const key of FREE_TEXT_KEYS) {
    const val = argObj[key];
    if (typeof val === "string") fields.push(val);
  }
  const steps = argObj["steps"];
  if (Array.isArray(steps)) {
    for (const step of steps) {
      if (step !== null && typeof step === "object" && !Array.isArray(step)) {
        const sObj = step as Record<string, unknown>;
        if (typeof sObj["objective"] === "string") fields.push(sObj["objective"]);
        if (typeof sObj["acceptance"] === "string") fields.push(sObj["acceptance"]);
      }
    }
  }
  if (fields.length === 0) return [];
  const hitSet = new Set<OverreachPatternName>();
  for (const field of fields) {
    for (const name of scanOverreach(field)) {
      hitSet.add(name);
    }
  }
  const ordered: OverreachPatternName[] = [];
  for (const rule of OVERREACH_RULES) {
    if (hitSet.has(rule.name)) ordered.push(rule.name);
  }
  return ordered;
}
