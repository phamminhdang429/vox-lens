(() => {
  const select = document.getElementById("vieneuConfig");
  const status = document.getElementById("settingsStatus");
  const choices = new Set(["nano", "fp32", "int8"]);
  let config = "nano";
  let saveTail = Promise.resolve();

  function label(value) {
    return value === "nano" ? "v3 Nano" : `v3 Turbo ${value}`;
  }

  const nanoVoices = [
    ["Mai Anh", "Nữ · Bắc"], ["Ái Hân", "Nữ · giọng tin tức"], ["Mỹ Duyên", "Nữ · Bắc"],
    ["Trúc Ly", "Nữ · tự nhiên"], ["Xuân Tiên", "Nữ · Bắc"], ["Minh Quân", "Nam · Bắc"],
    ["Anh Khôi", "Nam · kể chuyện"], ["Đức Trí", "Nam · Bắc"], ["Hữu Quân", "Nam · tin tức"],
    ["Mạnh Dũng", "Nam · tự nhiên"], ["Adam", "Nam · tự nhiên"],
  ];
  const turboVoices = [["Mai Anh", "Nữ · Bắc"], ["Thùy Dung", "Nữ · Nam"], ["Hải Đăng", "Nam · Bắc"]];
  const nanoNames = new Set(nanoVoices.map(([name]) => name));
  const femaleNano = new Set(["Mai Anh", "Ái Hân", "Mỹ Duyên", "Trúc Ly", "Xuân Tiên"]);

  function normalizeVoice(value, selectedConfig) {
    if (!String(value || "").startsWith("vieneu:")) return value;
    const name = value.slice(7);
    if (selectedConfig === "nano") {
      if (nanoNames.has(name)) return value;
      if (name === "Thùy Dung") return "vieneu:Mỹ Duyên";
      if (name === "Hải Đăng") return "vieneu:Minh Quân";
      return `vieneu:${femaleNano.has(name) ? "Mai Anh" : "Minh Quân"}`;
    }
    if (turboVoices.some(([turboName]) => turboName === name)) return value;
    if (name === "Mỹ Duyên") return "vieneu:Thùy Dung";
    if (name === "Minh Quân" || name === "Anh Khôi" || name === "Đức Trí" || name === "Hữu Quân" || name === "Mạnh Dũng" || name === "Adam") return "vieneu:Hải Đăng";
    return "vieneu:Mai Anh";
  }

  function applyVoiceOptions(select, selectedConfig = config) {
    if (!select) return { changed: false, value: "" };
    const before = select.value;
    const normalized = normalizeVoice(before || "vieneu:Mai Anh", selectedConfig);
    const voices = selectedConfig === "nano" ? nanoVoices : turboVoices;
    const otherOptions = [...select.options].filter((option) => !option.value.startsWith("vieneu:"));
    select.replaceChildren(...voices.map(([name, detail]) => new Option(`VieNeu — ${name} (${detail})`, `vieneu:${name}`)), ...otherOptions);
    select.value = normalized;
    return { changed: before !== normalized, value: normalized, previous: before };
  }

  function set(value, { persist = true } = {}) {
    config = choices.has(value) ? value : "nano";
    if (select) select.value = config;
    window.VoxLensSettings.config = config;
    window.dispatchEvent(new CustomEvent("voxlens:vieneu-config", { detail: { config } }));
    if (persist) {
      saveTail = saveTail.then(async () => {
        status.textContent = "Đang lưu cài đặt…";
        status.dataset.kind = "busy";
        const response = await fetch("/api/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ vieneuConfig: config }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || "Không lưu được cài đặt VieNeu.");
        status.textContent = `Đã lưu: ${label(config)}`;
        status.dataset.kind = "ok";
      }).catch((err) => {
        status.textContent = err.message;
        status.dataset.kind = "error";
      });
    }
  }

  window.VoxLensSettings = {
    config,
    getVieneuConfig: () => config,
    normalizeVoice,
    setVieneuConfig: (value) => set(value),
    applyVoiceOptions,
    ready: Promise.resolve(),
  };

  if (select) {
    select.addEventListener("change", () => set(select.value));
    window.VoxLensSettings.ready = fetch("/api/settings")
      .then((response) => response.ok ? response.json() : { vieneuConfig: "nano" })
      .then((data) => {
        set(data.vieneuConfig || "nano", { persist: false });
        status.textContent = `Đang dùng mặc định: ${label(config)}`;
      })
      .catch(() => {
        set("nano", { persist: false });
        status.textContent = "Đang dùng mặc định: v3 Nano";
      });
  }

  const syncTokenInput = document.getElementById("syncToken");
  const syncButton = document.getElementById("syncNow");
  const syncStatus = document.getElementById("syncStatus");
  const syncKey = "voxlens.sync.v1";
  const readLocal = (key, fallback) => {
    try { return JSON.parse(localStorage.getItem(key) || "null") ?? fallback; } catch { return fallback; }
  };
  if (syncTokenInput && syncButton && syncStatus) {
    syncTokenInput.value = readLocal(syncKey, {}).token || "";
    syncButton.addEventListener("click", async () => {
      const token = syncTokenInput.value.trim();
      localStorage.setItem(syncKey, JSON.stringify({ token }));
      syncButton.disabled = true;
      syncStatus.textContent = "Đang đồng bộ…";
      syncStatus.dataset.kind = "busy";
      syncButton.setAttribute("aria-busy", "true");
      try {
        const now = Date.now();
        const history = readLocal("voxlens.history.v1", []);
        const readerPrefs = readLocal("voxlens.reader.prefs.v1", {});
        const appPrefs = readLocal("voxlens.prefs.v1", {});
        const headers = { "Content-Type": "application/json" };
        if (token) headers["X-VoxLens-Sync-Token"] = token;
        const response = await fetch("/api/sync/snapshot", {
          method: "POST",
          headers,
          body: JSON.stringify({ data: {
            progress: {},
            history: Array.isArray(history) ? history : [],
            prefs: [
              { key: "readerPrefs", value: readerPrefs && typeof readerPrefs === "object" && !Array.isArray(readerPrefs) ? readerPrefs : {}, updatedAt: now },
              { key: "appPrefs", value: appPrefs && typeof appPrefs === "object" && !Array.isArray(appPrefs) ? appPrefs : {}, updatedAt: now },
            ],
          } }),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || `Đồng bộ thất bại (${response.status}).`);
        const mergedHistory = new Map();
        for (const item of [...(Array.isArray(history) ? history : []), ...(Array.isArray(result.data?.history) ? result.data.history : [])]) {
          if (!item || typeof item.text !== "string" || !item.text.trim()) continue;
          const text = item.text.trim();
          const old = mergedHistory.get(text);
          if (!old || Number(item.ts) > Number(old.ts)) mergedHistory.set(text, { text, ts: item.ts });
        }
        localStorage.setItem("voxlens.history.v1", JSON.stringify([...mergedHistory.values()].sort((a, b) => Number(b.ts) - Number(a.ts)).slice(0, 100)));
        const returnedPrefs = new Map((Array.isArray(result.data?.prefs) ? result.data.prefs : []).filter((item) => item && typeof item.key === "string").map((item) => [item.key, item.value]));
        for (const [key, localKey] of [["readerPrefs", "voxlens.reader.prefs.v1"], ["appPrefs", "voxlens.prefs.v1"]]) {
          const value = returnedPrefs.get(key);
          if (value && typeof value === "object" && !Array.isArray(value)) {
            const current = readLocal(localKey, {});
            localStorage.setItem(localKey, JSON.stringify({ ...(current && typeof current === "object" && !Array.isArray(current) ? current : {}), ...value }));
          }
        }
        syncStatus.textContent = "Đã đồng bộ";
        syncStatus.dataset.kind = "ok";
      } catch (err) {
        syncStatus.textContent = err.message || "Không thể đồng bộ.";
        syncStatus.dataset.kind = "error";
      } finally {
        syncButton.disabled = false;
        syncButton.removeAttribute("aria-busy");
      }
    });
  }
})();
