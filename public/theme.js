(() => {
  const THEME_KEY = "voxlens.theme.v1";
  const SNOW_KEY = "voxlens.theme.v1.snow";
  const THEMES = {
    muc: { label: "Mực đêm", swatches: ["#0f1117", "#191c26", "#c9a86a", "#6f9c8c"] },
    nga: { label: "Giấy ngà", swatches: ["#f3ecdc", "#fbf6ea", "#a2452f", "#5f7a5a"] },
    ngoc: { label: "Ngọc bích", swatches: ["#0c1f1d", "#12302c", "#6fd1ae", "#d8c58a"] },
    noel: { label: "Noel", swatches: ["#14070b", "#241016", "#e0474c", "#3f9d6b"] },
  };

  const toggleBtn = document.getElementById("themeToggleBtn");
  const toggleLabel = document.getElementById("themeToggleLabel");
  const toggleDot = document.getElementById("themeToggleDot");
  const menu = document.getElementById("themeMenu");
  const optionBtns = [...document.querySelectorAll("[data-app-theme]")];
  const snowMenuBtn = document.getElementById("snowToggleBtn");
  const snowQuickBtn = document.getElementById("snowQuickBtn");
  const snowLayer = document.getElementById("appSnow");

  let currentTheme = "muc";
  let snowEnabled = true;

  try {
    const savedTheme = localStorage.getItem(THEME_KEY);
    if (savedTheme && THEMES[savedTheme]) currentTheme = savedTheme;
    const savedSnow = localStorage.getItem(SNOW_KEY);
    if (savedSnow !== null) snowEnabled = savedSnow !== "false";
  } catch { /* storage may be disabled */ }

  function buildSnow() {
    if (!snowLayer || snowLayer.childElementCount) return;
    const frag = document.createDocumentFragment();
    for (let i = 0; i < 36; i++) {
      const flake = document.createElement("b");
      flake.textContent = "❄";
      flake.style.left = `${(Math.random() * 100).toFixed(2)}%`;
      flake.style.fontSize = `${(8 + Math.random() * 10).toFixed(1)}px`;
      flake.style.animationDuration = `${(8 + Math.random() * 9).toFixed(2)}s`;
      flake.style.animationDelay = `-${(Math.random() * 16).toFixed(2)}s`;
      flake.style.opacity = `${(0.28 + Math.random() * 0.34).toFixed(2)}`;
      frag.appendChild(flake);
    }
    snowLayer.appendChild(frag);
  }

  function updateSnowUi() {
    const isNoel = currentTheme === "noel";
    const active = isNoel && snowEnabled;
    if (snowLayer) {
      if (active) buildSnow();
      snowLayer.hidden = !active;
    }
    if (snowQuickBtn) {
      snowQuickBtn.hidden = !isNoel;
      snowQuickBtn.setAttribute("aria-pressed", String(snowEnabled));
      snowQuickBtn.textContent = snowEnabled ? "❄ Tuyết: Bật" : "❄ Tuyết: Tắt";
    }
    if (snowMenuBtn) {
      snowMenuBtn.hidden = !isNoel;
      snowMenuBtn.setAttribute("aria-pressed", String(snowEnabled));
      snowMenuBtn.textContent = snowEnabled ? "❄ Tuyết rơi: Bật" : "❄ Tuyết rơi: Tắt";
    }
  }

  function applyTheme(next, { persist = true, notify = true } = {}) {
    const id = THEMES[next] ? next : "muc";
    currentTheme = id;
    document.documentElement.dataset.t = id;
    document.body.dataset.t = id;
    const info = THEMES[id];
    const meta = document.getElementById("themeColorMeta");
    if (meta) meta.content = info.swatches[0];
    if (toggleLabel) toggleLabel.textContent = info.label;
    if (toggleDot) {
      toggleDot.style.background = `linear-gradient(135deg, ${info.swatches[2]} 0 55%, ${info.swatches[3]} 55%)`;
    }
    for (const btn of optionBtns) {
      const selected = btn.dataset.appTheme === id;
      btn.classList.toggle("is-active", selected);
      btn.setAttribute("aria-checked", String(selected));
    }
    updateSnowUi();
    if (persist) {
      try { localStorage.setItem(THEME_KEY, id); } catch { /* ignore */ }
    }
    if (notify) {
      window.dispatchEvent(new CustomEvent("voxlens:theme-change", { detail: { theme: id } }));
    }
  }

  function toggleSnow() {
    snowEnabled = !snowEnabled;
    try { localStorage.setItem(SNOW_KEY, String(snowEnabled)); } catch { /* ignore */ }
    updateSnowUi();
  }

  function setMenuOpen(open) {
    if (!menu || !toggleBtn) return;
    menu.hidden = !open;
    toggleBtn.setAttribute("aria-expanded", String(open));
  }

  toggleBtn?.addEventListener("click", (event) => {
    event.stopPropagation();
    setMenuOpen(menu.hidden);
  });

  for (const btn of optionBtns) {
    btn.addEventListener("click", () => {
      applyTheme(btn.dataset.appTheme);
      setMenuOpen(false);
    });
  }

  snowMenuBtn?.addEventListener("click", toggleSnow);
  snowQuickBtn?.addEventListener("click", toggleSnow);

  document.addEventListener("click", (event) => {
    if (!menu || menu.hidden) return;
    if (!menu.contains(event.target) && !toggleBtn.contains(event.target)) {
      setMenuOpen(false);
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && menu && !menu.hidden) {
      setMenuOpen(false);
      toggleBtn?.focus();
    }
  });

  applyTheme(currentTheme, { persist: false, notify: false });
  window.VoxLensTheme = { setTheme: applyTheme, getTheme: () => currentTheme };
})();
