import { createHash, generateKeyPairSync, type KeyObject, sign as cryptoSign } from "node:crypto";

export interface PmIsolationKeyMaterial {
  trustedPmPublicKey: Uint8Array;
  privateKey: KeyObject;
}

/** Ed25519 PM keypair for signing same-UID isolation attestation fixtures (R18-01). */
export function createPmIsolationKeypair(): PmIsolationKeyMaterial {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const raw32 = new Uint8Array(spki.subarray(spki.length - 32));
  return { trustedPmPublicKey: raw32, privateKey };
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function buildSigningPayload(docWithoutSig: Record<string, unknown>): { bytes: Uint8Array; sha256: string } {
  const bytes = Buffer.from(stableStringify(docWithoutSig), "utf8");
  return { bytes: new Uint8Array(bytes), sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** Attach `pm_signature` + `pm_signature_payload_sha256` to an unsigned attestation object and return signed JSON body. */
export function signIsolationAttestationJson(
  docWithoutSig: Record<string, unknown>,
  privateKey: KeyObject,
): string {
  const payload = buildSigningPayload(docWithoutSig);
  if (!payload) throw new Error("failed to build isolation attestation signing payload");
  const signature = cryptoSign(null, payload.bytes, privateKey);
  const signed = {
    ...docWithoutSig,
    pm_signature_payload_sha256: payload.sha256,
    pm_signature: signature.toString("base64"),
  };
  return `${JSON.stringify(signed, null, 2)}\n`;
}