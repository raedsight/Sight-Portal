/**
 * SightUpdater backend for Sight Portal (Owner-Only).
 *
 * Manages content-addressed 4 MiB chunks, versioned packages (base app, DLC, patches, AI models),
 * per-client channel catalogs (stable/beta), ECDSA P-256 (IEEE-P1363) manifest signing, and
 * direct-to-Cloudflare-R2 presigned uploads (with automatic local-disk fallback for dev/testing).
 */
import type { Express, Request, Response } from "express";
import express from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import type { PortalUser } from "./serverInsights";

export type UpdatePackageType = "base" | "dlc" | "patch" | "model";
export type PackagePolicy = "required" | "default_on" | "optional";
export type UpdateChannel = "stable" | "beta";

export interface ChunkEntry {
  sha256: string;
  size: number;
}

export interface FileEntry {
  path: string;
  size: number;
  sha256: string;
  chunks: ChunkEntry[];
}

export interface PackageManifest {
  schema: 1;
  id: string;
  type: UpdatePackageType;
  name: string;
  version: string;
  description: string;
  releaseNotes: string;
  createdAt: string;
  totalBytes: number;
  chunkSize: number;
  files: FileEntry[];
}

export interface PackageSummary {
  id: string;
  type: UpdatePackageType;
  name: string;
  version: string;
  description: string;
  releaseNotes: string;
  createdAt: string;
  totalBytes: number;
  fileCount: number;
  chunkCount: number;
  manifestKey: string;
  manifestSha256: string;
}

export interface ClientPackageAssignment {
  id: string;
  version: string;
  policy: PackagePolicy;
}

export interface ClientChannelAssignment {
  clientSlug: string;
  channel: UpdateChannel;
  baseVersion: string;
  mandatory: boolean;
  packages: ClientPackageAssignment[];
  publishedAt: string;
  publishedBy: string;
}

interface UpdateRegistry {
  packages: PackageSummary[];
  // key: `${clientSlug}:${channel}`
  assignments: Record<string, ClientChannelAssignment>;
}

export interface UpdateRoutesOptions {
  authorizeOwner: (req: Request, res: Response) => Promise<PortalUser | null>;
  notifyClientUpdate?: (clientSlug: string, payload: Record<string, any>) => number;
  portalBaseUrl?: (req: Request) => string;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const PKG_ID_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB

// ---------------------------------------------------------------------------------------------------------------------
// Minimal AWS Signature V4 client for Cloudflare R2 (zero external npm dependencies)

interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  publicUrl: string;
  endpointHost: string;
}

function loadR2Config(): R2Config | null {
  const accountId = (process.env.R2_ACCOUNT_ID || "").trim();
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || "").trim();
  const bucket = (process.env.R2_BUCKET || "").trim();
  const publicUrl = (process.env.R2_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket || !publicUrl) return null;
  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucket,
    publicUrl,
    endpointHost: `${accountId}.r2.cloudflarestorage.com`,
  };
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function encodeS3Path(bucket: string, key: string): string {
  const parts = [bucket, ...key.split("/").filter(Boolean)].map(encodeRfc3986);
  return "/" + parts.join("/");
}

