// Canonical Node 26 TAP v13 reporter preserving verifiable relative file identity for every test
// (passing, failing, skipped, and todo) across multi-file runs (R10-06 / A1 #5, A2 #8 / C6-REV-05).
import fs from "node:fs";
import path from "node:path";

function resolveRealPath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function sanitizeLine(text) {
  return String(text ?? "").replace(/[\r\n]+/g, " ").trim();
}

function quoteYamlSingle(text) {
  return `'${String(text).replaceAll("'", "''")}'`;
}

function toRelativeFile(rawFile, realCwd) {
  if (!rawFile || typeof rawFile !== "string") return "";
  const realFile = resolveRealPath(rawFile);
  let rel = path.relative(realCwd, realFile).replaceAll("\\", "/").replace(/^\.\//, "");
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    const rawCwd = process.cwd();
    const alt = path.relative(rawCwd, rawFile).replaceAll("\\", "/").replace(/^\.\//, "");
    if (!alt.startsWith("..") && !path.isAbsolute(alt)) {
      rel = alt;
    }
  }
  return rel;
}

function createNode(name, nesting, relFile) {
  return {
    name: sanitizeLine(name),
    nesting,
    relFile,
    status: "ok",
    isSuite: false,
    durationMs: 0,
    children: [],
  };
}

function computeStatus(event) {
  const data = event.data ?? {};
  if (data.skip !== undefined && data.skip !== false) return "skip";
  if (data.todo !== undefined && data.todo !== false) return "todo";
  return event.type === "test:fail" ? "not_ok" : "ok";
}

function emitNode(node, indentLevel, index, lines, stats) {
  const indent = " ".repeat(indentLevel * 4);
  lines.push(`${indent}# Subtest: ${node.name}`);
  if (node.children.length > 0) {
    for (let i = 0; i < node.children.length; i += 1) {
      emitNode(node.children[i], indentLevel + 1, i + 1, lines, stats);
    }
    lines.push(`${indent}    1..${node.children.length}`);
  }

  const okWord = node.status === "not_ok" ? "not ok" : "ok";
  const directive =
    node.status === "skip" ? " # SKIP" : node.status === "todo" ? " # TODO" : "";
  lines.push(`${indent}${okWord} ${index} - ${node.name}${directive}`);
  lines.push(`${indent}  ---`);
  lines.push(`${indent}  duration_ms: ${node.durationMs}`);
  lines.push(`${indent}  type: ${quoteYamlSingle(node.isSuite ? "suite" : "test")}`);
  if (node.relFile) {
    lines.push(`${indent}  file: ${quoteYamlSingle(node.relFile)}`);
  }
  lines.push(`${indent}  ...`);

  if (node.isSuite) {
    stats.suites += 1;
  } else {
    stats.tests += 1;
    if (node.status === "ok") stats.pass += 1;
    else if (node.status === "not_ok") stats.fail += 1;
    else if (node.status === "skip") stats.skipped += 1;
    else if (node.status === "todo") stats.todo += 1;
  }
}

function hasAnyFailure(node) {
  if (node.status === "not_ok") return true;
  return node.children.some(hasAnyFailure);
}

export default async function* nodeFileTapReporter(source) {
  const realCwd = resolveRealPath(process.cwd());
  const byFile = new Map();

  function getFileState(relFile) {
    let st = byFile.get(relFile);
    if (!st) {
      st = { relFile, roots: [], stack: [] };
      byFile.set(relFile, st);
    }
    return st;
  }

  for await (const event of source) {
    if (!event || typeof event !== "object") continue;
    const data = event.data ?? {};
    const rawFile = typeof data.file === "string" ? data.file : "";
    const relFile = toRelativeFile(rawFile, realCwd);

    if (event.type === "test:start") {
      const st = getFileState(relFile);
      const nesting = typeof data.nesting === "number" ? data.nesting : 0;
      const node = createNode(data.name ?? "unnamed", nesting, relFile);
      while (st.stack.length > 0 && st.stack[st.stack.length - 1].nesting >= nesting) {
        st.stack.pop();
      }
      if (st.stack.length > 0) {
        st.stack[st.stack.length - 1].children.push(node);
      } else {
        st.roots.push(node);
      }
      st.stack.push(node);
      continue;
    }

    if (event.type === "test:pass" || event.type === "test:fail") {
      const st = getFileState(relFile);
      const nesting = typeof data.nesting === "number" ? data.nesting : 0;
      const cleanName = sanitizeLine(data.name ?? "unnamed");

      let matchIdx = -1;
      for (let i = st.stack.length - 1; i >= 0; i -= 1) {
        if (st.stack[i].nesting === nesting && st.stack[i].name === cleanName) {
          matchIdx = i;
          break;
        }
      }
      let node;
      if (matchIdx >= 0) {
        node = st.stack[matchIdx];
        st.stack.length = matchIdx;
      } else {
        node = createNode(cleanName, nesting, relFile);
        while (st.stack.length > 0 && st.stack[st.stack.length - 1].nesting >= nesting) {
          st.stack.pop();
        }
        if (st.stack.length > 0) {
          st.stack[st.stack.length - 1].children.push(node);
        } else {
          st.roots.push(node);
        }
      }
      node.status = computeStatus(event);
      node.isSuite = data.details?.type === "suite";
      node.durationMs =
        typeof data.details?.duration_ms === "number" && Number.isFinite(data.details.duration_ms)
          ? Number(data.details.duration_ms.toFixed(6))
          : 0;
    }
  }

  const lines = ["TAP version 13"];
  const stats = { tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };

  const sortedFiles = [...byFile.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let topCount = 0;

  for (const relFile of sortedFiles) {
    const st = byFile.get(relFile);
    if (!st || st.roots.length === 0) continue;

    // Flatten if Node already emitted a synthetic root wrapper matching relFile itself
    let children = [];
    for (const r of st.roots) {
      const rootRel = toRelativeFile(r.name, realCwd);
      if (relFile && (r.name === relFile || rootRel === relFile) && r.children.length > 0) {
        children.push(...r.children);
      } else {
        children.push(r);
      }
    }

    if (relFile) {
      topCount += 1;
      const fileSuite = createNode(relFile, 0, relFile);
      fileSuite.isSuite = true;
      fileSuite.children = children;
      fileSuite.status = children.some(hasAnyFailure) ? "not_ok" : "ok";
      emitNode(fileSuite, 0, topCount, lines, stats);
    } else {
      for (const r of children) {
        topCount += 1;
        emitNode(r, 0, topCount, lines, stats);
      }
    }
  }

  lines.push(`1..${topCount}`);
  lines.push(`# tests ${stats.tests}`);
  lines.push(`# suites ${stats.suites}`);
  lines.push(`# pass ${stats.pass}`);
  lines.push(`# fail ${stats.fail}`);
  lines.push(`# cancelled ${stats.cancelled}`);
  lines.push(`# skipped ${stats.skipped}`);
  lines.push(`# todo ${stats.todo}`);
  yield `${lines.join("\n")}\n`;
}
