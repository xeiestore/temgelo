# Tem Gelo?

Find ice buckets near you in Angola.

**Live:** https://temgelo.pages.dev

## Documentation rule (standing order)

**After every important change, update both this README and [BLUEPRINT.md](./BLUEPRINT.md) in the same change.**

Important changes include: auth/registration flow, map visibility rules, admin moderation behaviour, catalog/API routes, PWA install behaviour, deploy steps, or any user-facing flow that docs describe. Do not leave docs describing pending-approval, old field names, or removed UI.

## Quick start

| App | URL |
|-----|-----|
| Public map | `/` or `/index.html` |
| Seller login / register | `/seller.html` |
| Admin | `/admin.html` |

Full architecture, API, auth, and deploy steps: **[BLUEPRINT.md](./BLUEPRINT.md)**.

## How it works (current)

1. **Anyone** can open the public map and see sellers with stock (green = available + qty > 0 in baldes or kg; no 24h auto-expiry). Map opens on **full Angola** (does not auto-zoom to sellers).
2. **Sellers** register or log in on `seller.html`. New accounts are **active immediately** (`status: approved`) and can appear on the map as soon as stock is set — **no admin approval step**.
3. **After login or register** the seller goes to the **public map**. Hamburger → Meu stock / Perfil.
4. **Admin** manages texts, images, catalog republish, reports, password-reset requests, and can **create / edit / block / delete** real accounts (Vendedores → Guardar writes to D1 and rebuilds the map immediately). Password reset for sellers is **admin-assisted**: seller submits a request on login; admin handles it under **Palavra-passe** (set temporary password on edit; sessions for that seller are cleared).
5. Catalog is rebuilt on register, admin create/update, stock/profile update, moderate, self-delete, and admin publish → **D1 `catalog_cache`** (single row) + Cloudinary; map polls every 30s.
6. **Logged-in menu:** Meu stock and Perfil are exclusive views (hamburger also on desktop). Profile fields are always prefilled. Stock has «Marcar esgotado» and a live map-visibility hint.
7. **Map chrome:** safety auto-hides after 10s → partner ad strip (CTA always visible); map starts empty until live catalog loads (no demo pins flash).

## Deploy (short)

**Worker** (from `worker/`):

```bash
# 1. Create D1 (once) — already done for production
# npx wrangler d1 create temgelo
# Paste the database_id into wrangler.toml → [[d1_databases]] database_id

# 2. Apply schema (if new migration files appear)
npx wrangler d1 migrations apply temgelo --remote

# 3. Deploy
npx wrangler deploy
```

**Site:** deploy the `temgelo/` static files to Cloudflare Pages.

Site texts live in D1 `site_meta` and survive redeploys. Admin → **Republicar** if the public catalog needs a forced rebuild.

## Stack

Cloudflare Pages + Worker + **D1** (sellers, sessions, catalog_cache, reports, site_meta) · Cloudinary (backup) · Leaflet · PWA

## PWA install

- **Manifest:** `id: "/"`, icons (any maskable), screenshots (narrow + wide) for a fuller Android install dialog.
- **Menu:** hamburger → **Instalar app** (unchanged) calls `temGeloInstall.promptInstall()`.
- **Soft engagement prompt (public map only):** after ~30s on the map **or** first pan/zoom/touch, a dismissible bottom sheet offers install. **Agora não** stores a 7-day cooldown in `localStorage` (`temgelo_install_dismissed_at`). Never shown in standalone mode or on seller/admin pages.
- **Android / desktop Chromium:** native install when `beforeinstallprompt` is available (from soft sheet or menu).
- **iPhone / iPad:** no one-tap web install (Apple restriction). Soft sheet or menu opens a **guided 3-step sheet**: Safari → Partilhar → Adicionar ao Ecrã Principal → Adicionar.
- **Updates (installed + browser):** SW registers from `js/install.js` on all main pages. On a new deploy the waiting worker activates (`skipWaiting` + optional `SKIP_WAITING` message); the open page **silently reloads** once via `controllerchange`. Update checks also run when the user returns to the app (`visibilitychange` / `focus`, throttled to 60s). Bump `CACHE_NAME` in `sw.js` on important static changes.
