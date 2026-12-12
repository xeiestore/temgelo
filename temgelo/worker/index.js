/**
 * Cloudflare Worker – Tem Gelo?
 *
 * Pure D1 storage (sellers, sessions, reports, password_reset_requests, site_meta, catalog_cache).
 *
 * Routes (unchanged contract):
 *   POST /publish
 *   POST /auth/register | /auth/login | /auth/logout | /auth/password-reset-request
 *   GET|PATCH|DELETE /seller/me   (+ POST /seller/delete)
 *   GET|POST|PATCH /admin/sellers
 *   POST /admin/moderate | /admin/republish
 *   POST /admin/upload-image
 *   POST /admin/texts  (legacy publish texts)
 *   POST /report | GET /admin/reports | POST /admin/reports/resolve
 *   GET /admin/password-reset-requests | POST /admin/password-reset-requests/resolve
 *   POST /ad-request | GET /admin/ad-requests | …
 *   GET  /catalog          ← single-row D1 catalog_cache (strategy A)
 *
 * Bindings: DB (D1)
 * Secrets: ADMIN_PASSWORD, CLOUDINARY_*
 */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
};

function respond(body, status = 200) {
  const isString = typeof body === "string";
  return new Response(isString ? body : JSON.stringify(body), {
    status,
    headers: {
      ...CORS,
      "Content-Type": isString ? "text/plain; charset=utf-8" : "application/json"
    }
  });
}

function jsonError(msg, status) {
  return respond({ error: msg }, status);
}

/** Normalize Angolan number: digits only, ensure starts with 244 (contact only, not login) */
function normalizePhone(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (!d) return "";
  if (d.startsWith("0") && d.length === 10) d = "244" + d.slice(1);
  if (d.length === 9) d = "244" + d;
  return d;
}

function normalizeWhatsApp(raw) {
  return normalizePhone(raw);
}

function isValidWhatsApp(d) {
  if (!d) return true;
  return /^2449\d{8}$/.test(d);
}

function isValidPhone(d) {
  if (!d) return true;
  return /^244\d{9}$/.test(d);
}

function normalizeUsername(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");
}

function isValidUsername(u) {
  return /^[a-z0-9_]{3,24}$/.test(u);
}

function normalizeEmail(raw) {
  return String(raw || "").trim().toLowerCase();
}

function isValidEmail(e) {
  if (!e) return true;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
}

function randomId(prefix = "s") {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return (
    prefix +
    Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
  );
}

function randomToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hashPassword(password, saltB64) {
  const enc = new TextEncoder();
  let salt;
  if (saltB64) {
    salt = Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0));
  } else {
    salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
  }
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    key,
    256
  );
  const hash = btoa(String.fromCharCode(...new Uint8Array(bits)));
  const saltOut = btoa(String.fromCharCode(...salt));
  return { hash, salt: saltOut };
}

async function verifyPassword(password, storedHash, saltB64) {
  const { hash } = await hashPassword(password, saltB64);
  return hash === storedHash;
}

