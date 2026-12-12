# Tem Gelo? – Blueprint

App for people in Angola to find ice buckets near them.

**Live:** https://temgelo.pages.dev

## Documentation rule

Keep this file and `README.md` in sync with behaviour. **After every important change, update both docs in the same change** (auth, map visibility, admin, API, PWA, deploy). See README “Documentation rule (standing order)”.

## Stack
- HTML / CSS / JS (no framework)
- Leaflet + OpenStreetMap
- Cloudflare Pages (public site)
- Cloudflare Worker (API + live catalog)
- **Cloudflare D1** (sellers, sessions, reports, site_meta, catalog_cache) — pure source of truth
- Cloudinary (catalog backup + invalidate on publish)
- Progressive Web App (installable)

## Folders
```
temgelo/
├── index.html          # Public map + auth-aware hamburger
├── seller.html         # Seller register / login / stock / profile
├── admin.html          # Admin + moderation (block / reactivate)
├── manifest.json       # PWA (start_url: /index.html)
├── sw.js               # Service worker (does not cache catalog/API)
├── css/styles.css
├── js/
│   ├── sellers.js      # Defaults + helpers
│   ├── app.js          # Public map (polls catalog every 30s)
│   ├── admin.js        # Admin + moderation
│   ├── seller.js       # Seller portal
│   └── install.js      # PWA install (native, soft prompt, iOS sheet) + SW register / silent update reload
├── icons/              # app icons + screenshot-narrow/wide for manifest
├── images/
├── worker/
│   ├── index.js
│   ├── wrangler.toml
│   └── migrations/
│       └── 0001_init.sql
├── README.md
└── BLUEPRINT.md
```

## Public catalog (fast updates) — D1 strategy A

After **Publicar** / **Guardar textos** / **Republicar**, or after **register** / seller stock-profile update / moderate:

1. Site texts (and images) are stored in **D1** `site_meta` (`key = 'texts' | 'images'`).
2. Worker rebuilds catalog from **non-banned sellers** + those metas → writes a **single row** into D1 `catalog_cache` (`id = 1`).
3. Worker also uploads to Cloudinary with **`invalidate=true`** (backup).
4. Map loads **`GET /catalog`** → **1 row read** from `catalog_cache` (`Cache-Control: no-store`). Texts/images are healed from `site_meta` if needed.
5. Fallback: Cloudinary URL if Worker fails.
6. Map **polls every 30s** and refreshes when the tab becomes visible.

This keeps free-tier row-reads extremely low even with many concurrent map viewers.

**Important:** Do not rely on hardcoded `DEFAULT_TEXTS` in `js/sellers.js` or the HTML for production copy — always **Guardar textos** / **Publicar** so D1 is the source of truth.

## Seller accounts

1. Guest opens hamburger → **Entrar** or **Criar conta** → `seller.html`.
2. **Register:** public name, **username** (required), **email** (optional), password, map pin; WhatsApp / phone optional (map contact); payments optional.
3. Account stored in **KV** with **`status: "approved"`** (active immediately — **no pending gate**).
4. Worker rebuilds the public catalog on register so the seller can appear on the map right away.
5. After register, the app logs the seller in and **redirects to the public map** (not the profile form). Stock/profile were already saved; use hamburger → Meu stock / Perfil when needed.
5. Admin → **Vendedores** → **+ Adicionar / Guardar** creates or updates a **real** KV account (`POST` / `PATCH` `/admin/sellers`) and rebuilds the public catalog immediately (optional username/password; auto-generated if empty).
6. Admin → **Moderação**: **Bloquear** (removes from map), **Reactivar** (after ban), **Apagar**. UI labels accounts **Activo** / **Bloqueado** only.
7. Seller updates stock/profile; if not banned, catalog is republished automatically.

