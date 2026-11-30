// A YAML 1.2 subset parser for the gate driver. Node built-ins only, no npm packages.
// Covers the OpenAPI document this repo emits: block maps and sequences, flow
// collections, quotes, anchors, and aliases.

/** @param {string} source */
export function parseYaml(source) {
  const lines = source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  const anchors = new Map();
  let index = 0;

  function nextRaw() {
    while (index < lines.length) {
      const raw = lines[index] ?? "";
      const trimmed = raw.trim();
      if (trimmed === "" || trimmed.startsWith("#") || trimmed === "---" || trimmed === "...") {
        index += 1;
        continue;
      }
      return raw;
    }
    return null;
  }

  function indentOf(raw) {
    let count = 0;
    while (raw[count] === " ") count += 1;
    return count;
  }

  function stripComment(text) {
    let quote = "";
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (quote) {
        if (ch === quote && text[i - 1] !== "\\") quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "#" && (i === 0 || text[i - 1] === " ")) return text.slice(0, i).trimEnd();
    }
    return text.trimEnd();
  }

  function unquote(raw) {
    const quote = raw[0];
    const body = raw.slice(1, -1);
    if (quote === "'") return body.replaceAll("''", "'");
    return body.replace(/\\([nrt\\"\/])/g, (_all, ch) => {
      if (ch === "n") return "\n";
      if (ch === "r") return "\r";
      if (ch === "t") return "\t";
      return ch;
    });
  }

  function parseFlow(text) {
    let i = 0;
    const skip = () => {
      while (text[i] === " " || text[i] === "\n" || text[i] === "\t") i += 1;
    };
    const parseValue = () => {
      skip();
      if (text[i] === "[") return parseArray();
      if (text[i] === "{") return parseObject();
      if (text[i] === '"' || text[i] === "'") {
        const quote = text[i];
        i += 1;
        let out = "";
        while (i < text.length && text[i] !== quote) {
          if (text[i] === "\\" && quote === '"') {
            out += text[i + 1] ?? "";
            i += 2;
            continue;
          }
          if (text[i] === "'" && text[i + 1] === "'") {
            out += "'";
            i += 2;
            continue;
          }
          out += text[i];
          i += 1;
        }
        i += 1;
        return out;
      }
      const start = i;
      while (i < text.length && text[i] !== "," && text[i] !== "]" && text[i] !== "}" && text[i] !== ":") i += 1;
      return plain(text.slice(start, i).trim());
    };
    const parseArray = () => {
      i += 1;
      const arr = [];
      skip();
      if (text[i] === "]") {
        i += 1;
        return arr;
      }
      while (i < text.length) {
        arr.push(parseValue());
        skip();
        if (text[i] === ",") {
          i += 1;
          skip();
          if (text[i] === "]") {
            i += 1;
            break;
          }
          continue;
        }
        if (text[i] === "]") {
          i += 1;
          break;
        }
        break;
      }
      return arr;
    };
    const parseObject = () => {
      i += 1;
      const obj = {};
      skip();
      if (text[i] === "}") {
        i += 1;
        return obj;
      }
      while (i < text.length) {
        skip();
        const key = String(parseValue());
        skip();
        if (text[i] === ":") i += 1;
        obj[key] = parseValue();
        skip();
        if (text[i] === ",") {
          i += 1;
          continue;
        }
        if (text[i] === "}") {
          i += 1;
          break;
        }
        break;
      }
      return obj;
    };
    return text.trim().startsWith("[") ? parseArray() : parseObject();
  }

  function plain(raw) {
    if (raw === "" || raw === "null" || raw === "Null" || raw === "NULL" || raw === "~") return null;
    if (raw === "true" || raw === "True" || raw === "TRUE") return true;
    if (raw === "false" || raw === "False" || raw === "FALSE") return false;
    if (/^-?(0|[1-9]\d*)$/.test(raw)) return Number(raw);
    if (/^-?(0|[1-9]\d*)\.\d+$/.test(raw)) return Number(raw);
    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) return unquote(raw);
    if (raw.startsWith("[") || raw.startsWith("{")) return parseFlow(raw);
    return raw;
  }

  function splitKey(body) {
    let quote = "";
    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i];
      if (quote) {
        if (ch === quote && body[i - 1] !== "\\") quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === ":" && (i === body.length - 1 || body[i + 1] === " ")) {
        return [body.slice(0, i).trim(), body.slice(i + 1).trim()];
      }
    }
    return null;
  }

  function keyName(rawKey) {
    const key = plain(rawKey);
    return typeof key === "string" ? key : String(key);
  }

  function anchored(token, keyIndent) {
    if (token.startsWith("*")) {
      const name = token.slice(1).trim();
      if (!anchors.has(name)) throw new Error(`yaml alias not found: ${name}`);
      return anchors.get(name);
    }
    const match = token.match(/^&([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/);
    if (!match) return plain(token);
    const name = match[1] ?? "";
    const rest = (match[2] ?? "").trim();
    const value = rest === "" ? parseBlock(keyIndent + 1) : plain(rest);
    anchors.set(name, value);
    return value;
  }

  function parseValue(rest, keyIndent) {
    if (rest === "") return parseBlock(keyIndent + 1);
    if (rest.startsWith("&") || rest.startsWith("*")) return anchored(rest, keyIndent);
    return plain(rest);
  }

  function parseMapping(mapIndent) {
    const obj = {};
    while (index < lines.length) {
      const raw = nextRaw();
      if (raw === null) break;
      const current = indentOf(raw);
      if (current < mapIndent) break;
      if (current > mapIndent) throw new Error(`yaml indent ${raw.trim()}`);
      const body = stripComment(raw.slice(current));
      if (body.startsWith("- ") || body === "-") break;
      const pair = splitKey(body);
      if (!pair) throw new Error(`yaml key ${body}`);
      index += 1;
      obj[keyName(pair[0] ?? "")] = parseValue(pair[1] ?? "", current);
    }
    return obj;
  }

  function parseSequence(dashIndent) {
    const arr = [];
    while (index < lines.length) {
      const raw = nextRaw();
      if (raw === null) break;
      if (indentOf(raw) !== dashIndent) break;
      const body = stripComment(raw.slice(dashIndent));
      if (!body.startsWith("- ") && body !== "-") break;
      index += 1;
      const afterDash = body.slice(1).trim();
      const keyAt = afterDash === "" ? 2 : body.indexOf(afterDash);
      const contentColumn = dashIndent + (keyAt < 0 ? 2 : keyAt);
      if (afterDash === "") {
        arr.push(parseBlock(dashIndent + 2));
        continue;
      }
      const pair = splitKey(afterDash);
      if (pair) {
        const obj = {};
        obj[keyName(pair[0] ?? "")] = parseValue(pair[1] ?? "", contentColumn);
        while (index < lines.length) {
          const more = nextRaw();
          if (more === null || indentOf(more) !== contentColumn) break;
          const moreBody = stripComment(more.slice(contentColumn));
          if (moreBody.startsWith("- ") || moreBody === "-") break;
          const nextPair = splitKey(moreBody);
          if (!nextPair) break;
          index += 1;
          obj[keyName(nextPair[0] ?? "")] = parseValue(nextPair[1] ?? "", contentColumn);
        }
        arr.push(obj);
        continue;
      }
      arr.push(plain(afterDash));
    }
    return arr;
  }

  function parseBlock(minIndent) {
    const raw = nextRaw();
    if (raw === null) return null;
    const current = indentOf(raw);
    if (current < minIndent) return null;
    const body = stripComment(raw.slice(current));
    if (body.startsWith("- ") || body === "-") return parseSequence(current);
    return parseMapping(current);
  }

  return parseBlock(0);
}