async function signCloudinary(paramsToSign, apiSecret) {
  const data = new TextEncoder().encode(paramsToSign + apiSecret);
  const digest = await crypto.subtle.digest("SHA-1", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/* ------------------------------------------------------------------ */
/*  D1 helpers – seller object stays camelCase in JS                   */
/* ------------------------------------------------------------------ */

function rowToSeller(row) {
  if (!row) return null;
  let payments = {};
  let packages = [];
  try {
    payments = row.payments ? JSON.parse(row.payments) : {};
  } catch (_) {}
  try {
    packages = row.packages ? JSON.parse(row.packages) : [];
  } catch (_) {}
  return {
    id: row.id,
    username: row.username,
    email: row.email || "",
    passwordHash: row.password_hash,
    passwordSalt: row.password_salt,
    name: row.name,
    lat: row.lat,
    lng: row.lng,
    neighborhood: row.neighborhood || "",
    notes: row.notes || "",
    whatsapp: row.whatsapp || "",
    phone: row.phone || "",
    payments,
    price: row.price != null ? String(row.price) : "",
    packages,
    freeze: row.freeze || "muito_congelado",
    buckets: Number(row.buckets) || 0,
    unit: row.unit === "kg" ? "kg" : "baldes",
    available: !!row.available,
    status: row.status || "approved",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    managedByAdmin: !!row.managed_by_admin
  };
}

function sellerToBind(s) {
  return [
    s.id,
    s.username,
    s.email || null,
    s.passwordHash,
    s.passwordSalt,
    s.name,
    s.lat != null ? s.lat : null,
    s.lng != null ? s.lng : null,
    s.neighborhood || null,
    s.notes || null,
    s.whatsapp || null,
    s.phone || null,
    JSON.stringify(s.payments || {}),
    s.price !== "" && s.price != null ? Number(s.price) || null : null,
    JSON.stringify(s.packages || []),
    s.freeze || "muito_congelado",
    Number(s.buckets) || 0,
    s.unit === "kg" ? "kg" : "baldes",
    s.available ? 1 : 0,
    s.status || "approved",
    s.createdAt,
    s.updatedAt
  ];
}

async function loadSeller(env, id) {
  const row = await env.DB.prepare("SELECT * FROM sellers WHERE id = ?")
    .bind(id)
    .first();
  return rowToSeller(row);
}

async function saveSeller(env, seller) {
  const b = sellerToBind(seller);
  await env.DB.prepare(
    `INSERT OR REPLACE INTO sellers (
      id, username, email, password_hash, password_salt, name,
      lat, lng, neighborhood, notes, whatsapp, phone,
      payments, price, packages, freeze, buckets, unit, available,
      status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(...b)
    .run();
}

async function deleteSeller(env, id) {
  // sessions cascade via FK; username/email uniqueness free automatically
  await env.DB.prepare("DELETE FROM sellers WHERE id = ?").bind(id).run();
}

async function findSellerIdByLogin(env, identifier) {
  const row = await env.DB.prepare(
    `SELECT id FROM sellers
     WHERE username = ? OR (email IS NOT NULL AND email = ?)`
  )
    .bind(identifier, identifier)
    .first();
  return row ? row.id : null;
}

async function usernameTaken(env, username, exceptId) {
  const row = await env.DB.prepare(
    "SELECT id FROM sellers WHERE username = ?"
  )
    .bind(username)
    .first();
  if (!row) return false;
  return exceptId ? row.id !== exceptId : true;
}

async function emailTaken(env, email, exceptId) {
  if (!email) return false;
  const row = await env.DB.prepare(
    "SELECT id FROM sellers WHERE email = ?"
  )
    .bind(email)
    .first();
  if (!row) return false;
  return exceptId ? row.id !== exceptId : true;
}

async function listAllSellers(env) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM sellers ORDER BY created_at DESC"
  ).all();
  return (results || []).map(rowToSeller);
}

async function listVisibleSellers(env) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM sellers WHERE status != 'banned' ORDER BY updated_at DESC"
  ).all();
  return (results || []).map(rowToSeller);
}

/* sessions */

async function createSession(env, token, sellerId, expMs) {
  await env.DB.prepare(
    "INSERT OR REPLACE INTO sessions (token, seller_id, exp) VALUES (?, ?, ?)"
  )
    .bind(token, sellerId, expMs)
    .run();
}

async function deleteSession(env, token) {
  await env.DB.prepare("DELETE FROM sessions WHERE token = ?")
    .bind(token)
    .run();
}

/** Invalidate all sessions for a seller (e.g. after password reset). */
async function deleteSessionsForSeller(env, sellerId) {
  if (!sellerId) return;
  await env.DB.prepare("DELETE FROM sessions WHERE seller_id = ?")
    .bind(sellerId)
    .run();
}

async function getSession(env, request) {
  const auth = request.headers.get("Authorization") || "";
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const token = m[1].trim();
  const row = await env.DB.prepare(
    "SELECT token, seller_id, exp FROM sessions WHERE token = ?"
  )
    .bind(token)
    .first();
  if (!row) return null;
  if (!row.exp || row.exp < Date.now()) {
    await deleteSession(env, token);
    return null;
  }
  const seller = await loadSeller(env, row.seller_id);
  if (!seller || seller.status === "banned") return null;
  return { token, seller };
}

/* site meta */

async function loadSiteTexts(env) {
  const row = await env.DB.prepare(
    "SELECT value FROM site_meta WHERE key = 'texts'"
  ).first();
  if (!row) return {};
  try {
    const parsed = JSON.parse(row.value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    return {};
  }
}

async function saveSiteTexts(env, texts) {
  await env.DB.prepare(
    "INSERT OR REPLACE INTO site_meta (key, value) VALUES ('texts', ?)"
  )
    .bind(JSON.stringify(texts || {}))
    .run();
}

async function loadSiteImages(env) {
  const row = await env.DB.prepare(
    "SELECT value FROM site_meta WHERE key = 'images'"
  ).first();
  if (!row) return {};
  try {
    const parsed = JSON.parse(row.value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    return {};
  }
}

async function saveSiteImages(env, images) {
  await env.DB.prepare(
    "INSERT OR REPLACE INTO site_meta (key, value) VALUES ('images', ?)"
  )
    .bind(JSON.stringify(images || {}))
    .run();
}

/* catalog_cache (strategy A) */

async function setCatalogCache(env, catalog) {
  const payload = JSON.stringify(catalog);
  const updatedAt = catalog.updatedAt || new Date().toISOString();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO catalog_cache (id, payload, updated_at) VALUES (1, ?, ?)"
  )
    .bind(payload, updatedAt)
    .run();
}

async function getCatalogCache(env) {
  const row = await env.DB.prepare(
    "SELECT payload FROM catalog_cache WHERE id = 1"
  ).first();
  if (!row) return null;
  try {
    return JSON.parse(row.payload);
  } catch (_) {
    return null;
  }
}

/* reports & ad_requests */

async function saveReport(env, report) {
  await env.DB.prepare(
    `INSERT OR REPLACE INTO reports (id, message, seller_id, status, created_at, resolved_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(
      report.id,
      report.message || null,
      report.sellerId || null,
      report.status || "open",
      report.createdAt,
      report.resolvedAt || null
    )
    .run();
}

async function listReports(env) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM reports ORDER BY created_at DESC"
  ).all();
  return (results || []).map((r) => ({
    id: r.id,
    message: r.message,
    sellerId: r.seller_id,
    status: r.status,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at
  }));
}

async function loadReport(env, id) {
  const r = await env.DB.prepare("SELECT * FROM reports WHERE id = ?")
    .bind(id)
    .first();
  if (!r) return null;
  return {
    id: r.id,
    message: r.message,
    sellerId: r.seller_id,
    status: r.status,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at
  };
}

async function deleteReport(env, id) {
  await env.DB.prepare("DELETE FROM reports WHERE id = ?").bind(id).run();
}

/* password_reset_requests */

async function savePasswordResetRequest(env, req) {
  await env.DB.prepare(
    `INSERT OR REPLACE INTO password_reset_requests
      (id, username, seller_id, contact, message, status, created_at, resolved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      req.id,
      req.username,
      req.sellerId || null,
      req.contact || null,
      req.message || null,
      req.status || "open",
      req.createdAt,
      req.resolvedAt || null
    )
    .run();
}

async function listPasswordResetRequests(env) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM password_reset_requests ORDER BY created_at DESC LIMIT 200"
  ).all();
  return (results || []).map((r) => ({
    id: r.id,
    username: r.username,
    sellerId: r.seller_id,
    contact: r.contact,
    message: r.message || "",
    status: r.status,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at
  }));
}

async function loadPasswordResetRequest(env, id) {
  const r = await env.DB.prepare(
    "SELECT * FROM password_reset_requests WHERE id = ?"
  )
    .bind(id)
    .first();
  if (!r) return null;
  return {
    id: r.id,
    username: r.username,
    sellerId: r.seller_id,
    contact: r.contact,
    message: r.message || "",
    status: r.status,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at
  };
}

async function deletePasswordResetRequest(env, id) {
  await env.DB.prepare("DELETE FROM password_reset_requests WHERE id = ?")
    .bind(id)
    .run();
}

async function saveAdRequest(env, req) {
  await env.DB.prepare(
    `INSERT OR REPLACE INTO ad_requests (id, payload, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(
      req.id,
      JSON.stringify(req),
      req.status || "open",
      req.createdAt,
      req.updatedAt || null
    )
    .run();
}

async function listAdRequests(env) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM ad_requests ORDER BY created_at DESC LIMIT 500"
  ).all();
  return (results || []).map((r) => {
    try {
      return JSON.parse(r.payload);
    } catch (_) {
      return { id: r.id, status: r.status, createdAt: r.created_at };
    }
  });
}

async function loadAdRequest(env, id) {
  const r = await env.DB.prepare("SELECT * FROM ad_requests WHERE id = ?")
    .bind(id)
    .first();
  if (!r) return null;
  try {
    return JSON.parse(r.payload);
  } catch (_) {
    return { id: r.id, status: r.status, createdAt: r.created_at };
  }
}

async function deleteAdRequest(env, id) {
  await env.DB.prepare("DELETE FROM ad_requests WHERE id = ?")
    .bind(id)
    .run();
}

/* ------------------------------------------------------------------ */
/*  Catalog rebuild + Cloudinary                                       */
/* ------------------------------------------------------------------ */

function normalizePayments(raw) {
  const p = raw && typeof raw === "object" ? raw : {};
  return {
    numerario: !!p.numerario,
    multicaixa: !!p.multicaixa,
    unitel: !!p.unitel,
    other: String(p.other || "").trim().slice(0, 80)
  };
}

function normalizePackages(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const row of list) {
    if (!row || typeof row !== "object") continue;
    const amount = parseFloat(row.amount);
    const price = String(row.price ?? "").trim();
    if (!(amount > 0) || !price) continue;
    out.push({
      amount,
      unit: row.unit === "kg" ? "kg" : "baldes",
      price
    });
    if (out.length >= 12) break;
  }
  return out;
}

function publicSeller(s) {
  return {
    id: s.id,
    name: s.name,
    lat: s.lat,
    lng: s.lng,
    available: !!s.available,
    buckets: Number(s.buckets) || 0,
    unit: s.unit === "kg" ? "kg" : "baldes",
    packages: normalizePackages(s.packages),
    freeze: s.freeze || "muito_congelado",
    price: s.price || "",
    whatsapp: s.whatsapp || "",
    phone: s.phone || "",
    payments: normalizePayments(s.payments),
    neighborhood: s.neighborhood || "",
    notes: s.notes || "",
    updatedAt: s.updatedAt
  };
}

async function uploadCatalog(env, catalog) {
  // Primary: D1 catalog_cache (strategy A)
  await setCatalogCache(env, catalog);

  // Cloudinary backup (unchanged behaviour)
  if (
    !env.CLOUDINARY_CLOUD_NAME ||
    !env.CLOUDINARY_API_KEY ||
    !env.CLOUDINARY_API_SECRET
  ) {
    return;
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const publicId = "gelo/catalog";
  const paramsToSign = `invalidate=true&overwrite=true&public_id=${publicId}&timestamp=${timestamp}`;
  const signature = await signCloudinary(paramsToSign, env.CLOUDINARY_API_SECRET);

  const form = new FormData();
  form.append(
    "file",
    new Blob([JSON.stringify(catalog)], { type: "application/json" }),
    "catalog.json"
  );
  form.append("api_key", env.CLOUDINARY_API_KEY);
  form.append("timestamp", String(timestamp));
  form.append("signature", signature);
  form.append("public_id", publicId);
  form.append("overwrite", "true");
  form.append("invalidate", "true");
  form.append("resource_type", "raw");

  const cloudRes = await fetch(
    `https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/raw/upload`,
    { method: "POST", body: form }
  );
  if (!cloudRes.ok) {
    const errText = await cloudRes.text();
    console.error("Cloudinary: " + errText.slice(0, 300));
  }
}

async function rebuildPublicCatalog(env) {
  const sellersRaw = await listVisibleSellers(env);
  const sellers = sellersRaw.map(publicSeller);
  const texts = await loadSiteTexts(env);
  const images = await loadSiteImages(env);
  const catalog = {
    updatedAt: new Date().toISOString(),
    sellers,
    texts,
    images
  };
  await uploadCatalog(env, catalog);
  return catalog;
}

/* ------------------------------------------------------------------ */
/*  Main fetch                                                         */
/* ------------------------------------------------------------------ */

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      // ---- Publish (admin) ----
      if (request.method === "POST" && path.endsWith("/publish")) {
        const body = await request.json();
        if (body.password !== env.ADMIN_PASSWORD) return respond("Unauthorized", 401);
        const catalog = body.catalog;
        if (!catalog || typeof catalog !== "object") {
          return respond("Invalid catalog", 400);
        }

        if (catalog.texts && typeof catalog.texts === "object") {
          await saveSiteTexts(env, catalog.texts);
        }
        if (catalog.images && typeof catalog.images === "object") {
          await saveSiteImages(env, catalog.images);
        }

        const existing = await listAllSellers(env);
        if (existing.length > 0) {
          const rebuilt = await rebuildPublicCatalog(env);
          return respond({
            ok: true,
            count: rebuilt.sellers.length,
            source: "accounts"
          });
        }

        if (!Array.isArray(catalog.sellers)) {
          return respond("Invalid catalog", 400);
        }
        const texts = await loadSiteTexts(env);
        const finalCatalog = {
          updatedAt: catalog.updatedAt || new Date().toISOString(),
          sellers: catalog.sellers,
          texts: Object.keys(texts).length ? texts : catalog.texts || {},
          images: (await loadSiteImages(env)) || catalog.images || {}
        };
        await uploadCatalog(env, finalCatalog);
        return respond({
          ok: true,
          count: finalCatalog.sellers.length,
          source: "payload"
        });
      }

      // ---- Register ----
      if (request.method === "POST" && path.endsWith("/auth/register")) {
        const body = await request.json();
        const username = normalizeUsername(body.username);
        const email = normalizeEmail(body.email);
        const password = String(body.password || "");
        const name = String(body.name || "").trim();
        const lat = parseFloat(body.lat);
        const lng = parseFloat(body.lng);
        const whatsapp = normalizeWhatsApp(body.whatsapp);
        const phone = normalizePhone(body.phone);

        if (!isValidUsername(username)) {
          return jsonError(
            "Nome de utilizador inválido (3–24 caracteres: letras, números ou _).",
            400
          );
        }
        if (!isValidEmail(email)) {
          return jsonError("Email inválido.", 400);
        }
        if (password.length < 6) {
          return jsonError("Palavra-passe deve ter pelo menos 6 caracteres.", 400);
        }
        if (!name || isNaN(lat) || isNaN(lng)) {
          return jsonError("Nome, latitude e longitude são obrigatórios.", 400);
        }
        if (!isValidWhatsApp(whatsapp)) {
          return jsonError("WhatsApp inválido. Use 2449… ou deixe vazio.", 400);
        }
        if (!isValidPhone(phone)) {
          return jsonError("Telefone inválido. Use 244… ou deixe vazio.", 400);
        }

        if (await usernameTaken(env, username)) {
          return jsonError("Este nome de utilizador já está em uso.", 409);
        }
        if (await emailTaken(env, email)) {
          return jsonError("Este email já está em uso.", 409);
        }

        const { hash, salt } = await hashPassword(password);
        const id = randomId("s");
        const now = new Date().toISOString();
        const seller = {
          id,
          username,
          email: email || "",
          whatsapp: whatsapp || "",
          phone: phone || "",
          payments: normalizePayments(body.payments),
          passwordHash: hash,
          passwordSalt: salt,
          name,
          lat,
          lng,
          neighborhood: String(body.neighborhood || "").trim(),
          price: String(body.price || "").trim(),
          freeze: body.freeze || "muito_congelado",
          buckets: Math.max(0, parseFloat(body.buckets) || 0),
          unit: body.unit === "kg" ? "kg" : "baldes",
          packages: normalizePackages(body.packages),
          available: !!body.available,
          notes: String(body.notes || "").trim(),
          status: "approved",
          createdAt: now,
          updatedAt: now
        };

        await saveSeller(env, seller);
        try {
          await rebuildPublicCatalog(env);
        } catch (e) {
          console.error("catalog after register failed", e);
        }

        return respond({
          ok: true,
          id,
          status: "approved",
          message: "Conta criada. Dados de perfil e stock já guardados."
        });
      }

      // ---- Login ----
      if (request.method === "POST" && path.endsWith("/auth/login")) {
        const body = await request.json();
        const identifier = String(
          body.username || body.email || body.login || ""
        )
          .trim()
          .toLowerCase();
        const password = String(body.password || "");

        if (!identifier || !password) {
          return jsonError(
            "Utilizador/email e palavra-passe são obrigatórios.",
            400
          );
        }

        const sellerId = await findSellerIdByLogin(env, identifier);
        if (!sellerId) return jsonError("Conta não encontrada.", 401);
        const seller = await loadSeller(env, sellerId);
        if (!seller) return jsonError("Conta não encontrada.", 401);
        if (seller.status === "banned") {
          return jsonError("Esta conta foi bloqueada.", 403);
        }

        const ok = await verifyPassword(
          password,
          seller.passwordHash,
          seller.passwordSalt
        );
        if (!ok) return jsonError("Palavra-passe incorrecta.", 401);

        const token = randomToken();
        const exp = Date.now() + 30 * 24 * 60 * 60 * 1000;
        await createSession(env, token, seller.id, exp);

        const { passwordHash, passwordSalt, ...safe } = seller;
        return respond({ ok: true, token, seller: safe });
      }

      // ---- Logout ----
      if (request.method === "POST" && path.endsWith("/auth/logout")) {
        const session = await getSession(env, request);
        if (session) await deleteSession(env, session.token);
        return respond({ ok: true });
      }

      // ---- Password reset request (public; admin processes in panel) ----
      if (
        request.method === "POST" &&
        path.endsWith("/auth/password-reset-request")
      ) {
        const body = await request.json().catch(() => ({}));
        const username = normalizeUsername(body.username || "");
        if (!username || username.length < 3) {
          return jsonError("Indique um nome de utilizador válido.", 400);
        }
        const contact = String(body.contact || "").trim().slice(0, 40);
        const message = String(body.message || "").trim().slice(0, 500);
        // Always accept (do not reveal whether the account exists)
        let sellerId = null;
        try {
          const id = await findSellerIdByLogin(env, username);
          if (id) sellerId = id;
        } catch (_) {}
        const req = {
          id: randomId("pr"),
          username,
          sellerId,
          contact: contact || "",
          message: message || "",
          status: "open",
          createdAt: new Date().toISOString(),
          resolvedAt: null
        };
        await savePasswordResetRequest(env, req);
        return respond({
          ok: true,
          message:
            "Pedido enviado. O administrador irá definir uma palavra-passe temporária. Volte a tentar entrar mais tarde."
        });
      }

      // ---- Seller me ----
      if (request.method === "GET" && path.endsWith("/seller/me")) {
        const session = await getSession(env, request);
        if (!session) return jsonError("Não autenticado.", 401);
        const { passwordHash, passwordSalt, ...safe } = session.seller;
        return respond({ seller: safe });
      }

      if (request.method === "PATCH" && path.endsWith("/seller/me")) {
        const session = await getSession(env, request);
        if (!session) return jsonError("Não autenticado.", 401);
        if (session.seller.status === "banned") {
          return jsonError("Conta bloqueada.", 403);
        }

        const body = await request.json();
        const s = session.seller;

        if (body.name != null) s.name = String(body.name).trim() || s.name;
        if (body.lat != null && !isNaN(parseFloat(body.lat)))
          s.lat = parseFloat(body.lat);
        if (body.lng != null && !isNaN(parseFloat(body.lng)))
          s.lng = parseFloat(body.lng);
        if (body.neighborhood != null)
          s.neighborhood = String(body.neighborhood).trim();
        if (body.price != null) s.price = String(body.price).trim();
        if (body.freeze != null) s.freeze = body.freeze;
        if (body.buckets != null)
          s.buckets = Math.max(0, parseFloat(body.buckets) || 0);
        if (body.unit != null) s.unit = body.unit === "kg" ? "kg" : "baldes";
        if (body.packages != null) s.packages = normalizePackages(body.packages);
        if (body.available != null) s.available = !!body.available;
        if (body.notes != null) s.notes = String(body.notes).trim();
        if (body.whatsapp != null) {
          const wa = normalizeWhatsApp(body.whatsapp);
          if (!isValidWhatsApp(wa)) {
            return jsonError(
              "WhatsApp inválido. Use 2449… ou deixe vazio.",
              400
            );
          }
          s.whatsapp = wa;
        }
        if (body.phone != null) {
          const ph = normalizePhone(body.phone);
          if (!isValidPhone(ph)) {
            return jsonError(
              "Telefone inválido. Use 244… ou deixe vazio.",
              400
            );
          }
          s.phone = ph;
        }
        if (body.payments != null) {
          s.payments = normalizePayments(body.payments);
        }
        if (body.email != null) {
          const em = normalizeEmail(body.email);
          if (!isValidEmail(em)) return jsonError("Email inválido.", 400);
          if (em && em !== s.email) {
            if (await emailTaken(env, em, s.id)) {
              return jsonError("Este email já está em uso.", 409);
            }
            s.email = em;
          } else if (!em) {
            s.email = "";
          }
        }
        let passwordChanged = false;
        if (body.newPassword && String(body.newPassword).length >= 6) {
          const { hash, salt } = await hashPassword(String(body.newPassword));
          s.passwordHash = hash;
          s.passwordSalt = salt;
          passwordChanged = true;
        }

        s.updatedAt = new Date().toISOString();
        await saveSeller(env, s);

        if (passwordChanged) {
          try {
            await deleteSessionsForSeller(env, s.id);
          } catch (e) {
            console.error("session wipe after password change failed", e);
          }
        }

        if (s.status !== "banned") {
          try {
            await rebuildPublicCatalog(env);
          } catch (e) {
            console.error("republish after update failed", e);
          }
        }

        const { passwordHash, passwordSalt, ...safe } = s;
        return respond({ ok: true, seller: safe });
      }

      // Seller self-delete
      if (
        (request.method === "DELETE" && path.endsWith("/seller/me")) ||
        (request.method === "POST" && path.endsWith("/seller/delete"))
      ) {
        const session = await getSession(env, request);
        if (!session) return respond("Unauthorized", 401);
        const seller = session.seller;
        if (!seller || !seller.id)
          return jsonError("Conta não encontrada.", 404);
        const sellerId = seller.id;
        try {
          await deleteSeller(env, sellerId);
          if (session.token) await deleteSession(env, session.token);
          try {
            await rebuildPublicCatalog(env);
          } catch (e) {
            console.error("catalog after self-delete failed", e);
          }
          return respond({ ok: true, status: "deleted" });
        } catch (e) {
          console.error("self-delete failed", e);
          return jsonError(
            "Não foi possível eliminar a conta. Tente de novo.",
            500
          );
        }
      }

      // ---- Admin sellers list ----
      if (request.method === "GET" && path.endsWith("/admin/sellers")) {
        const pw = url.searchParams.get("password") || "";
        if (pw !== env.ADMIN_PASSWORD) return respond("Unauthorized", 401);
        const list = await listAllSellers(env);
        const safeList = list.map((s) => {
          const { passwordHash, passwordSalt, ...safe } = s;
          return safe;
        });
        return respond({ sellers: safeList });
      }

      // ---- Admin create ----
      if (request.method === "POST" && path.endsWith("/admin/sellers")) {
        const body = await request.json();
        if (body.password !== env.ADMIN_PASSWORD)
          return respond("Unauthorized", 401);

        const name = String(body.name || "").trim();
        const lat = parseFloat(body.lat);
        const lng = parseFloat(body.lng);
        if (!name || isNaN(lat) || isNaN(lng)) {
          return jsonError(
            "Nome, latitude e longitude são obrigatórios.",
            400
          );
        }

        let username = normalizeUsername(body.username);
        if (!username) {
          const base = name
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-z0-9]+/g, "_")
            .replace(/^_+|_+$/g, "")
            .slice(0, 16);
          username =
            (base.length >= 3 ? base : "vendedor") +
            "_" +
            randomId("").slice(0, 4);
        }
        if (!isValidUsername(username)) {
          return jsonError(
            "Nome de utilizador inválido (3–24 caracteres: letras, números ou _).",
            400
          );
        }
        if (await usernameTaken(env, username)) {
          return jsonError("Este nome de utilizador já está em uso.", 409);
        }

        const email = normalizeEmail(body.email);
        if (!isValidEmail(email)) return jsonError("Email inválido.", 400);
        if (await emailTaken(env, email)) {
          return jsonError("Este email já está em uso.", 409);
        }

        const whatsapp = normalizeWhatsApp(body.whatsapp);
        const phone = normalizePhone(body.phone);
        if (!isValidWhatsApp(whatsapp)) {
          return jsonError(
            "WhatsApp inválido. Use 2449… ou deixe vazio.",
            400
          );
        }
        if (!isValidPhone(phone)) {
          return jsonError(
            "Telefone inválido. Use 244… ou deixe vazio.",
            400
          );
        }

        let plainPassword = String(
          body.sellerPassword || body.accountPassword || ""
        ).trim();
        let generatedPassword = null;
        if (plainPassword.length < 6) {
          const bytes = new Uint8Array(6);
          crypto.getRandomValues(bytes);
          plainPassword =
            "Tg" +
            Array.from(bytes)
              .map((b) => b.toString(16).padStart(2, "0"))
              .join("");
          generatedPassword = plainPassword;
        }

        const { hash, salt } = await hashPassword(plainPassword);
        const id = randomId("s");
        const now = new Date().toISOString();
        const seller = {
          id,
          username,
          email: email || "",
          whatsapp: whatsapp || "",
          phone: phone || "",
          payments: normalizePayments(body.payments),
          passwordHash: hash,
          passwordSalt: salt,
          name,
          lat,
          lng,
          neighborhood: String(body.neighborhood || "").trim(),
          price: String(body.price || "").trim(),
          freeze: body.freeze || "muito_congelado",
          buckets: Math.max(0, parseFloat(body.buckets) || 0),
          unit: body.unit === "kg" ? "kg" : "baldes",
          packages: normalizePackages(body.packages),
          available: body.available !== false,
          notes: String(body.notes || "").trim(),
          status: "approved",
          managedByAdmin: true,
          createdAt: now,
          updatedAt: now
        };

        await saveSeller(env, seller);
        try {
          await rebuildPublicCatalog(env);
        } catch (e) {
          console.error("catalog after admin create failed", e);
        }

        const { passwordHash, passwordSalt, ...safe } = seller;
        return respond({
          ok: true,
          seller: safe,
          generatedPassword,
          message: generatedPassword
            ? "Conta criada. Guarde a palavra-passe gerada para o vendedor."
            : "Conta criada e publicada no mapa."
        });
      }

      // ---- Admin update ----
      if (request.method === "PATCH" && path.endsWith("/admin/sellers")) {
        const body = await request.json();
        if (body.password !== env.ADMIN_PASSWORD)
          return respond("Unauthorized", 401);
        const sellerId = String(body.sellerId || body.id || "").trim();
        if (!sellerId) return jsonError("sellerId obrigatório.", 400);

        const s = await loadSeller(env, sellerId);
        if (!s) return jsonError("Vendedor não encontrado.", 404);

        if (body.name != null) s.name = String(body.name).trim() || s.name;
        if (body.lat != null) {
          const lat = parseFloat(body.lat);
          if (!isNaN(lat)) s.lat = lat;
        }
        if (body.lng != null) {
          const lng = parseFloat(body.lng);
          if (!isNaN(lng)) s.lng = lng;
        }
        if (body.neighborhood != null)
          s.neighborhood = String(body.neighborhood).trim();
        if (body.notes != null) s.notes = String(body.notes).trim();
        if (body.price != null) s.price = String(body.price).trim();
        if (body.freeze != null) s.freeze = body.freeze || s.freeze;
        if (body.buckets != null)
          s.buckets = Math.max(0, parseFloat(body.buckets) || 0);
        if (body.unit != null) s.unit = body.unit === "kg" ? "kg" : "baldes";
        if (body.packages != null) s.packages = normalizePackages(body.packages);
        if (body.available != null) s.available = !!body.available;
        if (body.payments != null) s.payments = normalizePayments(body.payments);

        if (body.whatsapp != null) {
          const wa = normalizeWhatsApp(body.whatsapp);
          if (!isValidWhatsApp(wa)) {
            return jsonError(
              "WhatsApp inválido. Use 2449… ou deixe vazio.",
              400
            );
          }
          s.whatsapp = wa;
        }
        if (body.phone != null) {
          const ph = normalizePhone(body.phone);
          if (!isValidPhone(ph)) {
            return jsonError(
              "Telefone inválido. Use 244… ou deixe vazio.",
              400
            );
          }
          s.phone = ph;
        }
        if (body.email != null) {
          const email = normalizeEmail(body.email);
          if (!isValidEmail(email)) return jsonError("Email inválido.", 400);
          if (email && email !== s.email) {
            if (await emailTaken(env, email, s.id)) {
              return jsonError("Este email já está em uso.", 409);
            }
          }
          s.email = email || "";
        }

        const newPass = String(
          body.sellerPassword || body.accountPassword || ""
        ).trim();
        let passwordChanged = false;
        if (newPass.length >= 6) {
          const { hash, salt } = await hashPassword(newPass);
          s.passwordHash = hash;
          s.passwordSalt = salt;
          passwordChanged = true;
        }

        if (body.status === "banned" || body.status === "approved") {
          s.status = body.status;
          if (s.status === "banned") s.available = false;
        }

        s.updatedAt = new Date().toISOString();
        await saveSeller(env, s);

        if (passwordChanged) {
          try {
            await deleteSessionsForSeller(env, s.id);
          } catch (e) {
            console.error("session wipe after admin password reset failed", e);
          }
        }

        try {
          await rebuildPublicCatalog(env);
        } catch (e) {
          console.error("catalog after admin update failed", e);
        }

        const { passwordHash, passwordSalt, ...safe } = s;
        return respond({ ok: true, seller: safe, passwordReset: passwordChanged });
      }

      // ---- Moderate ----
      if (request.method === "POST" && path.endsWith("/admin/moderate")) {
        const body = await request.json();
        if (body.password !== env.ADMIN_PASSWORD)
          return respond("Unauthorized", 401);
        const action = body.action;
        const sellerId = body.sellerId;
        if (!sellerId || !action)
          return jsonError("sellerId e action obrigatórios.", 400);

        const seller = await loadSeller(env, sellerId);
        if (!seller && action !== "delete")
          return jsonError("Vendedor não encontrado.", 404);

        if (action === "approve") {
          seller.status = "approved";
          seller.updatedAt = new Date().toISOString();
          await saveSeller(env, seller);
          await rebuildPublicCatalog(env);
          return respond({ ok: true, status: "approved" });
        }
        if (action === "ban") {
          seller.status = "banned";
          seller.available = false;
          seller.updatedAt = new Date().toISOString();
          await saveSeller(env, seller);
          await rebuildPublicCatalog(env);
          return respond({ ok: true, status: "banned" });
        }
        if (action === "delete") {
          if (seller) await deleteSeller(env, sellerId);
          await rebuildPublicCatalog(env);
          return respond({ ok: true, status: "deleted" });
        }
        return jsonError("action inválida.", 400);
      }

      // ---- Republish ----
      // Admin UI (Guardar textos / Publicar) sends optional texts + images.
      // Persist them first so rebuildPublicCatalog picks up the new values.
      if (request.method === "POST" && path.endsWith("/admin/republish")) {
        const body = await request.json().catch(() => ({}));
        const pw =
          (body && body.password) || url.searchParams.get("password") || "";
        if (pw !== env.ADMIN_PASSWORD) return respond("Unauthorized", 401);
        if (body && body.texts && typeof body.texts === "object") {
          await saveSiteTexts(env, body.texts);
        }
        if (body && body.images && typeof body.images === "object") {
          await saveSiteImages(env, body.images);
        }
        const catalog = await rebuildPublicCatalog(env);
        return respond({
          ok: true,
          count: catalog.sellers.length,
          updatedAt: catalog.updatedAt
        });
      }

      // ---- Admin image upload ----
      if (request.method === "POST" && path.endsWith("/admin/upload-image")) {
        const form = await request.formData();
        const password = String(form.get("password") || "");
        if (password !== env.ADMIN_PASSWORD)
          return respond("Unauthorized", 401);

        const slot = String(form.get("slot") || "").trim();
        const allowed = ["logoHeader", "logoDrawer", "logoBrand"];
        if (!allowed.includes(slot)) {
          return jsonError(
            "slot inválido. Use logoHeader, logoDrawer ou logoBrand.",
            400
          );
        }

        const file = form.get("file");
        if (!file || typeof file === "string") {
          return jsonError("Ficheiro de imagem em falta.", 400);
        }
        const size = file.size || 0;
        if (size < 100) return jsonError("Ficheiro demasiado pequeno.", 400);
        if (size > 4.5 * 1024 * 1024) {
          return jsonError("Imagem demasiado grande (máx. ~4 MB).", 400);
        }

        if (
          !env.CLOUDINARY_CLOUD_NAME ||
          !env.CLOUDINARY_API_KEY ||
          !env.CLOUDINARY_API_SECRET
        ) {
          return jsonError("Cloudinary não configurado no Worker.", 500);
        }

        const timestamp = Math.floor(Date.now() / 1000);
        const publicId = `gelo/site/${slot}`;
        const paramsToSign = `invalidate=true&overwrite=true&public_id=${publicId}&timestamp=${timestamp}`;
        const signature = await signCloudinary(
          paramsToSign,
          env.CLOUDINARY_API_SECRET
        );

        const cloudForm = new FormData();
        cloudForm.append("file", file, file.name || slot + ".png");
        cloudForm.append("api_key", env.CLOUDINARY_API_KEY);
        cloudForm.append("timestamp", String(timestamp));
        cloudForm.append("signature", signature);
        cloudForm.append("public_id", publicId);
        cloudForm.append("overwrite", "true");
        cloudForm.append("invalidate", "true");

        const cloudRes = await fetch(
          `https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/image/upload`,
          { method: "POST", body: cloudForm }
        );
        if (!cloudRes.ok) {
          const errText = await cloudRes.text();
          return jsonError(
            "Falha no upload Cloudinary: " + errText.slice(0, 200),
            502
          );
        }
        const cloud = await cloudRes.json();
        const imageUrl = cloud.secure_url || cloud.url;
        if (!imageUrl) return jsonError("Cloudinary não devolveu URL.", 502);

        const images = await loadSiteImages(env);
        images[slot] = imageUrl;
        await saveSiteImages(env, images);
        try {
          await rebuildPublicCatalog(env);
        } catch (e) {
          console.error("catalog after image upload failed", e);
        }
        return respond({ ok: true, slot, url: imageUrl });
      }

      // ---- Admin save texts (from body) ----
      if (
        request.method === "POST" &&
        (path.endsWith("/admin/texts") || path.endsWith("/admin/save-texts"))
      ) {
        const body = await request.json();
        if (body.password !== env.ADMIN_PASSWORD)
          return respond("Unauthorized", 401);
        if (body.texts && typeof body.texts === "object") {
          await saveSiteTexts(env, body.texts);
        }
        if (body.images && typeof body.images === "object") {
          await saveSiteImages(env, body.images);
        }
        try {
          await rebuildPublicCatalog(env);
        } catch (e) {
          console.error("catalog after texts failed", e);
        }
        return respond({ ok: true });
      }

      // ---- Ad requests ----
      if (request.method === "POST" && path.endsWith("/ad-request")) {
        const body = await request.json();
        const id = randomId("ad");
        const now = new Date().toISOString();
        const req = {
          id,
          ...body,
          status: "open",
          createdAt: now
        };
        await saveAdRequest(env, req);
        return respond({ ok: true, id });
      }

      if (request.method === "GET" && path.endsWith("/admin/ad-requests")) {
        const pw = url.searchParams.get("password") || "";
        if (pw !== env.ADMIN_PASSWORD) return respond("Unauthorized", 401);
        const items = await listAdRequests(env);
        return respond({ adRequests: items });
      }

      if (
        request.method === "POST" &&
        path.endsWith("/admin/ad-requests/resolve")
      ) {
        const body = await request.json();
        if (body.password !== env.ADMIN_PASSWORD)
          return respond("Unauthorized", 401);
        const id = body.id;
        if (!id) return jsonError("id obrigatório.", 400);
        if (body.delete) {
          await deleteAdRequest(env, id);
          return respond({ ok: true, status: "deleted" });
        }
        const item = await loadAdRequest(env, id);
        if (!item) return jsonError("Pedido não encontrado.", 404);
        item.status = body.status === "open" ? "open" : "resolved";
        item.updatedAt = new Date().toISOString();
        await saveAdRequest(env, item);
        return respond({ ok: true, status: item.status });
      }

      // ---- Reports ----
      if (request.method === "POST" && path.endsWith("/report")) {
        const body = await request.json();
        const id = randomId("r");
        const report = {
          id,
          message: String(body.message || "").trim().slice(0, 2000),
          sellerId: body.sellerId || null,
          status: "open",
          createdAt: new Date().toISOString()
        };
        await saveReport(env, report);
        return respond({ ok: true, id });
      }

      if (request.method === "GET" && path.endsWith("/admin/reports")) {
        const pw = url.searchParams.get("password") || "";
        if (pw !== env.ADMIN_PASSWORD) return respond("Unauthorized", 401);
        const reports = await listReports(env);
        return respond({ reports });
      }

      if (
        request.method === "POST" &&
        path.endsWith("/admin/reports/resolve")
      ) {
        const body = await request.json();
        if (body.password !== env.ADMIN_PASSWORD)
          return respond("Unauthorized", 401);
        const id = body.id;
        if (!id) return jsonError("id obrigatório.", 400);
        if (body.delete) {
          await deleteReport(env, id);
          return respond({ ok: true, status: "deleted" });
        }
        const report = await loadReport(env, id);
        if (!report) return jsonError("Relatório não encontrado.", 404);
        report.status = body.status === "open" ? "open" : "resolved";
        report.resolvedAt = new Date().toISOString();
        await saveReport(env, report);
        return respond({ ok: true, status: report.status });
      }

      // ---- Password reset requests (admin) ----
      if (
        request.method === "GET" &&
        path.endsWith("/admin/password-reset-requests")
      ) {
        const pw = url.searchParams.get("password") || "";
        if (pw !== env.ADMIN_PASSWORD) return respond("Unauthorized", 401);
        const requests = await listPasswordResetRequests(env);
        // Enrich with seller name when matched
        const enriched = [];
        for (const r of requests) {
          let sellerName = "";
          if (r.sellerId) {
            try {
              const s = await loadSeller(env, r.sellerId);
              if (s) sellerName = s.name || "";
            } catch (_) {}
          }
          enriched.push({ ...r, sellerName });
        }
        return respond({ requests: enriched });
      }

      if (
        request.method === "POST" &&
        path.endsWith("/admin/password-reset-requests/resolve")
      ) {
        const body = await request.json();
        if (body.password !== env.ADMIN_PASSWORD)
          return respond("Unauthorized", 401);
        const id = body.id;
        if (!id) return jsonError("id obrigatório.", 400);
        if (body.action === "delete" || body.delete) {
          await deletePasswordResetRequest(env, id);
          return respond({ ok: true, status: "deleted" });
        }
        const item = await loadPasswordResetRequest(env, id);
        if (!item) return jsonError("Pedido não encontrado.", 404);
        item.status = body.status === "open" ? "open" : "resolved";
        item.resolvedAt =
          item.status === "resolved" ? new Date().toISOString() : null;
        await savePasswordResetRequest(env, item);
        return respond({ ok: true, status: item.status });
      }

      // ---- Public catalog (1-row D1 read) ----
      if (request.method === "GET" && path.endsWith("/catalog")) {
        let catalog = await getCatalogCache(env);
        const durableTexts = await loadSiteTexts(env);
        const durableImages = await loadSiteImages(env);

        if (!catalog) {
          catalog = {
            updatedAt: null,
            sellers: [],
            texts: durableTexts,
            images: durableImages
          };
        } else {
          const hasTexts =
            catalog.texts &&
            typeof catalog.texts === "object" &&
            Object.keys(catalog.texts).length > 0;
          if (!hasTexts && Object.keys(durableTexts).length > 0) {
            catalog.texts = durableTexts;
          } else if (hasTexts && Object.keys(durableTexts).length > 0) {
            catalog.texts = { ...catalog.texts, ...durableTexts };
          }
          catalog.images = {
            ...(catalog.images && typeof catalog.images === "object"
              ? catalog.images
              : {}),
            ...durableImages
          };
        }

        return new Response(JSON.stringify(catalog), {
          status: 200,
          headers: {
            ...CORS,
            "Content-Type": "application/json",
            "Cache-Control":
              "no-store, no-cache, must-revalidate, max-age=0"
          }
        });
      }

      return respond("Not found", 404);
    } catch (err) {
      return respond(
        "Error: " + (err && err.message ? err.message : String(err)),
        500
      );
    }
  }
};