### Auth
- **Username** (required, 3–24: `a-z` `0-9` `_`) and optional **email**
- Login with **username or email** + password (not WhatsApp)
- WhatsApp / phone = contact fields on the public map only
- Password: PBKDF2-SHA256 (100k iterations) in the Worker
- Session: Bearer token in D1 `sessions` (30 days); **Manter sessão iniciada** defaults on (`localStorage`), off uses `sessionStorage`
- Show/hide password toggles on admin + seller forms
- **Forgot password (sellers):** admin-assisted only. Login → «Esqueci a palavra-passe» → submit username + optional contact → `POST /auth/password-reset-request` stores a row in D1 `password_reset_requests` (always accepts; does not reveal if username exists). Admin → **Palavra-passe** lists requests; **🔑** opens **Editar vendedor** to set a temporary password (**Gerar**), then mark resolved. No public reset tokens, no WhatsApp for this flow. On password change (admin PATCH or seller `newPassword`), **all sessions for that seller are deleted**.

### Seller fields
| Field | Notes |
|--------|--------|
| id, username, email, passwordHash/Salt | System |
| name, lat, lng, neighborhood, notes, whatsapp, phone | Profile (whatsapp/phone = map contact) |
| payments | numerario, multicaixa, unitel, other |
| price, packages[{amount,unit,price}], freeze, buckets, unit, available | Stock |
| status | `approved` (active) \| `banned` — new signups are always `approved` |
| createdAt, updatedAt | Timestamps |

### 24-hour rule
Green on map if `available` and (`buckets > 0` **or** non-empty `packages`). Packages = multi size/price list (e.g. 2 kg @ 150 Kz, 5 kg @ 400 Kz) for packaged ice.

### Map visibility
Anyone **not banned** can appear in the public catalog. There is no approval step before map visibility.

## Worker API

Base: `https://tem-gelo-publish.xeieloja.workers.dev`

| Method | Path | Auth |
|--------|------|------|
| **GET** | **`/catalog`** | public (live map data from KV) |
| POST | `/publish` | admin password (push full catalog; prefers live accounts when any exist) |
| POST | `/auth/register` | public → creates **approved** account + rebuilds catalog |
| POST | `/auth/login` | public → session token |
| POST | `/auth/logout` | Bearer |
| GET | `/seller/me` | Bearer |
| PATCH | `/seller/me` | Bearer |
| GET | `/admin/sellers?password=` | admin |
| POST | `/admin/sellers` | admin create account (approved + catalog rebuild) |
| PATCH | `/admin/sellers` | admin update account / stock + catalog rebuild |
| POST | `/admin/moderate` | admin (`approve` = reactivate \| `ban` \| `delete`) |
| POST | `/admin/republish` | admin |
| POST | `/report` | public (in-app report, not WhatsApp) |
| GET | `/admin/reports?password=` | admin |

### D1 binding `DB` (database name: `temgelo`)
Tables: `sellers`, `sessions`, `reports`, `ad_requests`, `site_meta`, `catalog_cache`.
See `worker/migrations/0001_init.sql`.
`database_id`: `cf4a080c-5c86-45dc-babc-88e8260b496c` (WEUR).

### Deploy Worker + D1
```bash
cd worker

# Once: create D1 and paste database_id into wrangler.toml
# npx wrangler d1 create temgelo

# Apply schema (when new migrations exist)
npx wrangler d1 migrations apply temgelo --remote

npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put CLOUDINARY_CLOUD_NAME
npx wrangler secret put CLOUDINARY_API_KEY
npx wrangler secret put CLOUDINARY_API_SECRET

npx wrangler deploy
```

After deploy, test `/catalog`, login, register, admin list, ban/reactivate.

## Admin password
Must match in:
1. `js/admin.js` → `ADMIN_PASSWORD`
2. Worker secret `ADMIN_PASSWORD`

Never commit the real password to a public repo.

