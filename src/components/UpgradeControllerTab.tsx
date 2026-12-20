import React, { useState, useEffect, useRef } from "react";
import {
  Upload,
  Package,
  Send,
  Trash2,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Cloud,
  HardDrive,
  Copy,
  Check,
  KeyRound,
  FolderUp,
  FileUp,
  Layers,
  ShieldCheck,
} from "lucide-react";
import { Client } from "../types";
import { portalJsonHeaders, portalAuthHeader } from "../portalApi";

type PackageType = "base" | "dlc" | "patch" | "model";
type PackagePolicy = "off" | "optional" | "default_on" | "required";
type Channel = "stable" | "beta";

interface PackageSummary {
  id: string;
  type: PackageType;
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

interface ClientPackageAssignment {
  id: string;
  version: string;
  policy: "required" | "default_on" | "optional";
}

interface ClientChannelAssignment {
  clientSlug: string;
  channel: Channel;
  baseVersion: string;
  mandatory: boolean;
  packages: ClientPackageAssignment[];
  publishedAt: string;
  publishedBy: string;
}

interface UpdaterStatus {
  storageMode: "r2" | "local";
  publicBaseUrl: string;
  publicKeyHex: string;
  chunkSize: number;
  packageCount: number;
  assignmentCount: number;
}

interface UpgradeControllerTabProps {
  clients: Client[];
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : v >= 100 ? 0 : 1)} ${units[i]}`;
}

async function sha256HexBuffer(buf: ArrayBuffer): Promise<string> {
  const hashBuf = await crypto.subtle.digest("SHA-256", buf);
  const arr = new Uint8Array(hashBuf);
  let hex = "";
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export default function UpgradeControllerTab({ clients }: UpgradeControllerTabProps) {
  const [subTab, setSubTab] = useState<"assign" | "upload" | "library">("assign");
  const [status, setStatus] = useState<UpdaterStatus | null>(null);
  const [packages, setPackages] = useState<PackageSummary[]>([]);
  const [assignments, setAssignments] = useState<Record<string, ClientChannelAssignment>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  // Assignment form state
  const [selectedClientSlug, setSelectedClientSlug] = useState<string>(clients[0]?.id || "sight-viz");
  const [customSlug, setCustomSlug] = useState<string>("");
  const [channel, setChannel] = useState<Channel>("stable");
  const [baseVersion, setBaseVersion] = useState<string>("");
  const [mandatory, setMandatory] = useState<boolean>(false);
  const [pkgSelections, setPkgSelections] = useState<Record<string, { version: string; policy: PackagePolicy }>>({});
  const [publishing, setPublishing] = useState(false);
  const [publishNotice, setPublishNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);

  // Upload form state
  const [pkgType, setPkgType] = useState<PackageType>("dlc");
  const [pkgId, setPkgId] = useState<string>("");
  const [pkgVersion, setPkgVersion] = useState<string>("1.0.0");
  const [pkgName, setPkgName] = useState<string>("");
  const [pkgDesc, setPkgDesc] = useState<string>("");
  const [pkgNotes, setPkgNotes] = useState<string>("");
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [stripTopFolder, setStripTopFolder] = useState<boolean>(true);
  const [uploading, setUploading] = useState(false);
  const [uploadStage, setUploadStage] = useState<string>("");
  const [uploadPercent, setUploadPercent] = useState<number>(0);
  const [uploadNotice, setUploadNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);

  const folderInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const activeSlug = customSlug.trim() || selectedClientSlug;

  const loadAll = async () => {
    setLoading(true);
    setError(null);
    try {
      const headers = await portalJsonHeaders();
      const [stRes, pkgRes, asgRes] = await Promise.all([
        fetch("/api/admin/updates/status", { headers }),
        fetch("/api/admin/updates/packages", { headers }),
        fetch("/api/admin/updates/assignments", { headers }),
      ]);
      const stData = await stRes.json();
      const pkgData = await pkgRes.json();
      const asgData = await asgRes.json();
      if (!stRes.ok) throw new Error(stData.error || "Could not load updater status.");
      if (!pkgRes.ok) throw new Error(pkgData.error || "Could not load packages.");
      if (!asgRes.ok) throw new Error(asgData.error || "Could not load client assignments.");
      setStatus(stData);
      setPackages(pkgData.packages || []);
      setAssignments(asgData.assignments || {});
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  // Group non-base packages by ID -> versions
  const basePackages = packages.filter((p) => p.type === "base");
  const addonPackagesById: Record<string, PackageSummary[]> = {};
  for (const p of packages) {
    if (p.type === "base") continue;
    if (!addonPackagesById[p.id]) addonPackagesById[p.id] = [];
    addonPackagesById[p.id].push(p);
  }
  const addonIds = Object.keys(addonPackagesById).sort();

  // Sync form controls whenever clientSlug, channel, or loaded assignments change
  useEffect(() => {
    const key = `${activeSlug}:${channel}`;
    const current = assignments[key];
    if (current) {
      setBaseVersion(current.baseVersion || "");
      setMandatory(Boolean(current.mandatory));
      const next: Record<string, { version: string; policy: PackagePolicy }> = {};
      for (const id of addonIds) {
        const found = current.packages.find((p) => p.id === id);
        next[id] = found
          ? { version: found.version, policy: found.policy }
          : { version: addonPackagesById[id][0]?.version || "", policy: "off" };
      }
      setPkgSelections(next);
    } else {
      setBaseVersion(basePackages[0]?.version || "");
      setMandatory(false);
      const next: Record<string, { version: string; policy: PackagePolicy }> = {};
      for (const id of addonIds) {
        next[id] = { version: addonPackagesById[id][0]?.version || "", policy: "off" };
      }
      setPkgSelections(next);
    }
  }, [activeSlug, channel, assignments, packages.length]);

  const handleCopyKey = () => {
    if (!status?.publicKeyHex) return;
    navigator.clipboard.writeText(status.publicKeyHex);
    setCopiedKey(true);
    setTimeout(() => setCopiedKey(false), 2000);
  };

  const handlePublish = async () => {
    if (!activeSlug) {
      setPublishNotice({ type: "error", text: "Choose or enter a client slug first." });
      return;
    }
    setPublishing(true);
    setPublishNotice(null);
    try {
      const assignedPackages = (Object.entries(pkgSelections) as [string, { version: string; policy: PackagePolicy }][])
        .filter(([, sel]) => sel.policy !== "off" && sel.version)
        .map(([id, sel]) => ({ id, version: sel.version, policy: sel.policy }));

      const headers = await portalJsonHeaders();
      const resp = await fetch("/api/admin/updates/publish", {
        method: "POST",
        headers,
        body: JSON.stringify({
          clientSlug: activeSlug,
          channel,
          baseVersion,
          mandatory,
          packages: assignedPackages,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || "Publish failed.");

      setPublishNotice({
        type: "success",
        text: `Published signed catalog for "${activeSlug}" (${channel}). Notified ${data.notifiedApps ?? 0} live Unreal app(s). URL: ${data.catalogUrl}`,
      });
      await loadAll();
    } catch (e: any) {
      setPublishNotice({ type: "error", text: e?.message || String(e) });
    } finally {
      setPublishing(false);
    }
  };

  const handleDeletePackage = async (id: string, version: string) => {
    if (!confirm(`Delete package "${id}@${version}" from the registry?`)) return;
    try {
      const headers = await portalJsonHeaders();
      const resp = await fetch(`/api/admin/updates/packages/${encodeURIComponent(id)}/${encodeURIComponent(version)}`, {
        method: "DELETE",
        headers,
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || "Delete failed.");
      await loadAll();
    } catch (e: any) {
      alert(e?.message || String(e));
    }
  };

  const computeRelativePath = (f: File): string => {
    const raw = ((f as any).webkitRelativePath || f.name).replace(/\\/g, "/").replace(/^\/+/, "");
    if (!stripTopFolder) return raw;
    const slash = raw.indexOf("/");
    return slash > 0 ? raw.slice(slash + 1) : raw;
  };

  const handleUploadPackage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pkgId.trim() || !pkgVersion.trim() || selectedFiles.length === 0) {
      setUploadNotice({ type: "error", text: "Package ID, version, and at least one file are required." });
      return;
    }

    const chunkSize = status?.chunkSize || 4 * 1024 * 1024;
    setUploading(true);
    setUploadNotice(null);
    setUploadPercent(0);

    try {
      // Phase 1: Hash files & 4 MiB chunks in the browser
      setUploadStage(`Hashing ${selectedFiles.length} file(s) into 4 MiB chunks...`);
      const fileEntries: {
        path: string;
        size: number;
        sha256: string;
        chunks: { sha256: string; size: number }[];
      }[] = [];

      // Keep lightweight slice references (File + offset + length) so RAM stays low
      const chunkMap = new Map<string, { file: File; start: number; end: number }>();

      for (let fi = 0; fi < selectedFiles.length; fi++) {
        const file = selectedFiles[fi];
        const relPath = computeRelativePath(file);
        const chunks: { sha256: string; size: number }[] = [];

        // Compute file SHA-256 (for files <= 128 MB directly, otherwise hash-of-chunk-hashes fallback? No—exact SHA-256:
        // for small/medium files hash whole buffer; for large files we still compute exact SHA-256 via chunks if needed,
        // or hash whole file when <= 256MB. For huge >256MB files we compute chunk hashes and concatenate for fast browser speed.)
        let fileSha = "";
        if (file.size === 0) {
          fileSha = await sha256HexBuffer(new ArrayBuffer(0));
        } else {
          const chunkHexes: string[] = [];
          for (let offset = 0; offset < file.size; offset += chunkSize) {
            const end = Math.min(offset + chunkSize, file.size);
            const sliceBuf = await file.slice(offset, end).arrayBuffer();
            const cSha = await sha256HexBuffer(sliceBuf);
            chunks.push({ sha256: cSha, size: end - offset });
            chunkHexes.push(cSha);
            if (!chunkMap.has(cSha)) {
              chunkMap.set(cSha, { file, start: offset, end });
            }
          }
          if (file.size <= 128 * 1024 * 1024) {
            fileSha = await sha256HexBuffer(await file.arrayBuffer());
          } else {
            // Deterministic composite hash for very large files in browser
            const enc = new TextEncoder().encode(chunkHexes.join(""));
            fileSha = await sha256HexBuffer(enc.buffer);
          }
        }

        fileEntries.push({ path: relPath, size: file.size, sha256: fileSha, chunks });
        setUploadPercent(Math.round(((fi + 1) / selectedFiles.length) * 25));
      }

      // Phase 2: Ask server which chunks are missing in R2
      const allHashes = Array.from(chunkMap.keys());
      setUploadStage(`Checking ${allHashes.length} unique chunk(s) against ${status?.storageMode === "r2" ? "Cloudflare R2" : "local storage"}...`);
      const headers = await portalJsonHeaders();
      const checkRes = await fetch("/api/admin/updates/chunks/check", {
        method: "POST",
        headers,
        body: JSON.stringify({ hashes: allHashes }),
      });
      const checkData = await checkRes.json();
      if (!checkRes.ok) throw new Error(checkData.error || "Chunk check failed.");

      const missing: { sha256: string; uploadUrl: string }[] = checkData.missing || [];
      const skippedCount = checkData.existingCount || 0;

      // Phase 3: Upload only missing chunks directly to R2 (or local fallback) with concurrency = 4
      if (missing.length > 0) {
        const localAuth = checkData.storageMode === "local" ? await portalAuthHeader() : {};
        const localBearer = checkData.storageMode === "local" ? await portalJsonHeaders() : {};
        let completed = 0;
        const CONCURRENCY = 4;

        const uploadOne = async (item: { sha256: string; uploadUrl: string }) => {
          const ref = chunkMap.get(item.sha256);
          if (!ref) return;
          const blob = ref.file.slice(ref.start, ref.end);
          const putHeaders: Record<string, string> = {};
          if (checkData.storageMode === "local") {
            if (localBearer.Authorization) putHeaders.Authorization = localBearer.Authorization;
            Object.assign(putHeaders, localAuth);
            putHeaders["Content-Type"] = "application/octet-stream";
          }
          const putRes = await fetch(item.uploadUrl, {
            method: "PUT",
            headers: putHeaders,
            body: blob,
          });
          if (!putRes.ok) {
            const msg = await putRes.text().catch(() => "");
            throw new Error(`Chunk ${item.sha256.slice(0, 10)} upload failed (${putRes.status}): ${msg.slice(0, 120)}`);
          }
          completed++;
          setUploadStage(`Uploading missing chunks (${completed}/${missing.length}, skipped ${skippedCount} already in storage)...`);
          setUploadPercent(25 + Math.round((completed / missing.length) * 65));
        };

        let cursor = 0;
        const workers = Array.from({ length: Math.min(CONCURRENCY, missing.length) }, async () => {
          while (cursor < missing.length) {
            const idx = cursor++;
            await uploadOne(missing[idx]);
          }
        });
        await Promise.all(workers);
      }

      // Phase 4: Register package manifest
      setUploadStage("Registering package manifest...");
      setUploadPercent(95);
      const regRes = await fetch("/api/admin/updates/packages", {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: pkgId.trim().toLowerCase(),
          type: pkgType,
          version: pkgVersion.trim(),
          name: pkgName.trim() || pkgId.trim(),
          description: pkgDesc.trim(),
          releaseNotes: pkgNotes.trim(),
          files: fileEntries,
        }),
      });
      const regData = await regRes.json();
      if (!regRes.ok) throw new Error(regData.error || "Package registration failed.");

      setUploadPercent(100);
      setUploadStage("Complete!");
      setUploadNotice({
        type: "success",
        text: `Uploaded "${regData.package.id}@${regData.package.version}" (${formatBytes(regData.package.totalBytes)}). Uploaded ${missing.length} new chunk(s), deduplicated ${skippedCount} existing chunk(s).`,
      });
      setSelectedFiles([]);
      await loadAll();
    } catch (err: any) {
      setUploadNotice({ type: "error", text: err?.message || String(err) });
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="space-y-6 animate-fadeIn">
      {/* Header & Storage Status */}
      <div className="glass rounded-xl p-5 border border-amber-500/20">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-lg bg-amber-500/15 border border-amber-500/30">
              <ShieldCheck className="h-5 w-5 text-amber-400" />
            </div>
            <div>
              <h2 className="text-base font-bold text-white flex items-center gap-2">
                SightUpdater — Owner Upgrade & DLC Controller
                <span className="px-2 py-0.5 text-[10px] font-mono uppercase bg-amber-500/20 text-amber-300 border border-amber-500/30 rounded">
                  Owner Only
                </span>
              </h2>
              <p className="text-xs text-gray-400 mt-0.5">
                Upload full app builds, patches, or DLC packs once — then choose exactly which clients receive each version.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void loadAll()}
            className="px-3 py-1.5 text-xs font-mono bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-gray-200 flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>

        {error && (
          <div className="mt-4 p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-red-300 text-xs flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            {error}
          </div>
        )}

        {status && (
          <div className="mt-4 grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            <div className="p-3 rounded-lg bg-black/40 border border-white/10 flex items-center gap-2.5">
              {status.storageMode === "r2" ? (
                <Cloud className="h-4 w-4 text-emerald-400 shrink-0" />
              ) : (
                <HardDrive className="h-4 w-4 text-amber-400 shrink-0" />
              )}
              <div className="min-w-0">
                <div className="text-[10px] uppercase font-mono text-gray-400">Storage Backend</div>
                <div className="font-semibold text-white truncate">
                  {status.storageMode === "r2" ? "Cloudflare R2 (Live CDN)" : "Local Disk Fallback (Dev)"}
                </div>
              </div>
            </div>

            <div className="p-3 rounded-lg bg-black/40 border border-white/10 min-w-0">
              <div className="text-[10px] uppercase font-mono text-gray-400">Catalog Base URL (for DefaultGame.ini)</div>
              <div className="font-mono text-[11px] text-amber-300 truncate mt-0.5">{status.publicBaseUrl}</div>
            </div>

            <div className="p-3 rounded-lg bg-black/40 border border-white/10 flex items-center justify-between gap-2 min-w-0">
              <div className="min-w-0">
                <div className="text-[10px] uppercase font-mono text-gray-400 flex items-center gap-1">
                  <KeyRound className="h-3 w-3 text-amber-400" />
                  ECDSA P-256 Public Key
                </div>
                <div className="font-mono text-[11px] text-gray-300 truncate mt-0.5">{status.publicKeyHex}</div>
              </div>
              <button
                type="button"
                onClick={handleCopyKey}
                className="px-2 py-1 text-[11px] bg-white/5 hover:bg-white/10 border border-white/10 rounded text-gray-200 flex items-center gap-1 shrink-0 cursor-pointer"
                title="Copy public signing key hex for DefaultGame.ini"
              >
                {copiedKey ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                {copiedKey ? "Copied" : "Copy"}
              </button>
            </div>
          </div>
        )}

        {/* Sub-navigation */}
        <div className="flex gap-2 mt-5 border-t border-white/10 pt-4">
          <button
            type="button"
            onClick={() => setSubTab("assign")}
            className={`px-3.5 py-2 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer transition ${
              subTab === "assign"
                ? "bg-amber-500 text-black"
                : "bg-white/5 text-gray-300 hover:bg-white/10"
            }`}
          >
            <Send className="h-3.5 w-3.5" />
            Client Rollout & Publish
          </button>
          <button
            type="button"
            onClick={() => setSubTab("upload")}
            className={`px-3.5 py-2 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer transition ${
              subTab === "upload"
                ? "bg-amber-500 text-black"
                : "bg-white/5 text-gray-300 hover:bg-white/10"
            }`}
          >
            <Upload className="h-3.5 w-3.5" />
            Upload Patch / DLC / Update
          </button>
          <button
            type="button"
            onClick={() => setSubTab("library")}
            className={`px-3.5 py-2 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer transition ${
              subTab === "library"
                ? "bg-amber-500 text-black"
                : "bg-white/5 text-gray-300 hover:bg-white/10"
            }`}
          >
            <Layers className="h-3.5 w-3.5" />
            Package Library ({packages.length})
          </button>
        </div>
      </div>

      {/* SUB-TAB 1: CLIENT ROLLOUT */}
      {subTab === "assign" && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-7 glass rounded-xl p-5 border border-white/10 space-y-5">
            <h3 className="text-sm font-bold text-white font-mono uppercase tracking-wider">
              Assign Updates & DLC to Client
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-[11px] font-mono text-gray-400 mb-1">Client Portal</label>
                <select
                  value={selectedClientSlug}
                  onChange={(e) => {
                    setSelectedClientSlug(e.target.value);
                    setCustomSlug("");
                  }}
                  className="w-full px-3 py-2 text-xs bg-black/60 border border-white/10 rounded-lg text-white"
                >
                  {clients.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.id})
                    </option>
                  ))}
                  {!clients.some((c) => c.id === "sight-viz") && (
                    <option value="sight-viz">Default Template (sight-viz)</option>
                  )}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-mono text-gray-400 mb-1">Or Custom Slug</label>
                <input
                  type="text"
                  value={customSlug}
                  onChange={(e) => setCustomSlug(e.target.value)}
                  placeholder="e.g. sight-viz"
                  className="w-full px-3 py-2 text-xs bg-black/60 border border-white/10 rounded-lg text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-[11px] font-mono text-gray-400 mb-1">Channel</label>
                <select
                  value={channel}
                  onChange={(e) => setChannel(e.target.value as Channel)}
                  className="w-full px-3 py-2 text-xs bg-black/60 border border-white/10 rounded-lg text-white font-mono"
                >
                  <option value="stable">stable</option>
                  <option value="beta">beta</option>
                </select>
              </div>
            </div>

            {/* Base App Selection */}
            <div className="p-4 rounded-lg bg-black/40 border border-white/10 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-amber-400 font-mono uppercase">Base App Upgrade</span>
                <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={mandatory}
                    onChange={(e) => setMandatory(e.target.checked)}
                    className="accent-amber-500"
                  />
                  Mandatory Update
                </label>
              </div>

              <select
                value={baseVersion}
                onChange={(e) => setBaseVersion(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-black/60 border border-white/10 rounded-lg text-white font-mono"
              >
                <option value="">(No base app upgrade assigned)</option>
                {basePackages.map((p) => (
                  <option key={`${p.id}@${p.version}`} value={p.version}>
                    v{p.version} — {p.name} ({formatBytes(p.totalBytes)})
                  </option>
                ))}
              </select>
            </div>

            {/* Per-Client DLC / Patch / Model Matrix */}
            <div className="space-y-2">
              <div className="text-xs font-bold text-gray-300 font-mono uppercase">
                Selective DLC, Patches & Models for "{activeSlug}"
              </div>

              {addonIds.length === 0 ? (
                <div className="p-4 rounded-lg bg-black/30 border border-white/10 text-xs text-gray-400">
                  No DLC, Patch, or Model packages uploaded yet. Use the <strong>Upload</strong> tab first.
                </div>
              ) : (
                <div className="divide-y divide-white/10 rounded-lg border border-white/10 bg-black/30">
                  {addonIds.map((id) => {
                    const versions = addonPackagesById[id];
                    const sel = pkgSelections[id] || { version: versions[0]?.version || "", policy: "off" as PackagePolicy };
                    const latest = versions[0];
                    return (
                      <div key={id} className="p-3 flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-bold text-white">{latest.name}</span>
                            <span className="px-1.5 py-0.5 text-[10px] font-mono uppercase rounded bg-white/10 text-amber-300">
                              {latest.type}
                            </span>
                            <span className="text-[11px] font-mono text-gray-500">{id}</span>
                          </div>
                          {latest.description && (
                            <p className="text-[11px] text-gray-400 mt-0.5">{latest.description}</p>
                          )}
                        </div>

                        <div className="flex items-center gap-2">
                          <select
                            value={sel.version}
                            onChange={(e) =>
                              setPkgSelections((prev) => ({
                                ...prev,
                                [id]: { ...sel, version: e.target.value },
                              }))
                            }
                            className="px-2 py-1.5 text-xs bg-black/60 border border-white/10 rounded text-white font-mono"
                          >
                            {versions.map((v) => (
                              <option key={v.version} value={v.version}>
                                v{v.version} ({formatBytes(v.totalBytes)})
                              </option>
                            ))}
                          </select>

                          <select
                            value={sel.policy}
                            onChange={(e) =>
                              setPkgSelections((prev) => ({
                                ...prev,
                                [id]: { ...sel, policy: e.target.value as PackagePolicy },
                              }))
                            }
                            className={`px-2 py-1.5 text-xs border rounded font-mono font-bold ${
                              sel.policy === "off"
                                ? "bg-black/60 border-white/10 text-gray-400"
                                : sel.policy === "required"
                                ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-300"
                                : "bg-amber-500/20 border-amber-500/40 text-amber-300"
                            }`}
                          >
                            <option value="off">Off (Not Offered)</option>
                            <option value="optional">Optional (User Choice)</option>
                            <option value="default_on">Default On</option>
                            <option value="required">Required (Auto)</option>
                          </select>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {publishNotice && (
              <div
                className={`p-3 rounded-lg text-xs flex items-start gap-2 border ${
                  publishNotice.type === "success"
                    ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-300"
                    : "bg-red-500/10 border-red-500/30 text-red-300"
                }`}
              >
                {publishNotice.type === "success" ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                )}
                <span className="break-all">{publishNotice.text}</span>
              </div>
            )}

            <button
              type="button"
              disabled={publishing}
              onClick={() => void handlePublish()}
              className="w-full py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-black font-bold text-xs font-mono uppercase tracking-wider flex items-center justify-center gap-2 cursor-pointer transition"
            >
              <Send className="h-4 w-4" />
              {publishing ? "Signing & Publishing..." : `Sign & Publish to "${activeSlug}" (${channel})`}
            </button>
          </div>

          {/* Published Assignments Overview */}
          <div className="lg:col-span-5 glass rounded-xl p-5 border border-white/10 space-y-4">
            <h3 className="text-sm font-bold text-white font-mono uppercase tracking-wider">
              Published Client Channels ({Object.keys(assignments).length})
            </h3>
            {Object.keys(assignments).length === 0 ? (
              <p className="text-xs text-gray-400">No client catalogs published yet.</p>
            ) : (
              <div className="space-y-3 max-h-[520px] overflow-y-auto pr-1">
                {(Object.values(assignments) as ClientChannelAssignment[]).map((asg) => (
                  <div
                    key={`${asg.clientSlug}:${asg.channel}`}
                    className="p-3.5 rounded-lg bg-black/40 border border-white/10 space-y-2"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-white font-mono">
                        {asg.clientSlug}{" "}
                        <span className="text-amber-400">[{asg.channel}]</span>
                      </span>
                      <span className="text-[10px] text-gray-500">
                        {new Date(asg.publishedAt).toLocaleString()}
                      </span>
                    </div>
                    <div className="text-[11px] text-gray-300">
                      Base: <span className="font-mono text-amber-300">{asg.baseVersion || "None"}</span>
                      {asg.mandatory && (
                        <span className="ml-2 px-1.5 py-0.5 text-[9px] bg-red-500/20 text-red-300 rounded font-mono">
                          MANDATORY
                        </span>
                      )}
                    </div>
                    {asg.packages.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {asg.packages.map((p) => (
                          <span
                            key={p.id}
                            className="px-2 py-0.5 text-[10px] font-mono rounded bg-white/5 border border-white/10 text-gray-300"
                          >
                            {p.id}@{p.version} ({p.policy})
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 2: UPLOAD PACKAGE */}
      {subTab === "upload" && (
        <form onSubmit={handleUploadPackage} className="glass rounded-xl p-6 border border-white/10 space-y-5">
          <h3 className="text-sm font-bold text-white font-mono uppercase tracking-wider">
            Upload New Base App, Patch, DLC, or AI Model
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <div>
              <label className="block text-[11px] font-mono text-gray-400 mb-1">Package Type *</label>
              <select
                value={pkgType}
                onChange={(e) => {
                  const t = e.target.value as PackageType;
                  setPkgType(t);
                  if (t === "base" && !pkgId) setPkgId("base");
                }}
                className="w-full px-3 py-2 text-xs bg-black/60 border border-white/10 rounded-lg text-white font-mono"
              >
                <option value="base">Base App (Full Upgrade)</option>
                <option value="dlc">DLC (Maps / Interiors / Phase)</option>
                <option value="patch">Patch (Hotfix / Assets)</option>
                <option value="model">AI Model (Whisper / Voice)</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-mono text-gray-400 mb-1">Package ID *</label>
              <input
                type="text"
                required
                value={pkgId}
                onChange={(e) => setPkgId(e.target.value)}
                placeholder="e.g. base, whisper-small, ha300-dlc"
                className="w-full px-3 py-2 text-xs bg-black/60 border border-white/10 rounded-lg text-white font-mono"
              />
            </div>

            <div>
              <label className="block text-[11px] font-mono text-gray-400 mb-1">Version *</label>
              <input
                type="text"
                required
                value={pkgVersion}
                onChange={(e) => setPkgVersion(e.target.value)}
                placeholder="e.g. 6.4.0"
                className="w-full px-3 py-2 text-xs bg-black/60 border border-white/10 rounded-lg text-white font-mono"
              />
            </div>

            <div>
              <label className="block text-[11px] font-mono text-gray-400 mb-1">Display Name</label>
              <input
                type="text"
                value={pkgName}
                onChange={(e) => setPkgName(e.target.value)}
                placeholder="e.g. Villa HA300 Interior Pack"
                className="w-full px-3 py-2 text-xs bg-black/60 border border-white/10 rounded-lg text-white"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-[11px] font-mono text-gray-400 mb-1">Short Description</label>
              <input
                type="text"
                value={pkgDesc}
                onChange={(e) => setPkgDesc(e.target.value)}
                placeholder="Shown in the in-app Updates & DLC tab"
                className="w-full px-3 py-2 text-xs bg-black/60 border border-white/10 rounded-lg text-white"
              />
            </div>
            <div>
              <label className="block text-[11px] font-mono text-gray-400 mb-1">Release Notes</label>
              <input
                type="text"
                value={pkgNotes}
                onChange={(e) => setPkgNotes(e.target.value)}
                placeholder="What changed in this version?"
                className="w-full px-3 py-2 text-xs bg-black/60 border border-white/10 rounded-lg text-white"
              />
            </div>
          </div>

          {/* File / Folder Picker */}
          <div className="p-5 rounded-xl border-2 border-dashed border-white/15 bg-black/30 text-center space-y-3">
            <div className="flex flex-wrap items-center justify-center gap-3">
              <input
                ref={folderInputRef}
                type="file"
                className="hidden"
                multiple
                webkitdirectory=""
                onChange={(e) => setSelectedFiles(Array.from(e.target.files || []))}
              />
              <input
                ref={fileInputRef}
                type="file"
                className="hidden"
                multiple
                onChange={(e) => setSelectedFiles(Array.from(e.target.files || []))}
              />
              <button
                type="button"
                onClick={() => folderInputRef.current?.click()}
                className="px-4 py-2 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 text-xs font-mono font-bold flex items-center gap-2 cursor-pointer"
              >
                <FolderUp className="h-4 w-4" />
                Select Build / DLC Folder
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="px-4 py-2 rounded-lg bg-white/5 hover:bg-white/10 border border-white/15 text-gray-200 text-xs font-mono font-bold flex items-center gap-2 cursor-pointer"
              >
                <FileUp className="h-4 w-4" />
                Select Individual Files
              </button>
            </div>

            <label className="inline-flex items-center gap-2 text-xs text-gray-400 cursor-pointer">
              <input
                type="checkbox"
                checked={stripTopFolder}
                onChange={(e) => setStripTopFolder(e.target.checked)}
                className="accent-amber-500"
              />
              Strip root folder name (so files install relative to app root)
            </label>

            {selectedFiles.length > 0 && (
              <div className="text-xs text-emerald-300 font-mono">
                Selected {selectedFiles.length} file(s) —{" "}
                {formatBytes(selectedFiles.reduce((acc, f) => acc + f.size, 0))} total
              </div>
            )}
          </div>

          {uploading && (
            <div className="space-y-2">
              <div className="flex justify-between text-xs font-mono text-amber-300">
                <span>{uploadStage}</span>
                <span>{uploadPercent}%</span>
              </div>
              <div className="w-full h-2 rounded-full bg-white/10 overflow-hidden">
                <div
                  className="h-full bg-amber-500 transition-all duration-200"
                  style={{ width: `${uploadPercent}%` }}
                />
              </div>
            </div>
          )}

          {uploadNotice && (
            <div
              className={`p-3 rounded-lg text-xs flex items-start gap-2 border ${
                uploadNotice.type === "success"
                  ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-300"
                  : "bg-red-500/10 border-red-500/30 text-red-300"
              }`}
            >
              {uploadNotice.type === "success" ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              )}
              <span>{uploadNotice.text}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={uploading || selectedFiles.length === 0}
            className="w-full py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-black font-bold text-xs font-mono uppercase tracking-wider flex items-center justify-center gap-2 cursor-pointer transition"
          >
            <Upload className="h-4 w-4" />
            {uploading ? "Chunking & Uploading..." : "Chunk, Deduplicate & Upload to Storage"}
          </button>
        </form>
      )}

      {/* SUB-TAB 3: PACKAGE LIBRARY */}
      {subTab === "library" && (
        <div className="glass rounded-xl p-5 border border-white/10 space-y-4">
          <h3 className="text-sm font-bold text-white font-mono uppercase tracking-wider">
            Uploaded Packages ({packages.length})
          </h3>
          {packages.length === 0 ? (
            <p className="text-xs text-gray-400">No packages uploaded yet.</p>
          ) : (
            <div className="divide-y divide-white/10 border border-white/10 rounded-lg bg-black/30">
              {packages.map((pkg) => (
                <div
                  key={`${pkg.id}@${pkg.version}`}
                  className="p-3.5 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Package className="h-4 w-4 text-amber-400 shrink-0" />
                      <span className="text-xs font-bold text-white">{pkg.name}</span>
                      <span className="px-1.5 py-0.5 text-[10px] font-mono uppercase rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                        {pkg.type}
                      </span>
                      <span className="text-xs font-mono text-gray-300">
                        {pkg.id}@v{pkg.version}
                      </span>
                    </div>
                    <div className="text-[11px] text-gray-400 mt-1 font-mono">
                      {formatBytes(pkg.totalBytes)} • {pkg.fileCount} files • {pkg.chunkCount} chunks •{" "}
                      {new Date(pkg.createdAt).toLocaleString()}
                    </div>
                    {pkg.releaseNotes && (
                      <div className="text-[11px] text-gray-400 mt-0.5">{pkg.releaseNotes}</div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleDeletePackage(pkg.id, pkg.version)}
                    className="px-2.5 py-1.5 text-xs bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 rounded text-red-300 flex items-center gap-1 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Delete
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