function amzDateStrings(now = new Date()): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function signingKey(secret: string, dateStamp: string, region = "auto", service = "s3"): Buffer {
  const kDate = hmacSha256("AWS4" + secret, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

function createPresignedPutUrl(cfg: R2Config, key: string, expiresSeconds = 900): string {
  const { amzDate, dateStamp } = amzDateStrings();
  const region = "auto";
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const canonicalUri = encodeS3Path(cfg.bucket, key);
  const queryEntries: [string, string][] = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${cfg.accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresSeconds)],
    ["X-Amz-SignedHeaders", "host"],
  ];
  queryEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalQuery = queryEntries.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join("&");
  const canonicalHeaders = `host:${cfg.endpointHost}\n`;
  const canonicalRequest = [
    "PUT",
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");
  const sig = hmacSha256(signingKey(cfg.secretAccessKey, dateStamp, region, "s3"), stringToSign).toString("hex");
  return `https://${cfg.endpointHost}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${sig}`;
}

async function r2Request(
  cfg: R2Config,
  method: "HEAD" | "GET" | "PUT" | "DELETE",
  key: string,
  body?: Buffer,
  contentType?: string
): Promise<globalThis.Response> {
  const { amzDate, dateStamp } = amzDateStrings();
  const region = "auto";
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const canonicalUri = encodeS3Path(cfg.bucket, key);
  const payloadHash = body ? sha256Hex(body) : sha256Hex("");

  const headers: Record<string, string> = {
    host: cfg.endpointHost,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (contentType) headers["content-type"] = contentType;

  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join("");
  const signedHeaders = sortedKeys.join(";");

  const canonicalRequest = [
    method,
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const sig = hmacSha256(signingKey(cfg.secretAccessKey, dateStamp, region, "s3"), stringToSign).toString("hex");
  const authHeader = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${sig}`;

  const fetchHeaders: Record<string, string> = {
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    Authorization: authHeader,
  };
  if (contentType) fetchHeaders["content-type"] = contentType;

  return fetch(`https://${cfg.endpointHost}${canonicalUri}`, {
    method,
    headers: fetchHeaders,
    body: body ? new Uint8Array(body) : undefined,
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Storage abstraction (Cloudflare R2 or local disk fallback in storage/updates/)

interface UpdateStorage {
  mode: "r2" | "local";
  publicBaseUrl: (req?: Request) => string;
  exists: (key: string) => Promise<boolean>;
  getText: (key: string) => Promise<string | null>;
  putObject: (key: string, data: Buffer, contentType: string) => Promise<void>;
  deleteObject: (key: string) => Promise<void>;
  getChunkUploadUrl: (sha256: string, req: Request) => string;
}

function createStorage(
  localDir: string,
  portalBaseUrl?: (req: Request) => string
): UpdateStorage {
  const r2 = loadR2Config();
  if (r2) {
    console.log(`[SightUpdater] Using Cloudflare R2 bucket '${r2.bucket}' (public: ${r2.publicUrl})`);
    return {
      mode: "r2",
      publicBaseUrl: () => r2.publicUrl,
      exists: async (key) => {
        const resp = await r2Request(r2, "HEAD", key);
        return resp.ok;
      },
      getText: async (key) => {
        const resp = await r2Request(r2, "GET", key);
        if (!resp.ok) return null;
        return await resp.text();
      },
      putObject: async (key, data, contentType) => {
        const resp = await r2Request(r2, "PUT", key, data, contentType);
        if (!resp.ok) {
          const text = await resp.text().catch(() => "");
          throw new Error(`R2 PUT ${key} failed (${resp.status}): ${text.slice(0, 200)}`);
        }
      },
      deleteObject: async (key) => {
        await r2Request(r2, "DELETE", key);
      },
      getChunkUploadUrl: (sha256) => createPresignedPutUrl(r2, `chunks/${sha256.slice(0, 2)}/${sha256}`, 1800),
    };
  }

  fs.mkdirSync(localDir, { recursive: true });
  console.log(`[SightUpdater] R2 env vars not set — using local storage fallback at ${localDir}`);

  const resolveLocal = (key: string): string => {
    const clean = key.replace(/^\/+/, "").replace(/\\/g, "/");
    if (clean.includes("..")) throw new Error("Invalid storage key");
    return path.join(localDir, clean);
  };

  const baseFromReq = (req?: Request): string => {
    if (req && portalBaseUrl) return `${portalBaseUrl(req)}/updates-cdn`;
    if (req) return `${req.protocol}://${req.get("host")}/updates-cdn`;
    const envUrl = (process.env.APP_URL || "http://localhost:3000").replace(/\/+$/, "");
    return `${envUrl}/updates-cdn`;
  };

  return {
    mode: "local",
    publicBaseUrl: baseFromReq,
    exists: async (key) => fs.existsSync(resolveLocal(key)),
    getText: async (key) => {
      const full = resolveLocal(key);
      return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
    },
    putObject: async (key, data) => {
      const full = resolveLocal(key);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, data);
    },
    deleteObject: async (key) => {
      const full = resolveLocal(key);
      if (fs.existsSync(full)) fs.unlinkSync(full);
    },
    getChunkUploadUrl: (sha256, req) => {
      const origin = portalBaseUrl ? portalBaseUrl(req) : `${req.protocol}://${req.get("host")}`;
      return `${origin}/api/admin/updates/local-chunk/${sha256}`;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// ECDSA P-256 (SHA-256, IEEE-P1363 64-byte) signing — natively verifiable by Windows CNG BCrypt!

interface SigningKeys {
  privateKey: crypto.KeyObject;
  publicKeyHex: string; // 128 hex chars = 64 bytes raw uncompressed X||Y (without 0x04 prefix)
}

function loadOrCreateSigningKeys(localDir: string): SigningKeys {
  let privateKey: crypto.KeyObject | null = null;
  let envPem = (process.env.UPDATES_SIGNING_PRIVATE_KEY_PEM || "").trim();
  if ((envPem.startsWith('"') && envPem.endsWith('"')) || (envPem.startsWith("'") && envPem.endsWith("'"))) {
    envPem = envPem.slice(1, -1).trim();
  }
  const keyFile = path.join(localDir, "signing-key.pem");

  if (envPem) {
    try {
      privateKey = crypto.createPrivateKey(envPem.replace(/\\n/g, "\n"));
    } catch (err) {
      console.error("[SightUpdater] Invalid UPDATES_SIGNING_PRIVATE_KEY_PEM secret; falling back to local key:", err);
    }
  }
  if (!privateKey && fs.existsSync(keyFile)) {
    privateKey = crypto.createPrivateKey(fs.readFileSync(keyFile, "utf8"));
  }
  if (!privateKey) {
    const pair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    privateKey = pair.privateKey;
    try {
      fs.mkdirSync(localDir, { recursive: true });
      fs.writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
      console.log(`[SightUpdater] Generated ECDSA P-256 signing key at ${keyFile}`);
    } catch (err) {
      console.warn("[SightUpdater] Could not persist dev signing key to disk (read-only fs):", err);
    }
  }

  const pubKey = crypto.createPublicKey(privateKey);
  const jwk = pubKey.export({ format: "jwk" }) as { x: string; y: string };
  const xBuf = Buffer.from(jwk.x, "base64url");
  const yBuf = Buffer.from(jwk.y, "base64url");
  const publicKeyHex = Buffer.concat([xBuf, yBuf]).toString("hex");
  return { privateKey, publicKeyHex };
}

function signCatalogP256(keys: SigningKeys, payloadBytes: Buffer): string {
  // IEEE P1363 produces fixed 64-byte (r || s) signature, matching Windows BCryptVerifySignature directly.
  const sig = crypto.sign("sha256", payloadBytes, {
    key: keys.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return sig.toString("hex");
}

// ---------------------------------------------------------------------------------------------------------------------
// Validation helpers

function isSafeRelativePath(p: string): boolean {
  if (!p || p.length > 512) return false;
  if (p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p)) return false;
  const norm = p.replace(/\\/g, "/");
  const parts = norm.split("/");
  return parts.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

// ---------------------------------------------------------------------------------------------------------------------
// Route registration

export async function registerUpdateRoutes(app: Express, options: UpdateRoutesOptions): Promise<void> {
  const localDir = path.join(process.cwd(), "storage", "updates");
  const storage = createStorage(localDir, options.portalBaseUrl);
  const keys = loadOrCreateSigningKeys(localDir);

  const REGISTRY_KEY = "_meta/registry.json";

  const loadRegistry = async (): Promise<UpdateRegistry> => {
    try {
      const text = await storage.getText(REGISTRY_KEY);
      if (text) {
        const parsed = JSON.parse(text);
        return {
          packages: Array.isArray(parsed.packages) ? parsed.packages : [],
          assignments: parsed.assignments && typeof parsed.assignments === "object" ? parsed.assignments : {},
        };
      }
    } catch (err) {
      console.warn("[SightUpdater] Could not read registry:", err);
    }
    return { packages: [], assignments: {} };
  };

  const saveRegistry = async (reg: UpdateRegistry): Promise<void> => {
    await storage.putObject(REGISTRY_KEY, Buffer.from(JSON.stringify(reg, null, 2), "utf8"), "application/json");
  };

  // Serve local storage fallback over /updates-cdn/* with HTTP Range support for resumable UE5 downloads
  if (storage.mode === "local") {
    app.use("/updates-cdn", express.static(localDir, {
      acceptRanges: true,
      etag: true,
      setHeaders: (res, filePath) => {
        if (filePath.endsWith(".json") || filePath.endsWith(".sig")) {
          res.setHeader("Cache-Control", "no-cache");
        } else {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        }
      },
    }));

    // Owner-gated raw binary chunk upload endpoint for local dev fallback
    app.put(
      "/api/admin/updates/local-chunk/:sha256",
      express.raw({ type: "*/*", limit: "16mb" }),
      async (req: Request, res: Response) => {
        const owner = await options.authorizeOwner(req, res);
        if (!owner) return;
        const hash = String(req.params.sha256 || "").toLowerCase();
        if (!SHA256_RE.test(hash)) {
          return res.status(400).json({ status: "error", error: "Invalid SHA-256 hash." });
        }
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || "");
        const actual = sha256Hex(buf);
        if (actual !== hash) {
          return res.status(400).json({ status: "error", error: `Chunk hash mismatch (expected ${hash}, got ${actual}).` });
        }
        try {
          await storage.putObject(`chunks/${hash.slice(0, 2)}/${hash}`, buf, "application/octet-stream");
          return res.json({ status: "ok", sha256: hash, size: buf.length });
        } catch (err: any) {
          return res.status(500).json({ status: "error", error: err?.message || "Chunk write failed." });
        }
      }
    );
  }

  // 1. Owner-only status & signing key
  app.get("/api/admin/updates/status", async (req: Request, res: Response) => {
    const owner = await options.authorizeOwner(req, res);
    if (!owner) return;
    const reg = await loadRegistry();
    res.json({
      status: "ok",
      storageMode: storage.mode,
      publicBaseUrl: storage.publicBaseUrl(req),
      publicKeyHex: keys.publicKeyHex,
      chunkSize: CHUNK_SIZE,
      packageCount: reg.packages.length,
      assignmentCount: Object.keys(reg.assignments).length,
    });
  });

  // 2. Owner-only list packages
  app.get("/api/admin/updates/packages", async (req: Request, res: Response) => {
    const owner = await options.authorizeOwner(req, res);
    if (!owner) return;
    const reg = await loadRegistry();
    res.json({ status: "ok", packages: reg.packages });
  });

  // 3. Owner-only check missing chunks & issue direct-to-R2 presigned PUT URLs
  app.post("/api/admin/updates/chunks/check", async (req: Request, res: Response) => {
    const owner = await options.authorizeOwner(req, res);
    if (!owner) return;
    const hashes = Array.isArray(req.body?.hashes) ? req.body.hashes : [];
    if (hashes.length > 50000) {
      return res.status(400).json({ status: "error", error: "Too many hashes in one request (max 50,000)." });
    }
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const raw of hashes) {
      const h = typeof raw === "string" ? raw.trim().toLowerCase() : "";
      if (!SHA256_RE.test(h)) {
        return res.status(400).json({ status: "error", error: `Invalid chunk SHA-256: ${String(raw).slice(0, 32)}` });
      }
      if (!seen.has(h)) {
        seen.add(h);
        unique.push(h);
      }
    }

    // Check existence with bounded concurrency (16 at a time)
    const missing: { sha256: string; uploadUrl: string }[] = [];
    const CONCURRENCY = 16;
    for (let i = 0; i < unique.length; i += CONCURRENCY) {
      const batch = unique.slice(i, i + CONCURRENCY);
      const results = await Promise.all(
        batch.map(async (h) => ({
          hash: h,
          present: await storage.exists(`chunks/${h.slice(0, 2)}/${h}`),
        }))
      );
      for (const r of results) {
        if (!r.present) {
          missing.push({ sha256: r.hash, uploadUrl: storage.getChunkUploadUrl(r.hash, req) });
        }
      }
    }

    res.json({
      status: "ok",
      storageMode: storage.mode,
      checked: unique.length,
      existingCount: unique.length - missing.length,
      missing,
    });
  });

  // 4. Owner-only register uploaded package manifest (files.json)
  app.post("/api/admin/updates/packages", async (req: Request, res: Response) => {
    const owner = await options.authorizeOwner(req, res);
    if (!owner) return;

    const body = req.body || {};
    const id = typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
    const version = typeof body.version === "string" ? body.version.trim() : "";
    const type = body.type as UpdatePackageType;
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 120) : id;
    const description = typeof body.description === "string" ? body.description.trim().slice(0, 500) : "";
    const releaseNotes = typeof body.releaseNotes === "string" ? body.releaseNotes.trim().slice(0, 4000) : "";
    const rawFiles = Array.isArray(body.files) ? body.files : [];

    if (!PKG_ID_RE.test(id)) return res.status(400).json({ status: "error", error: "Invalid package ID (letters, numbers, -, _, .)." });
    if (!VERSION_RE.test(version)) return res.status(400).json({ status: "error", error: "Invalid version (e.g. 6.4.0)." });
    if (!["base", "dlc", "patch", "model"].includes(type)) return res.status(400).json({ status: "error", error: "Invalid package type." });
    if (rawFiles.length === 0) return res.status(400).json({ status: "error", error: "Package must contain at least one file." });

    const files: FileEntry[] = [];
    let totalBytes = 0;
    const distinctChunks = new Set<string>();

    for (const f of rawFiles) {
      const relPath = typeof f?.path === "string" ? f.path.replace(/\\/g, "/").trim() : "";
      if (!isSafeRelativePath(relPath)) {
        return res.status(400).json({ status: "error", error: `Unsafe file path: ${relPath}` });
      }
      const size = Number(f?.size);
      const fileSha = typeof f?.sha256 === "string" ? f.sha256.trim().toLowerCase() : "";
      if (!Number.isFinite(size) || size < 0 || !SHA256_RE.test(fileSha)) {
        return res.status(400).json({ status: "error", error: `Invalid file metadata for ${relPath}` });
      }
      const chunks: ChunkEntry[] = [];
      if (Array.isArray(f?.chunks)) {
        for (const c of f.chunks) {
          const cSha = typeof c?.sha256 === "string" ? c.sha256.trim().toLowerCase() : "";
          const cSize = Number(c?.size);
          if (!SHA256_RE.test(cSha) || !Number.isFinite(cSize) || cSize <= 0) {
            return res.status(400).json({ status: "error", error: `Invalid chunk entry in ${relPath}` });
          }
          chunks.push({ sha256: cSha, size: cSize });
          distinctChunks.add(cSha);
        }
      }
      totalBytes += size;
      files.push({ path: relPath, size, sha256: fileSha, chunks });
    }

    const createdAt = new Date().toISOString();
    const manifest: PackageManifest = {
      schema: 1,
      id,
      type,
      name: name || id,
      version,
      description,
      releaseNotes,
      createdAt,
      totalBytes,
      chunkSize: CHUNK_SIZE,
      files,
    };

    const manifestKey = `packages/${id}/${version}/files.json`;
    const manifestBuf = Buffer.from(JSON.stringify(manifest), "utf8");
    const manifestSha256 = sha256Hex(manifestBuf);

    try {
      await storage.putObject(manifestKey, manifestBuf, "application/json");
      const reg = await loadRegistry();
      const summary: PackageSummary = {
        id,
        type,
        name: manifest.name,
        version,
        description,
        releaseNotes,
        createdAt,
        totalBytes,
        fileCount: files.length,
        chunkCount: distinctChunks.size,
        manifestKey,
        manifestSha256,
      };
      reg.packages = reg.packages.filter((p) => !(p.id === id && p.version === version));
      reg.packages.unshift(summary);
      await saveRegistry(reg);
      res.json({ status: "ok", package: summary });
    } catch (err: any) {
      res.status(500).json({ status: "error", error: err?.message || "Failed to save package manifest." });
    }
  });

  // 5. Owner-only delete package version
  app.delete("/api/admin/updates/packages/:id/:version", async (req: Request, res: Response) => {
    const owner = await options.authorizeOwner(req, res);
    if (!owner) return;
    const id = String(req.params.id || "").trim().toLowerCase();
    const version = String(req.params.version || "").trim();
    const reg = await loadRegistry();
    const before = reg.packages.length;
    reg.packages = reg.packages.filter((p) => !(p.id === id && p.version === version));
    if (reg.packages.length === before) {
      return res.status(404).json({ status: "error", error: "Package version not found." });
    }
    await storage.deleteObject(`packages/${id}/${version}/files.json`).catch(() => {});
    await saveRegistry(reg);
    res.json({ status: "ok" });
  });

  // 6. Owner-only list client assignments
  app.get("/api/admin/updates/assignments", async (req: Request, res: Response) => {
    const owner = await options.authorizeOwner(req, res);
    if (!owner) return;
    const reg = await loadRegistry();
    res.json({ status: "ok", assignments: reg.assignments });
  });

  // 7. Owner-only publish signed catalog for one client + channel
  app.post("/api/admin/updates/publish", async (req: Request, res: Response) => {
    const owner = await options.authorizeOwner(req, res);
    if (!owner) return;

    const body = req.body || {};
    const clientSlug = typeof body.clientSlug === "string" ? body.clientSlug.trim() : "";
    const channel: UpdateChannel = body.channel === "beta" ? "beta" : "stable";
    const baseVersion = typeof body.baseVersion === "string" ? body.baseVersion.trim() : "";
    const mandatory = Boolean(body.mandatory);
    const rawPackages = Array.isArray(body.packages) ? body.packages : [];

    if (!SLUG_RE.test(clientSlug)) {
      return res.status(400).json({ status: "error", error: "Invalid client slug." });
    }

    const reg = await loadRegistry();
    const publicBase = storage.publicBaseUrl(req);

    let appEntry: Record<string, any> | null = null;
    if (baseVersion) {
      const basePkg = reg.packages.find((p) => p.type === "base" && p.version === baseVersion);
      if (!basePkg) {
        return res.status(400).json({ status: "error", error: `Base package version '${baseVersion}' not found.` });
      }
      appEntry = {
        id: basePkg.id,
        version: basePkg.version,
        name: basePkg.name,
        releaseNotes: basePkg.releaseNotes,
        mandatory,
        totalBytes: basePkg.totalBytes,
        manifestUrl: `${publicBase}/${basePkg.manifestKey}`,
        manifestSha256: basePkg.manifestSha256,
      };
    }

    const assignedList: ClientPackageAssignment[] = [];
    const catalogPackages: Record<string, any>[] = [];

    for (const item of rawPackages) {
      const pid = typeof item?.id === "string" ? item.id.trim().toLowerCase() : "";
      const pver = typeof item?.version === "string" ? item.version.trim() : "";
      const policy: PackagePolicy =
        item?.policy === "required" || item?.policy === "default_on" ? item.policy : "optional";
      const pkg = reg.packages.find((p) => p.id === pid && p.version === pver && p.type !== "base");
      if (!pkg) {
        return res.status(400).json({ status: "error", error: `Package '${pid}@${pver}' not found.` });
      }
      assignedList.push({ id: pid, version: pver, policy });
      catalogPackages.push({
        id: pkg.id,
        type: pkg.type,
        name: pkg.name,
        description: pkg.description,
        releaseNotes: pkg.releaseNotes,
        version: pkg.version,
        policy,
        totalBytes: pkg.totalBytes,
        manifestUrl: `${publicBase}/${pkg.manifestKey}`,
        manifestSha256: pkg.manifestSha256,
      });
    }

    const publishedAt = new Date().toISOString();
    const catalogObj = {
      schema: 1,
      clientSlug,
      channel,
      publishedAt,
      chunkBaseUrl: `${publicBase}/chunks`,
      app: appEntry,
      packages: catalogPackages,
    };

    const catalogBytes = Buffer.from(JSON.stringify(catalogObj, null, 2), "utf8");
    const signatureHex = signCatalogP256(keys, catalogBytes);
    const catalogKey = `catalogs/${clientSlug}/${channel}.json`;
    const sigKey = `catalogs/${clientSlug}/${channel}.json.sig`;

    try {
      await storage.putObject(catalogKey, catalogBytes, "application/json");
      await storage.putObject(sigKey, Buffer.from(signatureHex, "utf8"), "text/plain");

      const assignment: ClientChannelAssignment = {
        clientSlug,
        channel,
        baseVersion,
        mandatory,
        packages: assignedList,
        publishedAt,
        publishedBy: owner.email,
      };
      reg.assignments[`${clientSlug}:${channel}`] = assignment;
      await saveRegistry(reg);

      const notifiedApps = options.notifyClientUpdate
        ? options.notifyClientUpdate(clientSlug, {
            channel,
            appVersion: baseVersion,
            mandatory,
            publishedAt,
            catalogUrl: `${publicBase}/${catalogKey}`,
          })
        : 0;

      res.json({
        status: "ok",
        assignment,
        catalogUrl: `${publicBase}/${catalogKey}`,
        signatureUrl: `${publicBase}/${sigKey}`,
        notifiedApps,
      });
    } catch (err: any) {
      res.status(500).json({ status: "error", error: err?.message || "Failed to publish catalog." });
    }
  });
}
