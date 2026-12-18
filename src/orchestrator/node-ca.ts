/**
 * Project CA for pairing-authorized, short-lived node certificates.
 * Node private keys stay on the node; the coordinator signs their pinned public keys.
 * Expiry and explicit revocation gate authentication. CA loss requires full re-pairing.
 */

import { createHash, createPrivateKey, generateKeyPairSync, sign, verify, createPublicKey } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import {
  checkPrivateDirectory,
  createPrivateFile,
  documentRevision,
  ensurePrivateDirectory,
  writePrivateFile,
} from "../core/atomic-file.js"
import { assertLease, withProjectLockSync } from "../core/project-lock.js"

export const NODE_CERT_VALIDITY_MS = 12 * 60 * 60_000
export const EPHEMERAL_NODE_CERT_VALIDITY_MS = 60 * 60_000
/** Explicit revocation rejects certificates before expiry. */
export const REVOKED_CERTS_FILE = "revoked.json"

export interface NodeCertificate {
  node_id: string
  node_name: string
  /** SPKI hash of the node's public key — the identity anchor (design §9c-1). */
  fingerprint: string
  issued_at: number
  expires_at: number
  trust_tier: "persistent" | "ephemeral"
  /** Detached signature over the TBS payload, by the owner CA. */
  ca_signature: string
}

interface CaKeypair {
  privateKeyPem: string
  publicKeyPem: string
}

/** Deterministic TBS (to-be-signed) encoding — JSON of the stable fields. */
function certTbs(input: {
  node_id: string
  fingerprint: string
  issued_at: number
  expires_at: number
  trust_tier: string
}): string {
  return JSON.stringify({
    v: 1,
    node_id: input.node_id,
    fingerprint: input.fingerprint,
    issued_at: input.issued_at,
    expires_at: input.expires_at,
    trust_tier: input.trust_tier,
  })
}

/** SHA-256 SPKI fingerprint of a public key (the pinned identity anchor). */
export function fingerprintForPublicKeyPem(publicKeyPem: string): string {
  return createHash("sha256")
    .update(createPublicKey(publicKeyPem).export({ type: "spki", format: "der" }))
    .digest("hex")
}

/** Reuse the project CA: a replacement invalidates every issued certificate. */
export class NodeCertificateAuthority {
  private caDir: string
  private caFile: string
  private revokedFile: string

  constructor(projectDir: string) {
    this.caDir = join(projectDir, ".opencomms", "ca")
    this.caFile = join(this.caDir, "ca-keypair.json")
    this.revokedFile = join(this.caDir, REVOKED_CERTS_FILE)
  }

  /** Load or create the internal CA keypair. */
  ensure(): CaKeypair {
    ensurePrivateDirectory(dirname(this.caDir))
    ensurePrivateDirectory(this.caDir)
    if (documentRevision(this.caFile, 16384) === null) {
      const { privateKey, publicKey } = generateKeyPairSync("ed25519")
      const keypair: CaKeypair = {
        privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
      }
      // Concurrent initialisers adopt the keypair that won publication.
      if (createPrivateFile(this.caFile, JSON.stringify(keypair, null, 2))) return keypair
    }
    try {
      const parsed = JSON.parse(readFileSync(this.caFile, "utf8")) as CaKeypair
      const signingKey = createPrivateKey(parsed.privateKeyPem)
      const publicKey = createPublicKey(parsed.publicKeyPem)
      if (
        !parsed.publicKeyPem.startsWith("-----BEGIN PUBLIC KEY-----") ||
        signingKey.asymmetricKeyType !== "ed25519" ||
        !createPublicKey(signingKey).equals(publicKey)
      )
        throw new Error()
      return parsed
    } catch {
      throw new Error(
        "The project CA keypair is invalid. Restore the original keypair or explicitly re-pair all nodes.",
      )
    }
  }

  /** CA public key fingerprint (what the node pins as its trust anchor). */
  caFingerprint(): string {
    return fingerprintForPublicKeyPem(this.ensure().publicKeyPem)
  }

