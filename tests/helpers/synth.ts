// Synthetic secrets, assembled at run time so that no secret-shaped literal is ever
// committed (the gate's `secrets` step scans the repository and its history).
import { createHash } from "node:crypto";

function filler(seed: string, n: number, alphabet: string): string {
  let out = "";
  let block = createHash("sha256").update(seed).digest();
  while (out.length < n) {
    for (const byte of block) {
      if (out.length >= n) break;
      out += alphabet[byte % alphabet.length];
    }
    block = createHash("sha256").update(block).digest();
  }
  return out;
}

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const UPPER_NUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const LOWER_NUM = "abcdefghijklmnopqrstuvwxyz0123456789";

export const synth = {
  anthropicKey: (seed = "a", n = 40) => ["sk", "ant", ""].join("-") + filler(`ant${seed}`, n, ALNUM),
  openaiKey: (seed = "o", n = 40) => ["sk", "proj", ""].join("-") + filler(`oai${seed}`, n, ALNUM),
  githubToken: (seed = "g") => ["gh", "p_"].join("") + filler(`gh${seed}`, 36, ALNUM),
  awsKey: (seed = "w") => ["AK", "IA"].join("") + filler(`aws${seed}`, 16, UPPER_NUM),
  bearer: (seed = "b") => ["Bear", "er "].join("") + filler(`bearer${seed}`, 32, ALNUM),
  urlWithPassword: (seed = "u") => `https://user:${filler(`pw${seed}`, 12, ALNUM)}@db.example.invalid/x`,
  urlPassword: (seed = "u") => filler(`pw${seed}`, 12, ALNUM),
  /** A known secret value of `n` bytes that matches no pattern row. */
  known: (seed = "k", n = 24) => filler(`known${seed}`, n, ALNUM),
  /** A known secret that also matches the log-key regex `^[a-z][a-z0-9_]{0,40}$`. */
  knownKeyShaped: (seed = "kk", n = 24) => `k${filler(`keyshaped${seed}`, n - 1, LOWER_NUM)}`,
  /** A known secret whose shape is a legal ScopeGlob (`^[A-Za-z0-9._/*?-]{1,200}$`). */
  knownGlobShaped: (seed = "kg") => `${filler(`glob${seed}`, 20, ALNUM)}/**`,
  token: (seed = "t", n = 40) => filler(`token${seed}`, n, ALNUM),
  privateKeyBegin: () => ["-----BEGIN", "RSA PRIVATE", "KEY-----"].join(" "),
  privateKeyEnd: () => ["-----END", "RSA PRIVATE", "KEY-----"].join(" "),
  /** Private-key body made only of `q` and newlines, so leaked body bytes are detectable. */
  privateKeyBody: (bytes: number) => {
    let out = "";
    while (out.length < bytes) out += out.length % 65 === 64 ? "\n" : "q";
    return out.slice(0, bytes);
  },
  filler,
};

/** All substrings of `secret` with length `len` (default 8), for leak checks. */
export function fragments(secret: string, len = 8): string[] {
  const out: string[] = [];
  for (let i = 0; i + len <= secret.length; i++) out.push(secret.slice(i, i + len));
  return out;
}

export function containsFragment(text: string, secret: string, len = 8): boolean {
  if (secret.length < len) return text.includes(secret);
  return fragments(secret, len).some((f) => text.includes(f));
}
