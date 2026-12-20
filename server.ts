import "dotenv/config";
import express from "express";
import path from "path";
import fs from "fs";
import { createServer as createViteServer } from "vite";
import { WebSocketServer, WebSocket } from "ws";
import { 
  sendBugNotificationEmail, 
  DEFAULT_ADMIN_EMAIL, 
  getEmailAuditHistory 
} from "./src/serverEmailNotifier";
import { BugNotificationPayload } from "./src/types";
import { fetchPublicImage, UnsafeUrlError } from "./src/serverSafeFetch";
import { registerInsightsRoutes, shortlistHostGuard, isUnitRow, RESERVED_STATUS, type ClientAccessCheck, type InsightsRoutes } from "./src/serverInsights";
import { registerUpdateRoutes } from "./src/serverUpdates";

async function startServer() {
  const app = express();
  const PORT = 3000;

  // JSON parsing and large coordinate matrices and image base64 payloads helper setting
  // On the buyer-facing shortlist domain (PUBLIC_SHORTLIST_URL), only shortlist pages are served
  app.use(shortlistHostGuard);
  // Request bodies: everything is read with a small limit, except the few portal endpoints that carry images
  // (media catalog, sheet push, Drive upload and folder setup, bug ticket screenshot). Those are read with a large limit, and
  // only after the request has shown a valid portal sign-in, so a stranger cannot make the server read 50 MB.
  const LARGE_BODY_PATHS = new Set(["/api/sheet-data", "/api/media", "/api/drive/upload", "/api/drive/provision-folder", "/api/notify-bug", "/api/admin/updates/packages", "/api/admin/updates/chunks/check"]);
  const smallJson = express.json({ limit: "256kb" });
  const largeJson = express.json({ limit: "50mb" });
  let insightsRoutes: InsightsRoutes | null = null;
  app.use(async (req, res, next) => {
    if (req.method !== "POST" || !LARGE_BODY_PATHS.has(req.path)) return smallJson(req, res, next);
    try {
      if (!insightsRoutes) return res.status(503).json({ status: "error", error: "The server is still starting. Try again in a moment." });
      if (!(await insightsRoutes.hasValidSignIn(req))) return res.status(401).json({ status: "error", error: "Sign in to the portal first." });
      return largeJson(req, res, next);
    } catch (err) {
      return next(err);
    }
  });
  app.use(express.urlencoded({ extended: true, limit: "100kb" }));

  const CACHE_FILE_PATH = path.join(process.cwd(), "clients_datatable_cache.json");

  // Helper to load persisted client spreadsheets from disk across Cloud Run cold starts
  const loadPersistedClients = (): Record<string, { client_slug: string; target_class: string; attributes_matrix: any[]; }> => {
    try {
      if (fs.existsSync(CACHE_FILE_PATH)) {
        const raw = fs.readFileSync(CACHE_FILE_PATH, "utf-8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          console.log(`[Server Cache] Loaded ${Object.keys(parsed).length} client datasets from disk cache.`);
          return parsed;
        }
      }
    } catch (e) {
      console.warn("[Server Cache] Could not load persisted clients cache:", e);
    }
    return {};
  };

  const savePersistedClients = (data: Record<string, any>) => {
    try {
      fs.writeFileSync(CACHE_FILE_PATH, JSON.stringify(data, null, 2), "utf-8");
    } catch (e) {
      console.warn("[Server Cache] Could not save persisted clients cache:", e);
    }
  };

  // Shared server-side state repository holding compiled client-specific real-estate attributes
  const defaultClientsData: Record<string, {
    client_slug: string;
    target_class: string;
    attributes_matrix: any[];
  }> = {
    "hyperion-vis": {
      client_slug: "hyperion-vis",
      target_class: "ArchViz Real-Estate Portfolio",
      attributes_matrix: [
        {
          Name: "Z1B11",
          Zone: "Z1",
          Block: "Z1B1",
          "Door No": "1",
          Price: "450000000",
          Surface: "450.0",
          Availability: "Available",
          BuildingSurface: "350.0",
          BedroomsCount: "5",
          BathroomsCount: "4",
          Class: "Residential"
        },
        {
          Name: "Z1B12",
          Zone: "Z1",
          Block: "Z1B1",
          "Door No": "2",
          Price: "280000000",
          Surface: "280.0",
          Availability: "Available",
          BuildingSurface: "220.0",
          BedroomsCount: "3",
          BathroomsCount: "3",
          Class: "Residential"
        },
        {
          Name: "Z1B21",
          Zone: "Z1",
          Block: "Z1B2",
          "Door No": "1",
          Price: "185000000",
          Surface: "185.0",
          Availability: "Under Offer",
          BuildingSurface: "150.0",
          BedroomsCount: "4",
          BathroomsCount: "2",
          Class: "Residential"
        },
        {
          Name: "Z2B11",
          Zone: "Z2",
          Block: "Z2B1",
          "Door No": "1",
          Price: "120000000",
          Surface: "120.0",
          Availability: "Sold",
          BuildingSurface: "100.0",
          BedroomsCount: "2",
          BathroomsCount: "2",
          Class: "Residential"
        }
      ]
    }
  };

  // Initialize clientsData with persisted cache merged over defaults
  const clientsData: Record<string, {
    client_slug: string;
    target_class: string;
    attributes_matrix: any[];
  }> = {
    ...defaultClientsData,
    ...loadPersistedClients()
  };

  // What the server holds for a project. A project it does not know (a mistyped or missing ID, or one that has
  // not been pushed since the server started) gets an empty list, never another project's or the demo's units.
  // The demo data is only served when "hyperion-vis" is asked for by name.
  const dataFor = (slug: string | undefined) => {
    const key = typeof slug === "string" ? slug.trim() : "";
    return clientsData[key] || { client_slug: key, target_class: "ArchViz Real-Estate Portfolio", attributes_matrix: [] as any[] };
  };
  // After a restart the server holds no units until someone pushes from the portal. The portal keeps its own
  // copy of every project's units, so the first request for a project loads that copy instead of answering empty.
  const unitsLoading = new Map<string, Promise<void>>();
  const ensureUnits = async (slug: string | undefined): Promise<void> => {
    const key = typeof slug === "string" ? slug.trim() : "";
    if (!key || clientsData[key]?.attributes_matrix?.length || !insightsRoutes) return;
    if (!unitsLoading.has(key)) {
      unitsLoading.set(key, (async () => {
        const rows = await insightsRoutes!.loadSheetRows(key);
        if (rows?.length && !clientsData[key]?.attributes_matrix?.length) {
          clientsData[key] = { client_slug: key, target_class: "ArchViz Real-Estate Portfolio", attributes_matrix: rows };
          console.log(`[Full-Stack API] Loaded ${rows.length} units for '${key}' from the portal's saved sheet data.`);
        }
      })().finally(() => unitsLoading.delete(key)));
    }
    await unitsLoading.get(key);
  };
  // A socket only receives what belongs to the project it connected for
  const socketIsFor = (client: any, slug: string): boolean => !!slug && client.client_slug === slug;

  // Helper function to broadcast updates to all active WebSocket clients connected to a specific client_slug
  const broadcastSync = (event: "init" | "update", client_slug: string, extraPayload?: any): number => {
    const data = dataFor(client_slug);
    const payloadObject: Record<string, any> = {
      event,
      timestamp: new Date().toISOString(),
      payload: {
        client_slug: data.client_slug,
        target_class: data.target_class,
        attributes_matrix: data.attributes_matrix
      }
    };

    if (extraPayload) {
      payloadObject.updated_row = extraPayload;
      payloadObject.data = extraPayload.data || extraPayload;
      payloadObject.property = extraPayload.property || extraPayload.Name || extraPayload.name;
    }

    const payloadString = JSON.stringify(payloadObject);

    let clientsCount = 0;
    wss.clients.forEach((client: any) => {
      if (client.readyState === WebSocket.OPEN) {
        // Broadcast only to the sockets connected for this project
        if (socketIsFor(client, client_slug)) {
          client.send(payloadString);
          clientsCount++;
        }
      }
    });
    console.log(`[WebSocket Broadcast] Sent live '${event}' data to ${clientsCount} connected Unreal Engine sockets for client '${client_slug}'`);
    return clientsCount;
  };

  // -------------------------------------------------------------
  // MEDIA RESOURCES CATALOG (Gallery images for the Unreal Engine Gallery widget)
  // The portal's "Push to UE5" button posts the client's media catalog here; Unreal reads it
  // on Begin Play via GET /api/media and downloads each image from /api/media/:slug/:id/image.
  // -------------------------------------------------------------
  const MEDIA_CACHE_FILE_PATH = path.join(process.cwd(), "clients_media_cache.json");

  type StoredMediaItem = {
    id: string;
    category: string;
    title: string;
    description?: string;
    url: string; // data: URI or http(s) URL as stored by the portal
    fileName?: string;
    dimensions?: { width: number; height: number };
    propertyClass?: string;
    propertyName?: string;
    serviceName?: string;
    tags?: string[];
    uploadedAt?: string;
    driveFileId?: string;
  };

  const loadPersistedMedia = (): Record<string, { updatedAt: string; items: StoredMediaItem[] }> => {
    try {
      if (fs.existsSync(MEDIA_CACHE_FILE_PATH)) {
        const parsed = JSON.parse(fs.readFileSync(MEDIA_CACHE_FILE_PATH, "utf-8"));
        if (parsed && typeof parsed === "object") {
          console.log(`[Media Cache] Loaded media catalogs for ${Object.keys(parsed).length} clients from disk cache.`);
          return parsed;
        }
      }
    } catch (e) {
      console.warn("[Media Cache] Could not load persisted media cache:", e);
    }
    return {};
  };

  const clientsMedia = loadPersistedMedia();

  // Accepts the portal push payload ({ categories: { project, services, properties } }), { media: [...] } or a plain array
  const flattenMediaCatalog = (catalog: any): StoredMediaItem[] => {
    let rawItems: any[] = [];
    if (Array.isArray(catalog)) {
      rawItems = catalog;
    } else if (catalog && Array.isArray(catalog.media)) {
      rawItems = catalog.media;
    } else if (catalog && catalog.categories && typeof catalog.categories === "object") {
      for (const [category, list] of Object.entries(catalog.categories)) {
        if (Array.isArray(list)) {
          rawItems.push(...list.map((m: any) => ({ category, ...m })));
        }
      }
    }

    return rawItems
      .filter((m) => m && typeof m.url === "string" && m.url.length > 0)
      .map((m, index) => ({
        id: String(m.id || m.driveFileId || `media-${index}`),
        category: String(m.category || "project").toLowerCase(),
        title: m.title || m.fileName || `Image ${index + 1}`,
        description: m.description,
        url: m.url,
        fileName: m.fileName,
        dimensions: m.dimensions,
        propertyClass: m.propertyClass,
        propertyName: m.propertyName,
        serviceName: m.serviceName,
        tags: m.tags,
        uploadedAt: m.uploadedAt,
        driveFileId: m.driveFileId,
      }));
  };

  // Media is only served for the project asked for; an unknown or missing ID gets an empty catalog
  const resolveMediaSlug = (requested?: string): string => (typeof requested === "string" ? requested.trim() : "");

  // Unreal-friendly view: no inline base64, each image is served by its own URL
  const buildMediaPayload = (slug: string, category?: string) => {
    const items = (clientsMedia[slug]?.items || []).filter((m) => !category || m.category === category);
    return {
      client_slug: slug,
      updated_at: clientsMedia[slug]?.updatedAt,
      total_items: items.length,
      media: items.map((m) => ({
        id: m.id,
        category: m.category,
        title: m.title,
        description: m.description || "",
        image_url: `/api/media/${encodeURIComponent(slug)}/${encodeURIComponent(m.id)}/image`,
        source_url: /^https?:\/\//i.test(m.url) ? m.url : undefined,
        width: m.dimensions?.width,
        height: m.dimensions?.height,
        propertyClass: m.propertyClass,
        propertyName: m.propertyName,
        serviceName: m.serviceName,
        tags: m.tags || [],
      })),
    };
  };

  const broadcastMedia = (slug: string): number => {
    // reason "push" = the portal's "Push to UE5" button (the Unreal editor imports these as assets)
    const message = JSON.stringify({ event: "media", reason: "push", timestamp: new Date().toISOString(), payload: buildMediaPayload(slug) });
    let count = 0;
    wss.clients.forEach((client: any) => {
      if (client.readyState === WebSocket.OPEN) {
        if (socketIsFor(client, slug)) {
          client.send(message);
          count++;
        }
      }
    });
    console.log(`[WebSocket Broadcast] Sent media catalog (${clientsMedia[slug]?.items.length || 0} items) to ${count} Unreal Engine sockets for client '${slug}'`);
    return count;
  };

  const storeMediaCatalog = (slug: string, catalog: any): number => {
    clientsMedia[slug] = { updatedAt: new Date().toISOString(), items: flattenMediaCatalog(catalog) };
    try {
      fs.writeFileSync(MEDIA_CACHE_FILE_PATH, JSON.stringify(clientsMedia), "utf-8");
    } catch (e) {
      console.warn("[Media Cache] Could not save media cache:", e);
    }
    console.log(`[Media API] Stored ${clientsMedia[slug].items.length} media resources for client '${slug}'.`);
    return broadcastMedia(slug);
  };

  // Google Drive thumbnail links end in "=s220"; ask for a gallery-sized version instead
  const upscaleDriveThumbnail = (url: string) =>
    /googleusercontent\.com/i.test(url) ? url.replace(/=s\d+(-[a-z0-9-]+)?$/i, "=s2048") : url;

  // API Endpoint 1: Healthcheck & Dynamic Unreal Compatibility Fallback Route
  // This mirrors what the Unreal Engine C++ plugin queries by default, responding with compiled datasets
  app.get("/api/health", async (req, res) => {
    const slug = (req.query.client_slug as string) || "";
    await ensureUnits(slug);
    const data = dataFor(slug);

    let ue5Alive = false;
    wss.clients.forEach((client: any) => {
      if (client.readyState === WebSocket.OPEN) {
        // With no project named (the admin overview), any connected Unreal app counts
        if (!slug || socketIsFor(client, slug)) {
          ue5Alive = true;
        }
      }
    });

    res.json({
      status: "ok",
      timestamp: new Date().toISOString(),
      ue5Alive,
      payload: {
        client_slug: data.client_slug,
        target_class: data.target_class,
        attributes_matrix: data.attributes_matrix
      }
    });
  });

  // The endpoints below that change what Unreal shows (property data, media, re-sync) are only for signed-in
  // portal users who own the client: the owner, an admin, or the client's own account. Unreal itself only reads.
  // The check is created further down with the leads and analytics routes, once the database connection is ready.
  let clientWriteCheck: ClientAccessCheck | null = null;
  // Admin console endpoints: the owner and admins only
  const mayAdminister = async (req: express.Request, res: express.Response) => {
    if (!insightsRoutes) {
      res.status(503).json({ status: "error", error: "The server is still starting. Try again in a moment." });
      return null;
    }
    return insightsRoutes.authorizeAdmin(req, res);
  };
  // Google Drive endpoints: a portal account with a portal assigned, on top of the Google token they already need
  const mayUseDrive = async (req: express.Request, res: express.Response): Promise<boolean> => {
    if (!insightsRoutes) {
      res.status(503).json({ status: "error", error: "The server is still starting. Try again in a moment." });
      return false;
    }
    return insightsRoutes.authorizeMember(req, res);
  };
  // The portal's own address, used for links in emails. Never taken from the caller.
  const portalBaseUrl = (req: express.Request): string => {
    if (process.env.APP_URL && /^https?:\/\//.test(process.env.APP_URL)) return process.env.APP_URL.replace(/\/+$/, "");
    const host = req.get("host") || "localhost:3000";
    const protocol = req.protocol === "https" || req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    return `${protocol}://${host}`;
  };
  const mayChangeClient = async (req: express.Request, res: express.Response, slug: unknown): Promise<boolean> => {
    if (!clientWriteCheck) {
      res.status(503).json({ status: "error", error: "The server is still starting. Try again in a moment." });
      return false;
    }
    return clientWriteCheck(req, res, typeof slug === "string" ? slug.trim() : "");
  };

  // API Endpoint 2: Fetch spreadsheet datasets currently cached in memory
  app.get("/api/sheet-data", async (req, res) => {
    const slug = (req.query.client_slug as string) || "";
    await ensureUnits(slug);
    const data = dataFor(slug);
    res.json({
      timestamp: new Date().toISOString(),
      payload: {
        client_slug: data.client_slug,
        target_class: data.target_class,
        attributes_matrix: data.attributes_matrix
      }
    });
  });

  // API Endpoint 3: Receive real-time sheet-data updates from the React Portal Workspace UI
  app.post("/api/sheet-data", async (req, res) => {
    const { client_slug, target_class, attributes_matrix, updated_row } = req.body;
    if (!(await mayChangeClient(req, res, client_slug))) return;

    // Media catalog pushed from the Media Resources tab ("Push to UE5")
    const mediaCatalog = req.body.media_catalog || req.body.media;
    if (mediaCatalog) {
      const mediaSlug = client_slug || "hyperion-vis";
      const unrealSessions = storeMediaCatalog(mediaSlug, mediaCatalog);
      if (!(attributes_matrix && Array.isArray(attributes_matrix))) {
        return res.json({
          success: true,
          total_items: clientsMedia[mediaSlug].items.length,
          unreal_sessions: unrealSessions,
          message: `Media catalog (${clientsMedia[mediaSlug].items.length} items) cached and pushed to Unreal Engine for client '${mediaSlug}'`,
        });
      }
    }
    
    if (attributes_matrix && Array.isArray(attributes_matrix)) {
      const slug = client_slug || "hyperion-vis";
      clientsData[slug] = {
        client_slug: slug,
        target_class: target_class || "ArchViz Real-Estate Portfolio",
        attributes_matrix
      };
      
      console.log(`[Full-Stack API] State synchronized for client '${slug}' - ${attributes_matrix.length} rows updated.`);
      
      // Persist to local disk so data survives container restarts/cold boots
      savePersistedClients(clientsData);

      // Real-time Push to all active WebSockets/Connected Plugin threads directly
      // How many Unreal apps of this project received it, so the portal can say so instead of assuming
      const unrealSessions = broadcastSync("update", slug, updated_row);

      return res.json({ success: true, unreal_sessions: unrealSessions, message: `Spreadsheet records successfully cached on backend server for client '${slug}'` });
    }
    
    return res.status(400).json({ error: "Invalid payload layout structure: missing 'attributes_matrix' array" });
  });

  // Media API 1: Receive a media catalog directly (same formats as media_catalog above)
  app.post("/api/media", async (req, res) => {
    if (!(await mayChangeClient(req, res, req.body.client_slug))) return;
    const slug = req.body.client_slug || "hyperion-vis";
    const catalog = req.body.media_catalog || req.body.media || req.body;
    const unrealSessions = storeMediaCatalog(slug, catalog);
    res.json({ success: true, total_items: clientsMedia[slug].items.length, unreal_sessions: unrealSessions });
  });

  // Media API 2: List media for Unreal (optional ?client_slug=...&category=project|services|properties)
  app.get("/api/media", (req, res) => {
    const slug = resolveMediaSlug(req.query.client_slug as string | undefined);
    const category = ((req.query.category as string) || "").toLowerCase() || undefined;
    res.json({ status: "ok", timestamp: new Date().toISOString(), payload: buildMediaPayload(slug, category) });
  });

  // Media API 3: Serve the image bytes (decodes stored data: URIs or proxies http(s) sources such as Google Drive)
  app.get("/api/media/:slug/:id/image", async (req, res) => {
    const item = clientsMedia[req.params.slug]?.items.find((m) => m.id === req.params.id);
    if (!item) {
      return res.status(404).json({ error: "Media resource not found" });
    }

    try {
      const src = item.url;
      if (src.startsWith("data:")) {
        const comma = src.indexOf(",");
        const header = src.substring(5, comma);
        const mime = header.split(";")[0] || "image/jpeg";
        const body = src.substring(comma + 1);
        const buffer = header.includes(";base64") ? Buffer.from(body, "base64") : Buffer.from(decodeURIComponent(body), "utf-8");
        res.setHeader("Content-Type", mime);
        res.setHeader("Cache-Control", "public, max-age=300");
        return res.send(buffer);
      }

      if (/^https?:\/\//i.test(src)) {
        // Only public https image addresses are fetched; see serverSafeFetch
        try {
          const image = await fetchPublicImage(upscaleDriveThumbnail(src));
          res.setHeader("Content-Type", image.contentType);
          res.setHeader("Cache-Control", "public, max-age=300");
          return res.send(image.buffer);
        } catch (fetchErr: any) {
          return res.status(fetchErr instanceof UnsafeUrlError ? 400 : 502).json({ error: fetchErr?.message || "Could not fetch image from source" });
        }
      }

      return res.status(415).json({ error: "Unsupported media URL format" });
    } catch (err: any) {
      console.error("[Media API] Image serve error:", err);
      return res.status(500).json({ error: err.message || "Failed to serve media image" });
    }
  });

  // API Endpoint 3b: Dedicated single property real-time update endpoint
  app.post("/api/update-property", async (req, res) => {
    const { client_slug, property_name, property_data } = req.body;
    if (!(await mayChangeClient(req, res, client_slug))) return;
    const slug = client_slug || "hyperion-vis";

    if (!clientsData[slug]) {
      clientsData[slug] = {
        client_slug: slug,
        target_class: "ArchViz Real-Estate Portfolio",
        attributes_matrix: []
      };
    }

    const matrix = clientsData[slug].attributes_matrix;
    const targetName = property_name || property_data?.Name || property_data?.name;
    
    const idx = matrix.findIndex((r: any) => 
      (r.Name && r.Name === targetName) || 
      (r.ActorName && r.ActorName === targetName) || 
      (r.PropID && r.PropID === targetName)
    );

    if (idx !== -1) {
      matrix[idx] = { ...matrix[idx], ...property_data };
    } else if (targetName) {
      matrix.push({ Name: targetName, ...property_data });
    }

    console.log(`[Full-Stack API] Property '${targetName}' updated live for client '${slug}'. Broadcasting update to Unreal Engine...`);
    savePersistedClients(clientsData);
    broadcastSync("update", slug, { property: targetName, data: property_data });

    res.json({
      success: true,
      message: `Property '${targetName}' updated and instantly pushed to Unreal Engine.`,
      payload: matrix
    });
  });

  // API Endpoint 4: Force manual re-sync broadcast to connected Unreal Engine clients
  app.post("/api/force-sync", async (req, res) => {
    const slug = (req.body.client_slug as string) || (req.query.client_slug as string) || "";
    if (!(await mayChangeClient(req, res, slug))) return;
    const data = dataFor(slug);
    
    console.log(`[Full-Stack API] Force re-sync requested for client '${slug}'. Broadcasting state to all active WebSockets...`);
    
    // Broadcast latest state to all active sockets connected for this client
    broadcastSync("update", slug);
    
    res.json({
      success: true,
      message: `Successfully triggered manual re-sync for client '${slug}'. Broadcast sent!`,
      payload: {
        client_slug: data.client_slug,
        target_class: data.target_class,
        attributes_matrix: data.attributes_matrix
      }
    });
  });

  // -------------------------------------------------------------
  // AUTOMATED ADMIN EMAIL NOTIFICATION DISPATCHER FOR BUGS
  // Sends notification email to admin (raed.sight@gmail.com) on bug report or update
  // -------------------------------------------------------------
  app.post("/api/notify-bug", async (req, res) => {
    try {
      const payload = req.body as BugNotificationPayload;
      if (!payload || !payload.client || !payload.bug || typeof payload.bug.id !== "string") {
        return res.status(400).json({ error: "Missing required 'client' or 'bug' payload object." });
      }
      // Only someone signed in who works on this client's portal can file or update its tickets
      if (!(await mayChangeClient(req, res, payload.client.id))) return;

      // The server decides who is emailed: the admin address (added by the notifier) and this client's moderators.
      // Recipients and links sent by the caller are ignored.
      payload.adminEmails = insightsRoutes ? await insightsRoutes.listModeratorEmails(String(payload.client.id).trim()) : [];
      payload.appUrl = portalBaseUrl(req);

      console.log(`[Bug Notification Endpoint] Action: ${payload.action} on Bug #${payload.bug.id} for client '${payload.client.id}' (+${payload.adminEmails.length} moderator address(es))`);

      const result = await sendBugNotificationEmail(payload);
      return res.json(result);
    } catch (err: any) {
      console.error("[Bug Notification Endpoint Error]", err);
      return res.status(500).json({ 
        success: false, 
        error: err.message || "Failed to dispatch bug notification email",
        timestamp: new Date().toISOString()
      });
    }
  });

  // Endpoint to send a test email (admin console). Goes to the admin address, plus one address the admin types.
  app.post("/api/notify-test-email", async (req, res) => {
    try {
      if (!(await mayAdminister(req, res))) return;
      const targetEmail = typeof req.body?.targetEmail === "string" ? req.body.targetEmail.trim() : "";
      if (targetEmail && !/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(targetEmail)) {
        return res.status(400).json({ error: "Enter one valid email address." });
      }
      const recipient = targetEmail || DEFAULT_ADMIN_EMAIL;
      const currentAppUrl = portalBaseUrl(req);

      const testPayload: BugNotificationPayload = {
        action: "created",
        client: {
          id: "hyperion-vis",
          name: "Hyperion Real Estate Test",
          company: "Hyperion Luxury Living",
        },
        bug: {
          id: `test-${Date.now().toString().slice(-4)}`,
          title: "Sample ArchViz Test Bug Notification",
          description: "This is a live test notification verifying that the automated bug email dispatcher is properly connected and functioning for Sight Portal.",
          severity: "High",
          status: "Open",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          activities: [
            {
              id: "act-test",
              timestamp: new Date().toISOString(),
              message: "System self-test executed by administrator.",
              user: "Sight Portal QA Automation",
            }
          ]
        },
        adminEmails: [recipient],
        appUrl: currentAppUrl
      };

      const result = await sendBugNotificationEmail(testPayload);
      return res.json({
        ...result,
        test: true,
        message: `Test email successfully dispatched to ${recipient}`,
      });
    } catch (err: any) {
      return res.status(500).json({ error: err.message || "Test email dispatch failed" });
    }
  });

  // Endpoint to fetch email audit history (admin console)
  app.get("/api/notify-audit-history", async (req, res) => {
    if (!(await mayAdminister(req, res))) return;
    return res.json({
      history: getEmailAuditHistory(),
      defaultAdminEmail: DEFAULT_ADMIN_EMAIL,
    });
  });

  // Endpoint to inspect notification configuration (admin console)
  app.get("/api/notify-config", async (req, res) => {
    if (!(await mayAdminister(req, res))) return;
    return res.json({
      adminEmail: DEFAULT_ADMIN_EMAIL,
      hasSmtp: Boolean(process.env.SMTP_HOST && process.env.SMTP_USER),
      hasResend: Boolean(process.env.RESEND_API_KEY),
      mode: process.env.SMTP_HOST ? "smtp" : (process.env.RESEND_API_KEY ? "resend" : "test/ethereal"),
    });
  });

  // -------------------------------------------------------------
  // GOOGLE DRIVE FULL-STACK API PROXY ENDPOINTS
  // Proxies client-side requests server-to-server to avoid browser CORS and iframe sandbox restrictions
  // -------------------------------------------------------------
  const ROOT_DRIVE_FOLDER_ID = "13fE2R_-qxOMlT2U7tY1NtK36xpwahMkg";

  // Helper to extract bearer token from request
  const getAuthToken = (req: express.Request): string | null => {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      return authHeader.slice(7).trim();
    }
    return null;
  };

  // Helper to parse Google Drive API error responses cleanly and detect disabled API
  const parseDriveApiError = (status: number, rawText: string) => {
    let parsed: any = null;
    try {
      parsed = typeof rawText === "string" ? JSON.parse(rawText) : rawText;
    } catch (e) {
      // raw text
    }

    const rawMsg = parsed?.error?.message || (typeof rawText === "string" ? rawText : "");
    const isServiceDisabled =
      status === 403 &&
      (rawMsg.includes("Google Drive API has not been used in project") ||
        rawMsg.includes("SERVICE_DISABLED") ||
        rawMsg.includes("accessNotConfigured") ||
        parsed?.error?.details?.some((d: any) => d.reason === "SERVICE_DISABLED" || d.metadata?.reason === "SERVICE_DISABLED"));

    // Extract project ID from error message or activation link if available
    let detectedProject = "gen-lang-client-0364468998";
    const projectMatch = rawMsg.match(/project[=\s/]+([0-9a-zA-Z\-_]+)/i);
    if (projectMatch && projectMatch[1]) {
      detectedProject = projectMatch[1];
    }

    let activationUrl = `https://console.developers.google.com/apis/api/drive.googleapis.com/overview?project=${detectedProject}`;

    if (parsed?.error?.details) {
      const detailObj = parsed.error.details.find((d: any) => d.metadata?.activationUrl || d.links?.some((l: any) => l.url));
      if (detailObj?.metadata?.activationUrl) {
        activationUrl = detailObj.metadata.activationUrl;
      } else if (detailObj?.links?.[0]?.url) {
        activationUrl = detailObj.links[0].url;
      }
    }

    if (activationUrl.includes("project=")) {
      const urlProj = activationUrl.split("project=")[1]?.split("&")[0];
      if (urlProj) detectedProject = urlProj;
    }

    if (!activationUrl && rawMsg) {
      const match = rawMsg.match(/https:\/\/console\.developers\.google\.com\/apis\/api\/drive\.googleapis\.com\/[^\s]+/);
      if (match) {
        activationUrl = match[0].replace(/[.,;]+$/, "");
      }
    }

    const cleanMessage = isServiceDisabled
      ? `Google Drive API is disabled in your Google Cloud project (${detectedProject}). Please enable it in the Google Cloud Console.`
      : (parsed?.error?.message || rawMsg || `Google Drive API error (${status})`);

    return {
      status,
      isServiceDisabled,
      activationUrl,
      message: cleanMessage,
      projectId: detectedProject,
    };
  };

  // Endpoint: Provision or locate client dedicated folder
  app.post("/api/drive/provision-folder", async (req, res) => {
    if (!(await mayUseDrive(req, res))) return;
    const token = getAuthToken(req);
    if (!token) {
      return res.status(401).json({ error: "Google OAuth access token missing from Authorization header" });
    }

    const { client } = req.body;
    if (!client) {
      return res.status(400).json({ error: "Missing client parameter in request body" });
    }

    const targetFolderName = `${client.company || client.name} (${client.id})`;

    try {
      // 1. Check if existing folder ID is valid
      if (client.driveFolderId) {
        try {
          const checkRes = await fetch(
            `https://www.googleapis.com/drive/v3/files/${client.driveFolderId}?fields=id,name,webViewLink,trashed`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (checkRes.ok) {
            const fileData = (await checkRes.json()) as any;
            if (!fileData.trashed) {
              return res.json({
                folderId: fileData.id,
                folderUrl: fileData.webViewLink || `https://drive.google.com/drive/folders/${fileData.id}`,
                folderName: fileData.name || targetFolderName,
              });
            }
          } else {
            const checkErrText = await checkRes.text();
            const errInfo = parseDriveApiError(checkRes.status, checkErrText);
            if (errInfo.isServiceDisabled) {
              return res.status(403).json({
                error: errInfo.message,
                isServiceDisabled: true,
                activationUrl: errInfo.activationUrl,
                projectId: errInfo.projectId,
              });
            }
          }
        } catch (checkErr) {
          console.warn("[Drive Proxy] Existing folder check notice:", checkErr);
        }
      }

      // 2. Query shared root folder
      const query = encodeURIComponent(
        `'${ROOT_DRIVE_FOLDER_ID}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
      );
      const listRes = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${query}&fields=files(id,name,webViewLink)&pageSize=100`,
        { headers: { Authorization: `Bearer ${token}` } }
      );

      if (listRes.ok) {
        const listData = (await listRes.json()) as any;
        const existingFolder = (listData.files || []).find(
          (f: any) =>
            f.name.toLowerCase() === targetFolderName.toLowerCase() ||
            f.name.toLowerCase().includes(`(${client.id.toLowerCase()})`) ||
            (client.driveFolderId && f.id === client.driveFolderId)
        );

        if (existingFolder) {
          return res.json({
            folderId: existingFolder.id,
            folderUrl: existingFolder.webViewLink || `https://drive.google.com/drive/folders/${existingFolder.id}`,
            folderName: existingFolder.name,
          });
        }
      } else {
        const listErrText = await listRes.text();
        const errInfo = parseDriveApiError(listRes.status, listErrText);
        if (errInfo.isServiceDisabled) {
          return res.status(403).json({
            error: errInfo.message,
            isServiceDisabled: true,
            activationUrl: errInfo.activationUrl,
            projectId: errInfo.projectId,
          });
        }
      }

      // 3. Create dedicated folder inside root directory (with fallback to user root Drive)
      let createRes = await fetch("https://www.googleapis.com/drive/v3/files?fields=id,name,webViewLink", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: targetFolderName,
          mimeType: "application/vnd.google-apps.folder",
          parents: [ROOT_DRIVE_FOLDER_ID],
          description: `Dedicated media repository for client ${client.name} (${client.company})`,
        }),
      });

      if (!createRes.ok && (createRes.status === 404 || createRes.status === 403)) {
        console.info("[Drive Proxy] Root shared folder not accessible, fallback to user's Drive root...");
        createRes = await fetch("https://www.googleapis.com/drive/v3/files?fields=id,name,webViewLink", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            name: targetFolderName,
            mimeType: "application/vnd.google-apps.folder",
            description: `SightPortal dedicated media repository for client ${client.name} (${client.company})`,
          }),
        });
      }

      if (!createRes.ok) {
        const errText = await createRes.text();
        const errInfo = parseDriveApiError(createRes.status, errText);
        return res.status(createRes.status).json({
          error: errInfo.message,
          isServiceDisabled: errInfo.isServiceDisabled,
          activationUrl: errInfo.activationUrl,
          projectId: errInfo.projectId,
        });
      }

      const newFolder = (await createRes.json()) as any;
      return res.json({
        folderId: newFolder.id,
        folderUrl: newFolder.webViewLink || `https://drive.google.com/drive/folders/${newFolder.id}`,
        folderName: newFolder.name,
      });
    } catch (err: any) {
      console.error("[Drive Proxy Provision Error]", err);
      return res.status(500).json({ error: err.message || "Internal server error provisioning Google Drive folder" });
    }
  });

  // Endpoint: Upload file directly to Google Drive
  app.post("/api/drive/upload", async (req, res) => {
    if (!(await mayUseDrive(req, res))) return;
    const token = getAuthToken(req);
    if (!token) {
      return res.status(401).json({ error: "Google OAuth access token missing from Authorization header" });
    }

    const { fileName, mimeType, dataUrl, base64Data, url, folderId, description } = req.body;

    if (!fileName) {
      return res.status(400).json({ error: "Missing required 'fileName'" });
    }

    try {
      let fileBuffer: Buffer | null = null;
      let effectiveMime = mimeType || "image/jpeg";

      if (base64Data) {
        fileBuffer = Buffer.from(base64Data, "base64");
      } else if (dataUrl && dataUrl.startsWith("data:")) {
        const commaIdx = dataUrl.indexOf(",");
        if (commaIdx !== -1) {
          const header = dataUrl.substring(0, commaIdx);
          const mimeMatch = header.match(/:(.*?);/);
          if (mimeMatch) effectiveMime = mimeMatch[1];
          fileBuffer = Buffer.from(dataUrl.substring(commaIdx + 1), "base64");
        }
      } else if (url && (url.startsWith("http://") || url.startsWith("https://"))) {
        // Only public https image addresses are fetched; see serverSafeFetch
        try {
          const image = await fetchPublicImage(url);
          fileBuffer = image.buffer;
          effectiveMime = image.contentType;
        } catch (fetchErr: any) {
          return res.status(400).json({ error: `Could not fetch remote media from URL: ${fetchErr?.message || "fetch failed"}` });
        }
      }

      if (!fileBuffer || fileBuffer.length === 0) {
        return res.status(400).json({ error: "No valid image payload provided (base64Data, dataUrl, or URL required)" });
      }

      const parentFolder = folderId || ROOT_DRIVE_FOLDER_ID;
      const metadata = {
        name: fileName,
        parents: [parentFolder],
        description: description || "Uploaded via Client Portal Media Center",
      };

      const boundary = `-------SightPortalUpload_${Date.now()}`;
      const delimiter = `\r\n--${boundary}\r\n`;
      const closeDelimiter = `\r\n--${boundary}--`;

      const metadataPart = Buffer.from(
        delimiter + "Content-Type: application/json; charset=UTF-8\r\n\r\n" + JSON.stringify(metadata) + "\r\n"
      );
      const fileHeader = Buffer.from(delimiter + `Content-Type: ${effectiveMime}\r\n\r\n`);
      const closing = Buffer.from(closeDelimiter);

      const multipartBody = Buffer.concat([metadataPart, fileHeader, fileBuffer, closing]);

      const driveRes = await fetch(
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink,thumbnailLink,webContentLink",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": `multipart/related; boundary=${boundary}`,
            "Content-Length": String(multipartBody.length),
          },
          body: multipartBody,
        }
      );

      if (!driveRes.ok) {
        const errText = await driveRes.text();
        const errInfo = parseDriveApiError(driveRes.status, errText);
        console.error(`[Drive Proxy Upload Failed] HTTP ${driveRes.status}:`, errInfo.message);
        return res.status(driveRes.status).json({
          error: errInfo.message,
          isServiceDisabled: errInfo.isServiceDisabled,
          activationUrl: errInfo.activationUrl,
          projectId: errInfo.projectId,
        });
      }

      const data = (await driveRes.json()) as any;
      return res.json({
        fileId: data.id,
        webViewLink: data.webViewLink,
        thumbnailLink: data.thumbnailLink,
        webContentLink: data.webContentLink,
      });
    } catch (err: any) {
      console.error("[Drive Proxy Upload Error]", err);
      return res.status(500).json({ error: err.message || "Failed to upload file to Google Drive" });
    }
  });

  // Endpoint: Query folder files
  app.get("/api/drive/files", async (req, res) => {
    if (!(await mayUseDrive(req, res))) return;
    const token = getAuthToken(req);
    if (!token) {
      return res.status(401).json({ error: "Google OAuth access token missing from Authorization header" });
    }

    const folderId = req.query.folderId as string;
    if (!folderId) {
      return res.status(400).json({ error: "Missing required 'folderId' parameter" });
    }

    try {
      const query = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
      const listRes = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${query}&fields=files(id,name,mimeType,webViewLink,thumbnailLink,size,createdTime)&orderBy=createdTime desc&pageSize=100`,
        { headers: { Authorization: `Bearer ${token}` } }
      );

      if (!listRes.ok) {
        const errText = await listRes.text();
        const errInfo = parseDriveApiError(listRes.status, errText);
        return res.status(listRes.status).json({
          error: errInfo.message,
          isServiceDisabled: errInfo.isServiceDisabled,
          activationUrl: errInfo.activationUrl,
          projectId: errInfo.projectId,
        });
      }

      const data = (await listRes.json()) as any;
      return res.json({ files: data.files || [] });
    } catch (err: any) {
      console.error("[Drive Proxy Files Error]", err);
      return res.status(500).json({ error: err.message || "Failed to list Google Drive files" });
    }
  });

  // Endpoint: Grant folder permissions to client email
  app.post("/api/drive/share-folder", async (req, res) => {
    if (!(await mayUseDrive(req, res))) return;
    const token = getAuthToken(req);
    if (!token) {
      return res.status(401).json({ error: "Google OAuth access token missing from Authorization header" });
    }

    const { folderId, clientEmail, role } = req.body;
    if (!folderId || !clientEmail) {
      return res.status(400).json({ error: "Missing required 'folderId' or 'clientEmail'" });
    }

    try {
      const shareRes = await fetch(`https://www.googleapis.com/drive/v3/files/${folderId}/permissions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          role: role || "reader",
          type: "user",
          emailAddress: clientEmail,
        }),
      });

      if (!shareRes.ok) {
        const errText = await shareRes.text();
        console.warn(`[Drive Proxy Share Notice] HTTP ${shareRes.status}:`, errText);
        return res.status(shareRes.status).json({ error: errText });
      }

      return res.json({ success: true });
    } catch (err: any) {
      console.warn("[Drive Proxy Share Error]", err);
      return res.status(500).json({ error: err.message || "Failed to share Google Drive folder" });
    }
  });

  // Attach Vite development server or production static distribution layer
  // Buyer shortlists (QR handoff), leads and usage analytics from the Unreal app. Registered before the
  // page fallback below so /s/<id> and the new /api routes are not answered with the portal page.
  const insights = await registerInsightsRoutes(app, {
    isKnownClient: () => true,
    // A reservation from the Unreal app: the unit becomes Booked in what the server holds, and every connected
    // Unreal app of the project is told at once
    reserveUnit: async (slug, unitName, loadRows) => {
      if (!clientsData[slug]?.attributes_matrix?.length) {
        const rows = await loadRows();
        if (rows?.length) clientsData[slug] = { client_slug: slug, target_class: "ArchViz Real-Estate Portfolio", attributes_matrix: rows };
      }
      const row = clientsData[slug]?.attributes_matrix?.find((r: any) => isUnitRow(r, unitName));
      if (!row) return "unknown";
      if (String(row.Availability || "").trim().toLowerCase() !== "available") return "taken";
      row.Availability = RESERVED_STATUS;
      savePersistedClients(clientsData);
      broadcastSync("update", slug, { property: unitName, data: { Availability: RESERVED_STATUS } });
      return { ...row };
    },
  });
  clientWriteCheck = insights.authorizeWrite;
  insightsRoutes = insights;

  // Owner-only software upgrade, patch & DLC controller routes (Cloudflare R2 + local fallback)
  await registerUpdateRoutes(app, {
    authorizeOwner: insights.authorizeOwner,
    portalBaseUrl,
    notifyClientUpdate: (clientSlug, payload) => {
      const msg = JSON.stringify({ event: "update_available", timestamp: new Date().toISOString(), client_slug: clientSlug, payload });
      let count = 0;
      wss.clients.forEach((client: any) => {
        if (client.readyState === WebSocket.OPEN && socketIsFor(client, clientSlug)) {
          client.send(msg);
          count++;
        }
      });
      return count;
    },
  });

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const liveUrl = process.env.APP_URL || `http://localhost:3000`;
  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`[SightPortal Server] Live Access URL: ${liveUrl}`);
    console.log(`[SightPortal Server] Internal container binding active on http://0.0.0.0:${PORT}`);
    console.log(`[WebSocket Server] Socket handshaking available via ws://localhost:${PORT}/ws/:client_slug`);
  });

  // Setup WebSocket Server bound to the express platform wrapper with strict route path matching to prevent conflict with Vite Dev Sockets
  // Configure handleProtocols to dynamically echo requested subprotocols (like 'ws'), making handshake highly compatible with Unreal Engine's native WebSocket module
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => {
      if (protocols && protocols.size > 0) {
        return Array.from(protocols)[0];
      }
      return false;
    }
  });

  server.on("upgrade", (request, sckt, head) => {
    try {
      const rawUrl = request.url || "";
      // Strip query parameters to match paths simply, or use full URL parser
      const urlObj = new URL(rawUrl, "http://localhost");
      const pathname = urlObj.pathname;
      console.log(`[WebSocket Upgrade] Received upgrade request at path: "${pathname}" (full: "${rawUrl}")`);

      // Match paths like /ws, /ws/, /ws/<client_slug>, /ws/<client_slug>/
      const wsPathPattern = /^\/ws(?:\/([^\/]+))?\/?$/;
      const match = pathname.match(wsPathPattern);

      if (match) {
        // extract client_slug from path, e.g. /ws/neon-nebula -> "neon-nebula"
        // or extract from query param `client` or `client_slug`, e.g. /ws?client=neon-nebula
        let client_slug = match[1] || urlObj.searchParams.get("client") || urlObj.searchParams.get("client_slug") || "";
        
        console.log(`[WebSocket Upgrade] Upgrade handshake routing to client_slug: "${client_slug}"`);

        wss.handleUpgrade(request, sckt, head, (ws: any) => {
          ws.client_slug = client_slug; // Attach the client_slug metadata to this connection
          wss.emit("connection", ws, request);
        });
      } else {
        console.log(`[WebSocket Upgrade] Ignored upgrade path "${pathname}"`);
      }
    } catch (e) {
      console.error("[WebSocket Upgrade Error]", e);
    }
  });

  // Sends a project's units and gallery to one connected Unreal app
  const sendInit = async (ws: any, slug: string) => {
    await ensureUnits(slug);
    if (ws.readyState !== WebSocket.OPEN || ws.client_slug !== slug) return;
    const data = dataFor(slug);
    ws.send(JSON.stringify({
      event: "init",
      timestamp: new Date().toISOString(),
      payload: {
        client_slug: data.client_slug,
        target_class: data.target_class,
        attributes_matrix: data.attributes_matrix
      }
    }));
    // The gallery media catalog too, so Unreal can load images even if plain HTTP is gated
    const mediaSlug = resolveMediaSlug(slug);
    if (clientsMedia[mediaSlug]?.items?.length) {
      ws.send(JSON.stringify({ event: "media", reason: "init", timestamp: new Date().toISOString(), payload: buildMediaPayload(mediaSlug) }));
    }
  };

  wss.on("connection", (ws: any) => {
    ws.client_slug = ws.client_slug || "";
    console.log(`[WebSocket connection] Direct Unreal Plugin client linked successfully for client: '${ws.client_slug}'.`);

    // An app that connected with its project in the address gets that project's data at once. One that
    // connected without it says which project it is with a "hello" message, below.
    if (ws.client_slug) void sendInit(ws, ws.client_slug).catch((e) => console.error("[WebSocket] Could not send the first data:", e));

    ws.on("message", (rawMsg: any) => {
      try {
        const msgStr = rawMsg.toString();
        if (msgStr === "ping") {
          ws.send("pong");
          return;
        }

        const msgObj = JSON.parse(msgStr);
        if (msgObj && msgObj.event === "ping") {
          ws.send(JSON.stringify({ event: "pong" }));
          return;
        }
        // The app names its project: from now on it receives that project's pushes and reservations
        if (msgObj && msgObj.event === "hello" && typeof msgObj.client_slug === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(msgObj.client_slug)) {
          if (ws.client_slug !== msgObj.client_slug) {
            ws.client_slug = msgObj.client_slug;
            console.log(`[WebSocket] App announced project '${ws.client_slug}'.`);
            void sendInit(ws, ws.client_slug).catch((e) => console.error("[WebSocket] Could not send the first data:", e));
          }
          return;
        }
        console.log(`[WebSocket Received - ${ws.client_slug}] Got socket event:`, msgObj?.event);
      } catch (err) {
        // Fallback for simple message formats
      }
    });

    ws.on("close", () => {
      console.log(`[WebSocket disconnection] Plugin client link terminated for client: '${ws.client_slug}'.`);
    });

    ws.on("error", (err: any) => {
      console.error(`[WebSocket error - ${ws.client_slug}]`, err);
    });
  });
}

startServer();