## Hamburger menu
- **Public map (guest):** Entrar, Criar conta, Segurança, Instalar app, Reportar um problema
- **Public map (logged-in seller):** Meu stock (`stock.html` → `seller.html#stock`), Perfil (`profile.html` → `seller.html#perfil`), Sair, Segurança, Instalar app, Reportar
- **Seller portal:** exclusive views — stock page hides Perfil; profile page hides Stock
- Menu opens from the **left**
- **Login flash:** head script sets `html.seller-has-session` before paint when a token exists so Entrar never flashes

## PWA
- `start_url`: `/index.html` (always the map with hamburger)
- Manifest: `id: "/"`, `display: standalone`, icons (any maskable), **screenshots** (`icons/screenshot-narrow.png`, `icons/screenshot-wide.png`)
- Logo links to `/index.html`
- SW cache versioned; HTML network-first; catalog/API never cached
- **Install:** `js/install.js` (public API: `promptInstall`, `onAvailability`, `isStandalone`, `armSoftPrompt`, `markMapInteraction`)
  - **Soft engagement prompt** (public map only): bottom sheet after ~30s visible **or** first map interaction (pan/zoom/touch). Dismiss → `localStorage` cooldown **7 days**. Hidden in standalone and on seller/admin routes.
  - Chromium: native prompt via `beforeinstallprompt` when available (menu or soft sheet)
  - **iOS:** no one-tap install API; soft sheet or menu → richer guided sheet (Safari → Partilhar → Adicionar ao Ecrã Principal → Adicionar)
  - `app.js` fires `temgelo:map-ready` and wires `moveend`/`zoomend` so engagement can detect interaction

## Safety + bottom ads
- Red **safety banner** shows on map load, auto-hides after **10 seconds** (or on ×). Menu → Segurança shows it again temporarily.
- After hide, the same bottom strip becomes the **partner ad** slot (`#ad-banner`).
- Public form **`anunciar.html`** collects leads; stored in KV and listed under **Admin → Pedidos de anúncio**.
- Map CTA «Quero anunciar» opens that form (not WhatsApp).
- **Editable in Admin → Textos** (saved to D1 `site_meta` via `/admin/republish` with **Guardar textos** / **Publicar** — body may include `texts` + `images`):
  - `adTitle`, `adBody`, `adCta`, `adWaMessage`, `adminWhatsApp`
  - CTA opens WhatsApp using `adminWhatsApp` + `adWaMessage`
- Leaflet **+/-** zoom controls sit **above** that bottom strip (raised via CSS).
- Report via WhatsApp and in-app `/report`. Admin WhatsApp number editable in Admin → Textos.

## Deploy checklist
1. KV namespace id in `wrangler.toml`
2. Same password in `admin.js` and Worker secret
3. Cloudinary secrets on Worker
4. `npx wrangler deploy`
5. Deploy static files to Cloudflare Pages (include `seller.html`, `install.js`)
6. Admin → **Publicar** / **Republicar** once if catalog empty
7. Test: register **or** Admin → Adicionar → map within ~30s; ban → disappears from map

## Current status
- Public map + left hamburger (auth-aware); initial view = full Angola
- Login + register both redirect to the public map
- Seller accounts: register → **active immediately** (no pending)
- Profile fields always prefilled; stock has sold-out shortcut + map-visibility hint
- Self-delete: `POST /seller/delete` (fallback `DELETE /seller/me`)
- Admin Vendedores: create/edit real accounts (live on map); Moderação: block / reactivate / delete
- Live catalog via Worker KV (`GET /catalog`) + 30s poll
- Cloudinary backup with CDN invalidate
- PWA installable (native on Chromium; soft engagement prompt on public map; richer guided sheet on iOS; manifest screenshots)
- PWA updates: `js/install.js` registers SW on all main pages; silent auto-reload on `controllerchange`; re-check on return to app (visibility/focus, 60s throttle); bump `CACHE_NAME` in `sw.js` on shell changes
- In-app user reports
