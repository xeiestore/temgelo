// Tem Gelo? – PWA install helper
(function () {
  let deferredPrompt = null;
  const listeners = new Set();

  const DISMISS_KEY = "temgelo_install_dismissed_at";
  const COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
  const ENGAGE_TIME_MS = 30000; // 30s on map

  let softPromptShownThisSession = false;
  let engagementArmed = false;
  let mapVisibleSince = 0;
  let interacted = false;
  let softTimer = null;

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e;
    listeners.forEach((fn) => {
      try {
        fn(true);
      } catch (_) {}
    });
  });

  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    hideSoftPrompt();
    hideInstallSheet();
    listeners.forEach((fn) => {
      try {
        fn(false);
      } catch (_) {}
    });
  });

  function isStandalone() {
    return (
      window.matchMedia("(display-mode: standalone)").matches ||
      window.navigator.standalone === true
    );
  }

  function isIos() {
    return /iphone|ipad|ipod/i.test(navigator.userAgent);
  }

  function isSafari() {
    const ua = navigator.userAgent;
    return /safari/i.test(ua) && !/crios|fxios|edgios|opios|chrome|android/i.test(ua);
  }

  function isOnSellerOrAdmin() {
    const path = (location.pathname || "").toLowerCase();
    return /seller\.html|admin\.html|stock\.html|profile\.html|anunciar\.html/.test(path);
  }

  function isOnCooldown() {
    try {
      const raw = localStorage.getItem(DISMISS_KEY);
      if (!raw) return false;
      const ts = parseInt(raw, 10);
      if (!Number.isFinite(ts)) return false;
      return Date.now() - ts < COOLDOWN_MS;
    } catch (_) {
      return false;
    }
  }

  function setDismissed() {
    try {
      localStorage.setItem(DISMISS_KEY, String(Date.now()));
    } catch (_) {}
  }

  function ensureInstallSheet() {
    let el = document.getElementById("temgelo-install-sheet");
    if (el) return el;

    el = document.createElement("div");
    el.id = "temgelo-install-sheet";
    el.className = "install-sheet hidden";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.setAttribute("aria-labelledby", "temgelo-install-title");
    el.innerHTML =
      '<div class="install-sheet-backdrop" data-close="1"></div>' +
      '<div class="install-sheet-card">' +
      '  <div class="install-sheet-head">' +
      '    <h3 id="temgelo-install-title">Instalar Tem Gelo?</h3>' +
      '    <button type="button" class="install-sheet-close" data-close="1" aria-label="Fechar">×</button>' +
      "  </div>" +
      '  <div class="install-sheet-body" id="temgelo-install-body"></div>' +
      '  <div class="install-sheet-actions">' +
      '    <button type="button" class="btn btn-ghost" data-close="1">Fechar</button>' +
      "  </div>" +
      "</div>";
    document.body.appendChild(el);

    el.addEventListener("click", (e) => {
      if (e.target && e.target.getAttribute("data-close") === "1") {
        hideInstallSheet();
      }
    });
    return el;
  }

  function hideInstallSheet() {
    const el = document.getElementById("temgelo-install-sheet");
    if (el) el.classList.add("hidden");
  }

  function showIosInstallSheet() {
    const el = ensureInstallSheet();
    const body = document.getElementById("temgelo-install-body");
    const inSafari = isSafari();
    body.innerHTML =
      '<p class="install-sheet-lead">' +
      (inSafari
        ? "No iPhone/iPad a instalação é feita pelo Safari (a Apple não permite o botão automático «Instalar»)."
        : "Abra este site no <strong>Safari</strong> para adicionar ao ecrã principal. Noutros browsers do iPhone o atalho pode não funcionar.") +
      "</p>" +
      '<ol class="install-steps install-steps-visual">' +
      '  <li><span class="step-num">1</span><span class="step-content">' +
      "    <span class=\"step-title\">Toque em <strong>Partilhar</strong></span>" +
      '    <span class="step-detail">Ícone ' +
      '<svg class="share-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M16 5l-1.4 1.4 1.6 1.6H9v2h7.2l-1.6 1.6L16 13l4-4-4-4zM4 19h12v-6h2v6c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V7c0-1.1.9-2 2-2h6v2H4v12z"/></svg>' +
      " na barra inferior (ou superior do Safari).</span>" +
      "  </span></li>" +
      '  <li><span class="step-num">2</span><span class="step-content">' +
      '    <span class="step-title">Escolha <strong>«Adicionar ao Ecrã Principal»</strong></span>' +
      '    <span class="step-detail">Desça a lista de opções até encontrar este item.</span>' +
      "  </span></li>" +
      '  <li><span class="step-num">3</span><span class="step-content">' +
      '    <span class="step-title">Toque em <strong>Adicionar</strong></span>' +
      '    <span class="step-detail">O ícone Tem Gelo? fica no ecrã inicial e abre em ecrã completo.</span>' +
      "  </span></li>" +
      "</ol>" +
      '<p class="install-sheet-note">É o único método que a Apple permite para apps web.</p>';
    el.classList.remove("hidden");
  }

  function showGenericInstallSheet() {
    const el = ensureInstallSheet();
    const body = document.getElementById("temgelo-install-body");
    body.innerHTML =
      '<p class="install-sheet-lead">Para instalar Tem Gelo? neste dispositivo:</p>' +
      '<ul class="install-steps-plain">' +
      "  <li><strong>Chrome / Edge:</strong> menu ⋮ → «Instalar aplicação» ou «Adicionar ao ecrã principal».</li>" +
      "  <li><strong>Firefox:</strong> menu → «Instalar» (se disponível).</li>" +
      "  <li>Evite modo anónimo / privado — o navegador pode bloquear a instalação.</li>" +
      "</ul>";
    el.classList.remove("hidden");
  }

  // ---------- Soft engagement prompt (bottom sheet) ----------
  function ensureSoftPrompt() {
    let el = document.getElementById("temgelo-soft-install");
    if (el) return el;

    el = document.createElement("div");
    el.id = "temgelo-soft-install";
    el.className = "install-sheet soft-install-sheet hidden";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.setAttribute("aria-labelledby", "temgelo-soft-title");
    el.innerHTML =
      '<div class="install-sheet-backdrop" data-soft-close="1"></div>' +
      '<div class="install-sheet-card soft-install-card">' +
      '  <div class="install-sheet-head">' +
      '    <h3 id="temgelo-soft-title">Instalar Tem Gelo?</h3>' +
      '    <button type="button" class="install-sheet-close" data-soft-close="1" aria-label="Fechar">×</button>' +
      "  </div>" +
      '  <p class="install-sheet-lead soft-install-lead">Acesso rápido ao mapa e ao stock — funciona offline e parece uma app nativa.</p>' +
      '  <div class="install-sheet-actions soft-install-actions">' +
      '    <button type="button" class="btn btn-ghost" data-soft-close="1">Agora não</button>' +
      '    <button type="button" class="btn btn-primary" id="temgelo-soft-install-btn">Instalar</button>' +
      "  </div>" +
      "</div>";
    document.body.appendChild(el);

    el.addEventListener("click", (e) => {
      if (e.target && e.target.getAttribute("data-soft-close") === "1") {
        dismissSoftPrompt();
      }
    });
    const btn = el.querySelector("#temgelo-soft-install-btn");
    if (btn) {
      btn.addEventListener("click", async () => {
        hideSoftPrompt();
        softPromptShownThisSession = true;
        await window.temGeloInstall.promptInstall();
      });
    }
    return el;
  }

  function hideSoftPrompt() {
    const el = document.getElementById("temgelo-soft-install");
    if (el) el.classList.add("hidden");
  }

  function dismissSoftPrompt() {
    setDismissed();
    softPromptShownThisSession = true;
    hideSoftPrompt();
  }

  function canShowSoftPrompt() {
    if (isStandalone()) return false;
    if (isOnSellerOrAdmin()) return false;
    if (softPromptShownThisSession) return false;
    if (isOnCooldown()) return false;
    return true;
  }

  function tryShowSoftPrompt() {
    if (!canShowSoftPrompt()) return;
    softPromptShownThisSession = true;
    const el = ensureSoftPrompt();
    el.classList.remove("hidden");
  }

  function markInteracted() {
    if (interacted) return;
    interacted = true;
    maybeTriggerSoft();
  }

  function maybeTriggerSoft() {
    if (!engagementArmed) return;
    if (interacted) {
      tryShowSoftPrompt();
      return;
    }
    if (mapVisibleSince && Date.now() - mapVisibleSince >= ENGAGE_TIME_MS) {
      tryShowSoftPrompt();
    }
  }

  function startEngagementTracking() {
    if (engagementArmed || isStandalone() || isOnSellerOrAdmin()) return;
    engagementArmed = true;
    mapVisibleSince = Date.now();

    softTimer = window.setInterval(() => {
      maybeTriggerSoft();
      if (softPromptShownThisSession || isStandalone()) {
        if (softTimer) {
          clearInterval(softTimer);
          softTimer = null;
        }
      }
    }, 5000);

    // Map interaction hooks (Leaflet exposes map on window only if we attach;
    // listen on document for custom events + DOM map container gestures)
    const mapEl = document.getElementById("map");
    if (mapEl) {
      const onceInteract = () => markInteracted();
      mapEl.addEventListener("touchstart", onceInteract, { once: true, passive: true });
      mapEl.addEventListener("mousedown", onceInteract, { once: true });
      mapEl.addEventListener("wheel", onceInteract, { once: true, passive: true });
    }

    // Leaflet events if map is already created and exposed later
    document.addEventListener(
      "temgelo:map-ready",
      (ev) => {
        const m = ev && ev.detail && ev.detail.map;
        if (!m || typeof m.on !== "function") return;
        const onMove = () => markInteracted();
        m.on("moveend", onMove);
        m.on("zoomend", onMove);
      },
      { once: true }
    );

    // Fallback: poll briefly for global map variable used by app.js
    let tries = 0;
    const poll = window.setInterval(() => {
      tries += 1;
      try {
        // app.js uses module-scoped `map`; also check window.map
        if (typeof window.map !== "undefined" && window.map && typeof window.map.on === "function") {
          window.map.on("moveend", markInteracted);
          window.map.on("zoomend", markInteracted);
          clearInterval(poll);
        }
      } catch (_) {}
      if (tries > 40) clearInterval(poll);
    }, 500);
  }

  // Public API
  window.temGeloInstall = {
    canPrompt() {
      return !!deferredPrompt;
    },
    isStandalone,
    isIos,
    onAvailability(fn) {
      if (typeof fn === "function") {
        listeners.add(fn);
        fn(!!deferredPrompt && !isStandalone());
      }
      return () => listeners.delete(fn);
    },
    async promptInstall() {
      if (isStandalone()) {
        alert("A app já está instalada neste dispositivo.");
        return false;
      }
      // Android / desktop Chromium: native install prompt when available
      if (deferredPrompt) {
        deferredPrompt.prompt();
        const choice = await deferredPrompt.userChoice.catch(() => null);
        deferredPrompt = null;
        return !!(choice && choice.outcome === "accepted");
      }
      // iOS: no beforeinstallprompt — guided sheet only (Apple restriction)
      if (isIos()) {
        showIosInstallSheet();
        return false;
      }
      showGenericInstallSheet();
      return false;
    },
    /** Start soft engagement tracking (call once from public map page). */
    armSoftPrompt() {
      startEngagementTracking();
    },
    markMapInteraction() {
      markInteracted();
    }
  };

  // Auto-arm on public index when DOM ready
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      if (!isOnSellerOrAdmin()) startEngagementTracking();
    });
  } else if (!isOnSellerOrAdmin()) {
    startEngagementTracking();
  }

  // --- Service worker: register on all pages + silent auto-reload on update ---
  // New SW activates via skipWaiting; client reloads once on controllerchange.
  // Also re-checks on return to the app (visibility / focus), throttled.
  if ("serviceWorker" in navigator) {
    const UPDATE_THROTTLE_MS = 60 * 1000;
    let lastUpdateCheck = 0;
    let refreshing = false;
    let hadController = !!navigator.serviceWorker.controller;

    function checkForUpdate(reg) {
      const now = Date.now();
      if (now - lastUpdateCheck < UPDATE_THROTTLE_MS) return;
      lastUpdateCheck = now;
      reg.update().catch(function () {});
    }

    navigator.serviceWorker.addEventListener("controllerchange", function () {
      if (refreshing) return;
      // First install: SW just took control — do not reload
      if (!hadController) {
        hadController = true;
        return;
      }
      refreshing = true;
      location.reload();
    });

    window.addEventListener("load", function () {
      navigator.serviceWorker
        .register("./sw.js", { updateViaCache: "none" })
        .then(function (reg) {
          checkForUpdate(reg);

          document.addEventListener("visibilitychange", function () {
            if (document.visibilityState === "visible") checkForUpdate(reg);
          });
          window.addEventListener("focus", function () {
            checkForUpdate(reg);
          });

          if (reg.waiting) {
            reg.waiting.postMessage({ type: "SKIP_WAITING" });
          }
          reg.addEventListener("updatefound", function () {
            var nw = reg.installing;
            if (!nw) return;
            nw.addEventListener("statechange", function () {
              if (nw.state === "installed" && navigator.serviceWorker.controller) {
                nw.postMessage({ type: "SKIP_WAITING" });
              }
            });
          });
        })
        .catch(function (err) {
          console.warn("SW registration failed:", err);
        });
    });
  }
})();