  /** Issue a certificate for the public key pinned by an authorized pairing claim. */
  issue(input: {
    node_id: string
    node_name: string
    nodePublicKeyPem: string
    trust_tier: "persistent" | "ephemeral"
  }): NodeCertificate {
    if (this.isRevoked(input.node_id))
      throw new Error("Cannot issue a certificate. Check revocation state and re-pair this node.")
    const ca = this.ensure()
    const fingerprint = fingerprintForPublicKeyPem(input.nodePublicKeyPem)
    const issued_at = Date.now()

    const validity = input.trust_tier === "ephemeral" ? EPHEMERAL_NODE_CERT_VALIDITY_MS : NODE_CERT_VALIDITY_MS
    const expires_at = issued_at + validity
    const tbs = certTbs({ node_id: input.node_id, fingerprint, issued_at, expires_at, trust_tier: input.trust_tier })
    const ca_signature = sign(null, Buffer.from(tbs, "utf8"), createPrivateKey(ca.privateKeyPem)).toString("base64")
    return {
      node_id: input.node_id,
      node_name: input.node_name,
      fingerprint,
      issued_at,
      expires_at,
      trust_tier: input.trust_tier,
      ca_signature,
    }
  }

  /** Verify a node-presented certificate against THIS ca (no revocation check). */
  verify(cert: NodeCertificate): { ok: true } | { ok: false; reason: string } {
    if (
      !cert ||
      !Number.isSafeInteger(cert.issued_at) ||
      !Number.isSafeInteger(cert.expires_at) ||
      (cert.trust_tier !== "ephemeral" && cert.trust_tier !== "persistent") ||
      typeof cert.ca_signature !== "string" ||
      cert.ca_signature.length > 256
    )
      return { ok: false, reason: "certificate has invalid fields" }
    if (cert.expires_at <= Date.now()) return { ok: false, reason: "certificate expired" }
    const tbs = certTbs({
      node_id: cert.node_id,
      fingerprint: cert.fingerprint,
      issued_at: cert.issued_at,
      expires_at: cert.expires_at,
      trust_tier: cert.trust_tier,
    })
    let ok: boolean
    try {
      ok = verify(
        null,
        Buffer.from(tbs, "utf8"),
        this.publicKey(this.ensure()),
        Buffer.from(cert.ca_signature, "base64"),
      )
    } catch {
      return { ok: false, reason: "certificate signature invalid" }
    }
    if (!ok) return { ok: false, reason: "certificate signature invalid" }
    return { ok: true }
  }

  private revocations(): Array<{ node_id: string; revoked_at: number }> {
    checkPrivateDirectory(dirname(this.caDir))
    checkPrivateDirectory(this.caDir)
    if (documentRevision(this.revokedFile, 4 * 1024 * 1024) === null) return []
    try {
      const list: unknown = JSON.parse(readFileSync(this.revokedFile, "utf8"))
      if (
        Array.isArray(list) &&
        list.every(
          (r) =>
            r &&
            typeof r.node_id === "string" &&
            r.node_id.length &&
            Number.isSafeInteger(r.revoked_at) &&
            r.revoked_at > 0,
        )
      )
        return list
    } catch {
      // Never overwrite a malformed ledger or expose raw JSON in an error.
    }
    throw new Error("Invalid revocation ledger. Remote authentication disabled until the original ledger is restored.")
  }

  /** Serialize standalone and owner-API revocations under the same project lease. */
  revoke(nodeId: string): void {
    if (!nodeId.trim()) throw new Error("A node ID is required for revocation.")
    const dir = dirname(this.caDir)
    withProjectLockSync(dir, () => {
      ensurePrivateDirectory(this.caDir)
      const list = this.revocations()
      if (list.some((r) => r.node_id === nodeId)) return
      list.push({ node_id: nodeId, revoked_at: Date.now() })
      assertLease(dir)
      writePrivateFile(this.revokedFile, JSON.stringify(list, null, 2))
    })
  }

  /** Check explicit revocation on every transport authentication. */
  isRevoked(nodeId: string): boolean {
    try {
      return this.revocations().some((r) => r.node_id === nodeId)
    } catch {
      return true
    }
  }

  private publicKey(ca: CaKeypair) {
    return createPublicKey(ca.publicKeyPem)
  }
}
