(() => {
  const byId = (id) => document.getElementById(id);
  const audio = byId("playerAudio");
  const views = {
    list: byId("libraryListView"),
    detail: byId("storyDetail"),
    player: byId("playerView"),
  };
  const els = {
    storyTitle: byId("playerStoryTitle"),
    chapterTitle: byId("playerChapterTitle"),
    chapterMeta: byId("playerChapterMeta"),
    playPause: byId("playerPlayPause"),
    prev: byId("chapterPrev"),
    next: byId("chapterNext"),
    seek: byId("playerSeek"),
    time: byId("playerTimeLabel"),
    voice: byId("playerVoice"),
    speedVal: byId("playerSpeedVal"),
    speedDown: byId("playerSpeedDown"),
    speedUp: byId("playerSpeedUp"),
    sleepTimer: byId("playerSleepTimer"),
    sleepStatus: byId("playerSleepStatus"),
    autoScroll: byId("playerAutoScroll"),
    segments: byId("playerSegments"),
    status: byId("playerStatus"),
    fallbackNotice: byId("playerFallbackNotice"),
    slowNotice: byId("playerSlowNotice"),
    slowText: byId("playerSlowText"),
    switchGtts: byId("playerSwitchGtts"),
    fallbackText: byId("playerFallbackText"),
    error: byId("playerError"),
    errorText: byId("playerErrorText"),
    retry: byId("playerRetryBtn"),
    conflict: byId("playerConflictNotice"),
    conflictText: byId("playerConflictText"),
    reload: byId("playerReloadBtn"),
    actual: byId("playerVoiceActual"),
    monitor: byId("playerMonitor"),
    sentence: byId("playerCurrentSentence"),
    back: byId("playerBack"),
  };

  // Đệm trước theo thời lượng audio thật (không chỉ đếm đoạn), luôn giữ tối thiểu
  // 5 đoạn kế và tạo nền cả phần còn lại của chương khi engine theo kịp.
  const PREFETCH_MIN_AHEAD = 5;
  const BUFFER_TARGET_MS = 80000;
  const PREFETCH_CONCURRENCY = 4;
  const PREFETCH_RETRY_MS = 2000;
  // Chuẩn bị đầu chương sau khoảng 60–90 giây audio để chuyển chương không khựng.
  const NEXT_CHAPTER_PREFETCH = 15;
  const PREBUFFER_SAFETY = 1.15;
  const NEXT_CHAPTER_TARGET_MS = 30000;
  const UNDERRUN_MS = 800;
  const SAVE_INTERVAL_MS = 5000;
  const MIN_SPEED = 0.5;
  const MAX_SPEED = 2;
  const SPEED_STEP = 0.05;
  const normalizeSpeed = (value) => {
    const n = Number(value);
    const clamped = Number.isFinite(n) ? Math.min(MAX_SPEED, Math.max(MIN_SPEED, n)) : 1;
    const steps = Math.round(clamped / SPEED_STEP);
    return Math.round(steps * SPEED_STEP * 100) / 100;
  };
  const formatSpeed = (value) => `${Number(value.toFixed(2))}×`;
  function renderSpeed() {
    if (els.speedVal) els.speedVal.textContent = formatSpeed(state.speed);
    if (els.speedDown) els.speedDown.disabled = state.speed <= MIN_SPEED;
    if (els.speedUp) els.speedUp.disabled = state.speed >= MAX_SPEED;
  }

  audio.preservesPitch = true;
  audio.mozPreservesPitch = true;
  audio.webkitPreservesPitch = true;

  let timingSeq = 0;
  function clientTiming(kind, data = {}) {
    try {
      fetch("/api/library/timing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, data: { ...data, clientAt: Date.now() } }),
        keepalive: true,
      }).catch(() => {});
    } catch {
      /* log lỗi không làm gián đoạn phát */
    }
  }

  function notePlayWait(reason, extra = {}) {
    if (state.playWait) return;
    state.playWait = {
      reason,
      startedAt: performance.now(),
      chapterId: state.chapter?.id || null,
      segIndex: state.segIndex,
      ...extra,
    };
  }

  function resetPlayWait(reason, extra = {}) {
    state.playWait = {
      reason,
      startedAt: performance.now(),
      chapterId: state.chapter?.id || null,
      segIndex: state.segIndex,
      ...extra,
    };
  }

  function finishPlayWait() {
    const wait = state.playWait;
    if (!wait) return;
    state.playWait = null;
    const ms = Math.round(performance.now() - wait.startedAt);
    if (ms < 30) return;
    clientTiming("play-gap", {
      ms,
      reason: wait.reason,
      chapterId: state.chapter?.id || null,
      segIndex: state.segIndex,
      fromSeg: wait.segIndex,
      segments: state.segments.length,
      prepared: [...state.prepared.keys()],
      inflight: [...state.inflight.keys()],
      inflightLabels: [...state.inflightLabels.entries()],
      nextPrepared: state.nextPreload ? [...state.nextPreload.prepared.keys()] : null,
      nextInflight: state.nextPreload ? [...state.nextPreload.inflight.keys()] : null,
      backgroundInFlight: state.backgroundInFlight,
      requestedVoice: state.requestedVoice,
      actualVoice: actualKey(),
      speed: state.speed,
      slow: state.monitor.slow,
      waitFor: wait.waitFor ?? null,
    });
  }

  const state = {
    active: false,
    story: null,
    chapters: [],
    chapterIndex: -1,
    chapter: null,
    content: null,
    segments: [],
    text: "",
    segIndex: 0,
    requestedVoice: els.voice.value || "vieneu:Mai Anh",
    actualVoice: null,
    speed: 1,
    wantsPlay: false,
    token: 0,
    navSeq: 0,
    pendingTarget: null,
    prepared: new Map(),
    inflight: new Map(),
    inflightLabels: new Map(),
    prefetchFailures: new Map(),
    prefetchTimer: null,
    prefetchScheduled: false,
    backgroundInFlight: false,
    nextChapterQueued: false,
    aborters: new Set(),
    nextPreload: null,
    rev: 0,
    session: { rev: 0, conflict: false },
    readThroughPosition: 0,
    chaptersProgress: {},
    conflict: null,
    saveQueue: Promise.resolve(),
    saveError: "",
    waitStartAt: null,
    monitor: { samples: [], waits: [], slow: false, slowKey: null, slowReason: "" },
    error: null,
    autoSaveTimer: null,
    waitingTick: null,
    progressEvent: 0,
    sleepMode: "off",
    sleepEndAt: null,
    sleepTick: null,
    autoScrollPausedUntil: 0,
    activeSegIndex: -1,
    playWait: null,
    prebuffer: null,
    prebufferWait: false,
  };

  function setStatus(message, kind = "") {
    els.status.textContent = message;
    els.status.className = "status" + (kind ? " " + kind : "");
  }

  function escapeMessage(err) {
    return err?.message || String(err || "Lỗi không rõ");
  }

  function showView(name) {
    for (const [key, view] of Object.entries(views)) {
      view.classList.toggle("hidden", key !== name);
    }
    if (name === "player") window.scrollTo(0, 0);
  }

  function fmtCount(n) {
    return Number(n || 0).toLocaleString("vi-VN");
  }

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }

  function chapterById(id) {
    return state.chapters.findIndex((c) => c.id === id);
  }

  function currentChapterProgress() {
    if (!state.chapter) return null;
    if (!state.chaptersProgress[state.chapter.id]) {
      state.chaptersProgress[state.chapter.id] = { charOffset: 0, heard: {} };
    }
    return state.chaptersProgress[state.chapter.id];
  }

  /* ---------- Kết nối mạng có huỷ ---------- */

  async function fetchJson(url, options, token, label = "") {
    const controller = new AbortController();
    const entry = { controller, label };
    state.aborters.add(entry);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      if (err?.name === "AbortError") {
        const abortErr = new Error("Đã huỷ yêu cầu.");
        abortErr.aborted = true;
        throw abortErr;
      }
      throw new Error("Không kết nối được máy chủ VoxLens. Kiểm tra server còn chạy không.");
    } finally {
      state.aborters.delete(entry);
    }
  }

  function abortRequests(predicate) {
    for (const entry of Array.from(state.aborters)) {
      if (!predicate || predicate(entry)) {
        try {
          entry.controller.abort();
        } catch {
          /* bỏ qua */
        }
        state.aborters.delete(entry);
      }
    }
  }

  function revokePrepared(map) {
    for (const entry of map.values()) {
      if (entry?.url) URL.revokeObjectURL(entry.url);
    }
    map.clear();
  }

  function clearNextPreload() {
    if (!state.nextPreload) return;
    for (const entry of state.nextPreload.prepared.values()) {
      if (entry?.url) URL.revokeObjectURL(entry.url);
    }
    state.nextPreload = null;
  }

  function cancelNextPreload() {
    for (const entry of Array.from(state.aborters)) {
      if (entry.label === "next") {
        try {
          entry.controller.abort();
        } catch {
          /* bỏ qua */
        }
        state.aborters.delete(entry);
      }
    }
    clearNextPreload();
  }

  // Bắt đầu một thế hệ mới: mọi kết quả của thế hệ cũ sẽ bị bỏ qua và không phát.
  function beginGeneration({ keepMonitor = false } = {}) {
    state.token++;
    abortRequests();
    state.inflight.clear();
    state.inflightLabels.clear();
    state.backgroundInFlight = false;
    state.prebuffer = null;
    state.prebufferWait = false;
    state.prefetchFailures.clear();
    if (state.prefetchTimer) {
      clearTimeout(state.prefetchTimer);
      state.prefetchTimer = null;
    }
    state.prepared.forEach((entry) => entry?.url && URL.revokeObjectURL(entry.url));
    state.prepared.clear();
    clearNextPreload();
    stopAudio();
    state.audio = null;
    state.error = null;
    els.error.classList.add("hidden");
    hideSlowNotice();
    if (!keepMonitor) resetMonitor();
    return state.token;
  }

  function stopAudio() {
    state.audioToken = null;
    state.audioSegIndex = -1;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  }

  /* ---------- Chuẩn bị audio từng đoạn ---------- */

  function actualKey() {
    return state.actualVoice ? `${state.actualVoice.engine}:${state.actualVoice.voice}` : "";
  }

  function voiceLabelOf(engine, voice) {
    if (engine === "vieneu") return `VieNeu ${voice}`;
    if (engine === "edge") return `Edge ${voice === "vi-VN-HoaiMyNeural" ? "Hoài My" : voice === "vi-VN-NamMinhNeural" ? "Nam Minh" : voice}`;
    if (engine === "gtts") return "gTTS (Google tiếng Việt)";
    return `${engine}:${voice}`;
  }

  function requestedLabel(raw = state.requestedVoice) {
    if (raw === "gtts") return "gTTS (Google tiếng Việt)";
    const idx = raw.indexOf(":");
    return idx > 0 ? voiceLabelOf(raw.slice(0, idx), raw.slice(idx + 1)) : voiceLabelOf("edge", raw);
  }

  function decodeBase64(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  async function requestSegment(index, token, chapterContent, map, inflight, label) {
    if (token !== state.token || state.conflict) return null;
    const existing = map.get(index);
    if (existing) return existing;
    if (inflight.has(index)) return inflight.get(index);
    const segment = chapterContent.segments[index];
    const requestId = `c${Date.now().toString(36)}-${++timingSeq}`;
    const task = (async () => {
      const entry = { controller: new AbortController(), requestedVoice: state.requestedVoice, label, requestId };
      state.aborters.add(entry);
      let priority;
      if (label === "background") priority = 2;
      else if (label === "next") priority = 3;
      else if (index <= state.segIndex) priority = 0;
      else if (index < state.segIndex + PREFETCH_MIN_AHEAD) priority = 1;
      else priority = 2;
      const startedAt = performance.now();
      clientTiming("seg-request", {
        requestId,
        segIndex: index,
        label,
        priority,
        chapterId: state.chapter?.id || chapterContent.chapterId || null,
        voice: state.requestedVoice,
        chars: segment.text.length,
        prepared: [...state.prepared.keys()],
        inflight: [...state.inflight.keys()],
        nextPrepared: state.nextPreload ? [...state.nextPreload.prepared.keys()] : null,
        slow: state.monitor.slow,
      });
      try {
        const res = await fetch("/api/library/tts/segment", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: segment.text,
            voice: state.requestedVoice,
            vieneuConfig: window.VoxLensSettings?.getVieneuConfig?.() || "nano",
            requestId,
            priority,
          }),
          signal: entry.controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        const responseMs = Math.round(performance.now() - startedAt);
        if (token !== state.token) {
          clientTiming("seg-stale", { requestId, segIndex: index, label, responseMs });
          return null;
        }
        if (!res.ok) {
          clientTiming("seg-error", {
            requestId, segIndex: index, label, responseMs, status: res.status,
            code: data.code || "tts_error", error: data.error || "",
          });
          const err = new Error(data.error || `Máy chủ trả lỗi HTTP ${res.status}.`);
          err.code = data.code || "tts_error";
          throw err;
        }
        clientTiming("seg-response", {
          requestId, segIndex: index, label, responseMs,
          cached: Boolean(data.cached), serverSynthMs: data.synthMs,
          queueWaitMs: data.queueWaitMs || 0, queue: data.queue || null,
          durationMs: data.durationMs, engine: data.engine, voice: data.voice,
          fallback: Boolean(data.fallback), attempts: data.attempts,
          chars: segment.text.length,
        });
        const blob = new Blob([decodeBase64(data.audio)], { type: "audio/mpeg" });
        const url = URL.createObjectURL(blob);
        if (token !== state.token) {
          URL.revokeObjectURL(url);
          return null;
        }
        const meta = {
          requestId,
          engine: data.engine,
          voice: data.voice,
          label: data.engineLabel || voiceLabelOf(data.engine, data.voice),
          requestedVoice: data.requestedVoice,
          durationMs: data.durationMs,
          cached: Boolean(data.cached),
          synthMs: Number(data.synthMs) || 0,
          queueWaitMs: Number(data.queueWaitMs) || 0,
          fallback: Boolean(data.fallback),
          fallbackReason: data.fallbackReason || null,
          retried: Boolean(data.retried),
        };
        const ready = { index, url, meta, text: segment.text };
        map.set(index, ready);
        if (map === state.prepared) state.prepared.set(index, ready);
        addSample(meta);
        return ready;
      } catch (err) {
        if (err?.name === "AbortError" || err?.aborted) {
          clientTiming("seg-aborted", { requestId, segIndex: index, label, responseMs: Math.round(performance.now() - startedAt) });
          return null;
        }
        if (token === state.token && /Failed to fetch|NetworkError|load failed/i.test(String(err?.message))) {
          throw new Error("Không kết nối được máy chủ VoxLens. Kiểm tra server còn chạy không.");
        }
        throw err;
      } finally {
        state.aborters.delete(entry);
        if (inflight.get(index) === task) inflight.delete(index);
        if (inflight === state.inflight && state.inflightLabels.get(index) === label) state.inflightLabels.delete(index);
      }
    })();
    inflight.set(index, task);
    if (inflight === state.inflight) state.inflightLabels.set(index, label);
    try {
      return await task;
    } finally {
      if (inflight.get(index) === task) inflight.delete(index);
      if (inflight === state.inflight && state.inflightLabels.get(index) === label) state.inflightLabels.delete(index);
    }
  }

  function getPrepared(index, token) {
    if (token !== state.token) return Promise.resolve(null);
    return requestSegment(index, token, state.content, state.prepared, state.inflight, "current");
  }

  function estimateSegmentMs(seg) {
    return Math.max(1200, Math.round(String(seg?.text || "").length * 75));
  }

  function inflightNearCount() {
    let n = 0;
    for (const idx of state.inflight.keys()) {
      const label = state.inflightLabels.get(idx);
      if (label !== "background" && label !== "next") n++;
    }
    return n;
  }

  // Thống kê đệm chương hiện tại: thời lượng audio còn phát được (gồm đoạn đang phát,
  // các đoạn đã có sẵn và ước lượng các đoạn đang tạo) + số đoạn kế đã/đang chuẩn bị.
  function nearBufferStats(token) {
    const last = state.segments.length - 1;
    let bufferedMs = 0;
    let ahead = 0;
    if (state.audio && state.audioToken === token && state.audioSegIndex === state.segIndex) {
      const durMs = Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration * 1000
        : (state.audio.meta?.durationMs || estimateSegmentMs(state.segments[state.segIndex]));
      bufferedMs += Math.max(0, durMs - (audio.currentTime || 0) * 1000);
    } else if (state.prepared.has(state.segIndex)) {
      bufferedMs += state.prepared.get(state.segIndex).meta?.durationMs || estimateSegmentMs(state.segments[state.segIndex]);
    } else if (state.inflight.has(state.segIndex)) {
      bufferedMs += estimateSegmentMs(state.segments[state.segIndex]);
    }
    for (let i = state.segIndex + 1; i <= last; i++) {
      if (state.prepared.has(i)) {
        bufferedMs += state.prepared.get(i).meta?.durationMs || estimateSegmentMs(state.segments[i]);
        ahead++;
      } else if (state.inflight.has(i)) {
        bufferedMs += estimateSegmentMs(state.segments[i]);
        ahead++;
      }
    }
    return { bufferedMs, ahead };
  }

  function schedulePrefetch(token, delay = 0) {
    if (token !== state.token) return;
    if (delay > 0) {
      if (state.prefetchTimer) return;
      state.prefetchTimer = setTimeout(() => {
        state.prefetchTimer = null;
        if (token === state.token) prefetchWindow(token);
      }, delay);
      return;
    }
    if (state.prefetchScheduled) return;
    state.prefetchScheduled = true;
    queueMicrotask(() => {
      state.prefetchScheduled = false;
      if (token === state.token) prefetchWindow(token);
    });
  }

  function prefetchWindow(token) {
    if (token !== state.token || !state.content || state.conflict) return;
    const last = state.segments.length - 1;
    // Đoạn đã phát qua không giữ blob URL nữa để không phình bộ nhớ.
    for (const idx of Array.from(state.prepared.keys())) {
      if (idx < state.segIndex) {
        const old = state.prepared.get(idx);
        if (old?.url) URL.revokeObjectURL(old.url);
        state.prepared.delete(idx);
      }
    }
    const stats = nearBufferStats(token);
    let activeNear = inflightNearCount();
    for (let i = state.segIndex; i <= last; i++) {
      if (stats.bufferedMs >= BUFFER_TARGET_MS && stats.ahead >= PREFETCH_MIN_AHEAD) break;
      if (state.prepared.has(i) || state.inflight.has(i)) continue;
      const failedAt = state.prefetchFailures.get(i);
      if (failedAt && Date.now() - failedAt < PREFETCH_RETRY_MS) continue;
      if (activeNear >= PREFETCH_CONCURRENCY) break;
      activeNear++;
      stats.bufferedMs += estimateSegmentMs(state.segments[i]);
      if (i > state.segIndex) stats.ahead++;
      state.prefetchFailures.delete(i);
      const task = requestSegment(i, token, state.content, state.prepared, state.inflight, "current");
      task.then(() => {
        state.prefetchFailures.delete(i);
        if (token === state.token) schedulePrefetch(token);
      }).catch(() => {
        state.prefetchFailures.set(i, Date.now());
        if (token === state.token) schedulePrefetch(token, PREFETCH_RETRY_MS + 500);
      });
    }
    // Hàng đợi ưu tiên: đoạn sắp phát (0/1) luôn đi trước phần còn lại của chương (2),
    // rồi mới tới chương sau (3). Không huỷ nền khi engine chậm hay tạm dừng.
    maybeStartBackground(token, stats);
    maybePrefetchNextChapter(token);
  }

  function allCurrentPrepared(token) {
    if (token !== state.token || !state.content) return false;
    const last = state.segments.length - 1;
    for (let i = state.segIndex; i <= last; i++) {
      if (!state.prepared.has(i) && !state.inflight.has(i)) return false;
    }
    return true;
  }

  function nearBufferReady(token) {
    if (token !== state.token || !state.content) return false;
    const last = state.segments.length - 1;
    let allReady = true;
    for (let i = state.segIndex; i <= last; i++) {
      if (!state.prepared.has(i)) {
        allReady = false;
        break;
      }
    }
    if (allReady) return true;
    const stats = nearBufferStats(token);
    return stats.bufferedMs >= Math.min(BUFFER_TARGET_MS, 80_000) && stats.ahead >= PREFETCH_MIN_AHEAD;
  }

  function nextPreloadNeedsHead(token) {
    const p = state.nextPreload;
    if (!p || p.token !== token || !p.content || p.headDone) return false;
    return p.prepared.size < Math.min(NEXT_CHAPTER_PREFETCH, p.content.segments.length);
  }

  // Tạo nền phần còn lại của chương khi đệm gần đã đủ. Nhường lượt cho đầu chương
  // sau (60–90 giây audio) để chuyển chương không khựng; vẫn tiếp tục khi đang tạm dừng.
  function maybeStartBackground(token, stats) {
    if (token !== state.token || !state.content || state.conflict) return;
    if (state.backgroundInFlight) return;
    if (stats.bufferedMs < BUFFER_TARGET_MS || stats.ahead < PREFETCH_MIN_AHEAD) return;
    if (nextPreloadNeedsHead(token)) return;
    const last = state.segments.length - 1;
    let idx = -1;
    for (let i = state.segIndex; i <= last; i++) {
      if (!state.prepared.has(i) && !state.inflight.has(i)) {
        idx = i;
        break;
      }
    }
    if (idx < 0) return;
    const failedAt = state.prefetchFailures.get(idx);
    if (failedAt && Date.now() - failedAt < PREFETCH_RETRY_MS) return;
    state.backgroundInFlight = true;
    clientTiming("background-start", {
      segIndex: idx,
      bufferedMs: Math.round(stats.bufferedMs),
      prepared: [...state.prepared.keys()],
    });
    requestSegment(idx, token, state.content, state.prepared, state.inflight, "background")
      .then(() => {
        state.prefetchFailures.delete(idx);
        state.backgroundInFlight = false;
        if (token === state.token) schedulePrefetch(token);
      })
      .catch(() => {
        state.backgroundInFlight = false;
        state.prefetchFailures.set(idx, Date.now());
        if (token === state.token) schedulePrefetch(token, PREFETCH_RETRY_MS + 500);
      });
  }

  function bufferReadyForPrefetch(token) {
    return nearBufferReady(token);
  }

  function canPrefetchNextChapter(token) {
    // Đầu chương sau có priority 3, luôn nhường đoạn sắp phát của chương hiện tại (0/1/2).
    return nearBufferReady(token);
  }

  async function fillNextHead(preload, token) {
    if (preload.running || preload.headDone || !preload.content) return;
    preload.running = true;
    try {
      // Tải lần lượt từng đoạn đầu chương sau ở priority 3; trước mỗi đoạn kiểm tra
      // lại đệm chương hiện tại để nhường ưu tiên cho đoạn sắp phát.
      const limit = Math.min(NEXT_CHAPTER_PREFETCH, preload.content.segments.length);
      for (let i = 0; i < limit; i++) {
        if (token !== state.token || state.nextPreload !== preload) return;
        if (!canPrefetchNextChapter(token)) return; // sẽ tiếp tục ở lần lập lịch sau
        if (preload.prepared.has(i) || preload.inflight.has(i)) continue;
        let entry;
        try {
          entry = await requestSegment(i, token, preload.content, preload.prepared, preload.inflight, "next");
        } catch {
          preload.headDone = true;
          return;
        }
        if (!entry) {
          preload.headDone = true;
          return;
        }
        if (token !== state.token || state.nextPreload !== preload) {
          if (entry.url) URL.revokeObjectURL(entry.url);
          return;
        }
        applyEntryMeta(entry.meta);
      }
      if (token === state.token && state.nextPreload === preload) preload.headDone = true;
    } finally {
      preload.running = false;
      if (token === state.token && state.nextPreload === preload) schedulePrefetch(token);
    }
  }

  function maybePrefetchNextChapter(token) {
    if (token !== state.token) return;
    const nextIndex = state.chapterIndex + 1;
    if (nextIndex >= state.chapters.length) return;
    if (!canPrefetchNextChapter(token)) return;
    const nextChapter = state.chapters[nextIndex];
    const existing = state.nextPreload;
    if (existing && existing.chapterId === nextChapter.id && existing.token === token) {
      if (existing.content && !existing.headDone) fillNextHead(existing, token);
      return;
    }
    clearNextPreload();
    const preload = {
      chapterId: nextChapter.id,
      chapterIndex: nextIndex,
      token,
      content: null,
      prepared: new Map(),
      inflight: new Map(),
      loading: true,
      running: false,
      headDone: false,
    };
    state.nextPreload = preload;
    (async () => {
      try {
        const res = await fetchJson(
          `/api/library/stories/${encodeURIComponent(state.story.id)}/chapters/${encodeURIComponent(nextChapter.id)}/content`,
          {},
          token,
          "next",
        );
        if (token !== state.token || state.nextPreload !== preload) return;
        if (!res.ok) {
          preload.headDone = true;
          return;
        }
        preload.content = res.data;
        preload.loading = false;
        await fillNextHead(preload, token);
      } catch {
        /* tải trước chương sau lỗi thì bỏ qua, sẽ tải khi chuyển thật */
        preload.headDone = true;
      }
    })();
  }

  /* ---------- Giám sát tốc độ tạo / thời lượng audio ---------- */

  function resetMonitor() {
    state.monitor = { samples: [], waits: [], slow: false, slowKey: null, slowReason: "" };
    els.slowNotice.classList.add("hidden");
  }

  function hideSlowNotice() {
    els.slowNotice.classList.add("hidden");
  }



  const RATIO_STORE_KEY = "voxlens.engineRatio.v1";
  function loadStoredRatios() {
    try {
      const parsed = JSON.parse(localStorage.getItem(RATIO_STORE_KEY) || "{}");
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  function loadStoredRatio(key) {
    const r = Number(loadStoredRatios()[key]);
    return Number.isFinite(r) && r > 0 ? r : null;
  }
  function storeRatio(key, ratio) {
    if (!Number.isFinite(ratio) || ratio <= 0) return;
    try {
      const all = loadStoredRatios();
      all[key] = Math.round(ratio * 10000) / 10000;
      localStorage.setItem(RATIO_STORE_KEY, JSON.stringify(all));
    } catch {
      /* trình duyệt chặn localStorage thì chỉ dùng số đo trong phiên */
    }
  }

  function addSample(meta) {
    if (!meta || meta.cached || !(meta.synthMs > 0) || !(meta.durationMs > 0)) return;
    const key = `${meta.engine}:${meta.voice}`;
    const ratio = meta.synthMs / meta.durationMs;
    storeRatio(key, ratio);
    state.monitor.samples.push({
      key,
      synthMs: meta.synthMs,
      durationMs: meta.durationMs,
      at: Date.now(),
    });
    evaluateMonitor();
  }

  function actualRatioEstimate(key) {
    const samples = state.monitor.samples.filter((s) => s.key === key);
    const sumDur = samples.reduce((a, s) => a + s.durationMs, 0);
    if (sumDur > 0) return samples.reduce((a, s) => a + s.synthMs, 0) / sumDur;
    return loadStoredRatio(key);
  }

  // Thời lượng audio còn lại của chương (đoạn chưa tạo thì ước lượng theo số ký tự).
  function remainingAudioMs(token) {
    if (token !== state.token) return 0;
    const last = state.segments.length - 1;
    let ms = 0;
    for (let i = state.segIndex; i <= last; i++) {
      const seg = state.segments[i];
      let dur;
      if (i === state.segIndex && state.audio && state.audioToken === token && state.audioSegIndex === state.segIndex) {
        dur = Number.isFinite(audio.duration) && audio.duration > 0
          ? audio.duration * 1000
          : (state.audio.meta?.durationMs || estimateSegmentMs(seg));
        dur = Math.max(0, dur - (audio.currentTime || 0) * 1000);
      } else if (state.prepared.has(i)) {
        dur = state.prepared.get(i).meta?.durationMs || estimateSegmentMs(seg);
      } else {
        dur = estimateSegmentMs(seg);
      }
      ms += dur;
    }
    return ms;
  }

  // Chỉ tính audio đã thực sự nằm trong bộ nhớ (đang phát + đã tải xong), không cộng đoạn đang tạo.
  function confirmedBufferedMs(token) {
    if (token !== state.token) return 0;
    const last = state.segments.length - 1;
    let ms = 0;
    if (state.audio && state.audioToken === token && state.audioSegIndex === state.segIndex) {
      const dur = Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration * 1000
        : (state.audio.meta?.durationMs || estimateSegmentMs(state.segments[state.segIndex]));
      ms += Math.max(0, dur - (audio.currentTime || 0) * 1000);
    } else if (state.prepared.has(state.segIndex)) {
      ms += state.prepared.get(state.segIndex).meta?.durationMs || estimateSegmentMs(state.segments[state.segIndex]);
    }
    for (let i = state.segIndex + 1; i <= last; i++) {
      if (state.prepared.has(i)) ms += state.prepared.get(i).meta?.durationMs || estimateSegmentMs(state.segments[i]);
    }
    return ms;
  }

  // Nếu engine tạo audio chậm hơn tốc độ nghe, cần đệm một phần chương trước khi phát
  // để không bị khựng giữa chừng: target = remaining * (1 - 1/(ratio*speed)).
  function prebufferPlanFor(token) {
    if (token !== state.token || !state.segments.length) return null;
    const key = actualKey();
    if (!key) return null;
    const ratio = actualRatioEstimate(key);
    if (!(ratio > 0)) return null;
    const speed = state.speed;
    // Biên an toàn 15% vì tốc độ engine dao động quanh ngưỡng theo kịp.
    const scale = ratio * speed * PREBUFFER_SAFETY;
    if (scale <= 1.02) return null;
    const totalMs = remainingAudioMs(token);
    if (totalMs <= 0) return null;
    const targetMs = Math.min(totalMs, Math.max(1000, Math.ceil(totalMs * (1 - 1 / scale))));
    return { token, key, ratio, speed, totalMs, targetMs, startedAt: performance.now() };
  }

  function markSlowForPlan(plan) {
    if (!plan) return;
    if (!state.monitor.slow || state.monitor.slowKey !== plan.key) {
      state.monitor.slow = true;
      state.monitor.slowKey = plan.key;
      state.monitor.slowReason = "ratio";
    }
  }

  function voiceLabelFromKey(key) {
    const idx = String(key || "").indexOf(":");
    if (idx <= 0) return key || "";
    return voiceLabelOf(key.slice(0, idx), key.slice(idx + 1));
  }

  function renderPrebufferNotice() {
    const p = state.prebuffer;
    if (!p || p.token !== state.token) return;
    const confirmed = confirmedBufferedMs(p.token);
    const need = Math.max(0, p.targetMs - confirmed);
    // Ước thời gian tạo phần audio còn thiếu tính từ hiện tại (không trừ elapsed
    // vì confirmed đã tăng trong lúc chờ; trừ nữa sẽ báo "dưới 1 giây" mãi).
    const remainMs = Math.ceil(need * p.ratio);
    const label = state.actualVoice?.label || voiceLabelFromKey(p.key);
    const remainText = remainMs > 1000 ? `khoảng ${fmtTime(Math.ceil(remainMs / 1000))}` : "dưới 1 giây";
    els.slowText.textContent =
      `Giọng ${label} tạo chậm hơn tốc độ nghe ${p.speed}× (tỉ lệ tạo/audio ≈ ${p.ratio.toFixed(2)}×; cần dưới ${(1 / p.speed).toFixed(2)}×). ` +
      `Cần đệm trước ${fmtTime(Math.ceil(p.targetMs / 1000))} audio (đã tính biên an toàn 15%) trong ${fmtTime(Math.ceil(p.totalMs / 1000))} còn lại của chương; ` +
      `đã có ${fmtTime(Math.floor(confirmed / 1000))}, dự kiến chờ thêm ${remainText}.`;
    els.switchGtts.classList.remove("hidden");
    els.slowNotice.classList.remove("hidden");
    if (state.prebufferWait) {
      setStatus(`Đang chuẩn bị đệm trước cho giọng ${label} — dự kiến chờ thêm ${remainText}.`, "busy");
    }
  }

  async function ensurePrebufferBeforePlay(token, plan) {
    if (token !== state.token || !plan || !state.active || state.conflict) return false;
    if (confirmedBufferedMs(token) >= plan.targetMs) {
      evaluateMonitor();
      return true;
    }
    markSlowForPlan(plan);
    state.prebuffer = plan;
    state.prebufferWait = true;
    renderPrebufferNotice();
    const tick = setInterval(renderPrebufferNotice, 500);
    try {
      while (token === state.token && state.active && !state.conflict) {
        if (confirmedBufferedMs(token) >= plan.targetMs) break;
        await new Promise((r) => setTimeout(r, 250));
      }
    } finally {
      clearInterval(tick);
    }
    const aborted = token !== state.token || !state.active || state.conflict;
    if (state.prebuffer && state.prebuffer.token === token) state.prebuffer = null;
    state.prebufferWait = false;
    if (aborted) return false;
    evaluateMonitor();
    return true;
  }

  function addWaitEvent(key) {
    if (!key) return;
    state.monitor.waits.push({ key, at: Date.now() });
    evaluateMonitor();
  }

  let speedRecovery = false;

  function evaluateMonitor() {
    const now = Date.now();
    const key = actualKey();
    state.monitor.samples = state.monitor.samples.filter((s) => now - s.at < 180000).slice(-12);
    state.monitor.waits = state.monitor.waits.filter((w) => now - w.at < 60000);
    if (!key) {
      renderMonitor();
      return;
    }
    const samples = state.monitor.samples.filter((s) => s.key === key);
    const waits = state.monitor.waits.filter((w) => w.key === key);
    const sumSynth = samples.reduce((a, s) => a + s.synthMs, 0);
    const sumDur = samples.reduce((a, s) => a + s.durationMs, 0);
    const ratio = sumDur > 0 ? sumSynth / sumDur : null;
    const speed = state.speed;
    const threshold = 1 / speed;

    if (state.monitor.slow && state.monitor.slowKey === key) {
      const recent = samples.slice(-5);
      const recentDur = recent.reduce((a, s) => a + s.durationMs, 0);
      const recentRatio = recentDur > 0 ? recent.reduce((a, s) => a + s.synthMs, 0) / recentDur : 1;
      const enoughRecovery = recent.length >= 5 || (ratio !== null && ratio * speed <= 0.85 && speedRecovery);
      if (enoughRecovery && recentRatio * speed <= 0.85 && waits.length === 0) {
        state.monitor.slow = false;
        state.monitor.slowKey = null;
        state.monitor.slowReason = "";
        els.slowNotice.classList.add("hidden");
      }
    }

    if (!state.monitor.slow) {
      const enough = samples.length >= 3 || sumDur >= 12000;
      if (enough && ratio !== null && ratio * speed > 1.05) {
        state.monitor.slow = true;
        state.monitor.slowKey = key;
        state.monitor.slowReason = "ratio";
      } else if (waits.length >= 2) {
        state.monitor.slow = true;
        state.monitor.slowKey = key;
        state.monitor.slowReason = "waits";
      }
    }

    if (state.prefetchTimer === null) schedulePrefetch(state.token);
    if (state.monitor.slow && state.monitor.slowKey === key && state.prebuffer) {
      renderPrebufferNotice();
    } else if (state.monitor.slow && state.monitor.slowKey === key) {
      const label = state.actualVoice?.label || key;
      const ratioText = ratio !== null ? `Tỉ lệ tạo audio / thời lượng audio ≈ ${ratio.toFixed(2)}×; để theo kịp tốc độ ${speed}× cần dưới ${threshold.toFixed(2)}×. ` : "";
      const waitText = waits.length ? `Đã phải chờ thêm ${waits.length} lần trong 60 giây gần nhất. ` : "";
      const isGtts = state.actualVoice?.engine === "gtts";
      els.slowText.textContent = isGtts
        ? `Giọng ${label} đang tạo chậm hơn tốc độ nghe ${speed}× (${ratioText || ""}${waitText}). Hãy giảm tốc độ đọc để tránh bị ngắt tiếng.`
        : `Giọng ${label} không theo kịp tốc độ nghe ${speed}×: ${ratioText}${waitText}Bạn có thể đổi sang gTTS (giọng nhanh) — sẽ không tự đổi giọng hay giảm tốc độ.`;
      els.switchGtts.classList.toggle("hidden", isGtts);
      els.slowNotice.classList.remove("hidden");
    }
    renderMonitor();
  }

  function renderMonitor() {
    let text = "";
    const key = actualKey();
    const now = Date.now();
    const samples = state.monitor.samples.filter((s) => s.key === key && now - s.at < 180000);
    if (key && samples.length) {
      const sumSynth = samples.reduce((a, s) => a + s.synthMs, 0);
      const sumDur = samples.reduce((a, s) => a + s.durationMs, 0);
      const ratio = sumDur > 0 ? sumSynth / sumDur : 0;
      const waits = state.monitor.waits.filter((w) => w.key === key).length;
      text = `Tốc độ tạo/audio thực tế của ${state.actualVoice?.label || key}: ${ratio.toFixed(2)}× (${samples.length} đoạn mới tạo, ngưỡng theo kịp ở ${state.speed}× là ${(1 / state.speed).toFixed(2)}×${waits ? `, ${waits} lần phải chờ` : ""}).`;
    } else if (key) {
      text = `Giọng thực tế: ${state.actualVoice.label}. Chưa có đoạn mới nào để đo tốc độ (các đoạn đang lấy từ cache).`;
    }
    if (state.saveError) text += ` Chưa lưu được tiến trình: ${state.saveError}`;
    els.monitor.textContent = text;
  }

  /* ---------- Hiển thị và thông báo ---------- */

  function renderActualVoice(meta) {
    if (!meta) return;
    const key = `${meta.engine}:${meta.voice}`;
    if (!state.actualVoice || actualKey() !== key) {
      state.actualVoice = { engine: meta.engine, voice: meta.voice, label: meta.label };
    }
    els.actual.textContent = `Giọng thực tế đang tạo audio: ${state.actualVoice.label}.`;
    if (meta.fallback) {
      clientTiming("fallback", {
        requestId: meta.requestId || null,
        segIndex: state.segIndex,
        requestedVoice: meta.requestedVoice,
        actualEngine: meta.engine,
        actualVoice: meta.voice,
        reason: meta.fallbackReason || null,
        durationMs: meta.durationMs,
        retried: meta.retried,
      });
      els.fallbackText.textContent =
        `Giọng yêu cầu ${requestedLabel(meta.requestedVoice)} lỗi 2 lần (đã thử lại 1 lần). ` +
        `Đã chuyển sang giọng thực tế ${meta.label}.` +
        (meta.fallbackReason ? ` Chi tiết: ${meta.fallbackReason}` : "");
      els.fallbackNotice.classList.remove("hidden");
    }
    els.error.classList.add("hidden");
  }

  function applyEntryMeta(meta) {
    if (!meta) return;
    if (meta.fallback && state.requestedVoice !== "gtts") {
      // Fallback do lỗi engine: chuyển hẳn phiên sang gTTS và báo rõ giọng thực tế.
      state.requestedVoice = "gtts";
      els.voice.value = "gtts";
      purgeNonGttsPrepared();
    }
    renderActualVoice(meta);
    evaluateMonitor();
  }

  function purgeNonGttsPrepared() {
    for (const [idx, entry] of Array.from(state.prepared.entries())) {
      if (entry?.meta?.engine !== "gtts") {
        if (entry?.url) URL.revokeObjectURL(entry.url);
        state.prepared.delete(idx);
      }
    }
    for (const entry of Array.from(state.aborters)) {
      if (entry.requestedVoice && entry.requestedVoice !== "gtts") {
        try {
          entry.controller.abort();
        } catch {
          /* bỏ qua */
        }
        state.aborters.delete(entry);
      }
    }
    state.inflight.clear();
    state.inflightLabels.clear();
    state.backgroundInFlight = false;
    if (state.nextPreload) clearNextPreload();
  }

  function renderChapterInfo() {
    els.storyTitle.textContent = state.story?.title || "";
    els.chapterTitle.textContent = state.chapter?.title || "";
    els.chapterMeta.textContent =
      `Chương ${state.chapterIndex + 1}/${state.chapters.length} · ${fmtCount(state.segments.length)} đoạn · ${fmtCount(state.text.length)} ký tự`;
    els.prev.disabled = (state.pendingTarget ?? state.chapterIndex) <= 0;
    els.next.disabled = (state.pendingTarget ?? state.chapterIndex) >= state.chapters.length - 1;
  }

  function renderPlayState() {
    els.playPause.textContent = state.wantsPlay ? "⏸ Tạm dừng" : "▶ Phát";
    els.playPause.setAttribute("aria-pressed", String(state.wantsPlay));
    els.playPause.disabled = !state.active;
    views.player.classList.toggle("is-playing", Boolean(state.wantsPlay));
    updateMediaSession();
  }

  function renderSegmentList() {
    if (!els.segments) return;
    els.segments.innerHTML = "";
    state.activeSegIndex = -1;
    if (!state.segments.length) return;
    const frag = document.createDocumentFragment();
    let prevPara = -1;
    for (let i = 0; i < state.segments.length; i++) {
      const seg = state.segments[i];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "player-seg" + (seg.paragraphIndex !== prevPara ? " para-start" : "");
      btn.dataset.segIndex = String(i);
      btn.title = "Bấm để nghe từ câu này";
      btn.textContent = seg.text;
      frag.appendChild(btn);
      prevPara = seg.paragraphIndex;
    }
    els.segments.appendChild(frag);
    highlightCurrentSegment({ scroll: true });
  }

  function scrollSegmentWithinList(el) {
    const box = els.segments;
    if (!box || !el) return;
    const b = box.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    // Chỉ cuộn danh sách đoạn, không cuộn cả trang làm nút Phát bị đẩy khỏi màn hình.
    const top = box.scrollTop + (r.top - b.top) - (b.height - r.height) / 2;
    const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
    box.scrollTo({ top: Math.max(0, top), behavior: reduceMotion ? "auto" : "smooth" });
  }

  function highlightCurrentSegment({ scroll = false } = {}) {
    if (!els.segments) return;
    const idx = state.segIndex;
    if (state.activeSegIndex !== idx) {
      if (state.activeSegIndex >= 0) {
        const prev = els.segments.querySelector(`[data-seg-index="${state.activeSegIndex}"]`);
        if (prev) {
          prev.classList.remove("is-active");
          prev.removeAttribute("aria-current");
        }
      }
      const next = els.segments.querySelector(`[data-seg-index="${idx}"]`);
      if (next) {
        next.classList.add("is-active");
        next.setAttribute("aria-current", "true");
        state.activeSegIndex = idx;
        if (scroll && els.autoScroll?.checked && Date.now() >= state.autoScrollPausedUntil) {
          scrollSegmentWithinList(next);
        }
      }
    } else if (scroll && els.autoScroll?.checked && Date.now() >= state.autoScrollPausedUntil) {
      const cur = els.segments.querySelector(`[data-seg-index="${idx}"]`);
      if (cur) scrollSegmentWithinList(cur);
    }
  }

  function renderCurrentSegment({ scroll = false } = {}) {
    const seg = state.segments[state.segIndex];
    if (!seg) return;
    els.sentence.textContent = seg.text;
    const ratio = state.text.length ? seg.end / state.text.length : 0;
    els.seek.value = String(Math.round(ratio * 1000));
    const listened = audio.currentTime || 0;
    const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
    els.time.textContent = `${fmtTime(listened)} / ${fmtTime(dur)} · đoạn ${state.segIndex + 1}/${state.segments.length} · ký tự ${fmtCount(seg.start)}–${fmtCount(seg.end)}`;
    highlightCurrentSegment({ scroll });
  }

  function updateSleepStatus() {
    if (!els.sleepStatus) return;
    if (state.sleepMode === "off") {
      els.sleepStatus.textContent = "";
      els.sleepStatus.classList.add("hidden");
      return;
    }
    if (state.sleepMode === "chapter") {
      els.sleepStatus.textContent = "Hẹn giờ tắt: sẽ tạm dừng khi hết chương này.";
      els.sleepStatus.classList.remove("hidden");
      return;
    }
    const leftSec = Math.max(0, Math.ceil(((state.sleepEndAt || 0) - Date.now()) / 1000));
    els.sleepStatus.textContent = `Hẹn giờ tắt: tạm dừng sau ${fmtTime(leftSec)}.`;
    els.sleepStatus.classList.remove("hidden");
  }

  function setSleepTimer(mode) {
    if (state.sleepTick) {
      clearInterval(state.sleepTick);
      state.sleepTick = null;
    }
    const clean = ["15", "30", "60", "chapter"].includes(String(mode)) ? String(mode) : "off";
    state.sleepMode = clean;
    if (els.sleepTimer && els.sleepTimer.value !== clean) els.sleepTimer.value = clean;
    if (clean === "15" || clean === "30" || clean === "60") {
      state.sleepEndAt = Date.now() + Number(clean) * 60_000;
      state.sleepTick = setInterval(() => {
        if (!state.active) {
          setSleepTimer("off");
          return;
        }
        if (Date.now() >= state.sleepEndAt) {
          setSleepTimer("off");
          if (state.wantsPlay) {
            state.wantsPlay = false;
            snapshotHeard();
            audio.pause();
            renderPlayState();
            saveProgress();
          }
          setStatus("Đã tạm dừng theo hẹn giờ tắt.", "ok");
          return;
        }
        updateSleepStatus();
      }, 1000);
    } else {
      state.sleepEndAt = null;
    }
    updateSleepStatus();
  }

  function updateMediaSession() {
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.playbackState = state.active
        ? state.wantsPlay
          ? "playing"
          : "paused"
        : "none";
      if (!state.active || !state.story || typeof MediaMetadata !== "function") return;
      const artwork = state.story.cover
        ? [{ src: new URL(state.story.cover, window.location.origin).href }]
        : [];
      navigator.mediaSession.metadata = new MediaMetadata({
        title: state.chapter?.title || "VoxLens",
        artist: state.story.title || "VoxLens",
        album: state.story.author || "",
        artwork,
      });
    } catch {
      /* trình duyệt không hỗ trợ đầy đủ Media Session */
    }
  }

  function savePrefs(patch) {
    if (!state.story) return;
    const storyId = state.story.id;
    state.story.prefs = { ...(state.story.prefs || {}), ...patch };
    fetch(`/api/library/stories/${encodeURIComponent(storyId)}/prefs`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }).catch(() => {
      /* lỗi lưu tuỳ chọn không làm gián đoạn nghe */
    });
  }

  function updatePlayButton() {
    els.playPause.disabled = !state.active;
  }

  /* ---------- Phát audio ---------- */

  async function ensureCurrentAudio(force = false) {
    if (!state.active || !state.content || !state.segments.length || state.conflict) return;
    const token = state.token;
    const index = state.segIndex;
    if (!force && state.audio && state.audioToken === token && state.audioSegIndex === index) return;
    state.error = null;
    els.error.classList.add("hidden");
    const t0 = performance.now();
    setStatus(`Đang chuẩn bị đoạn ${index + 1}/${state.segments.length}…`, "busy");
    startWaitingTick(index);
    let entry;
    try {
      entry = await getPrepared(index, token);
    } catch (err) {
      stopWaitingTick();
      if (token !== state.token) return;
      handlePlaybackError(err);
      return;
    }
    stopWaitingTick();
    if (token !== state.token || !entry) return;
    if (els.seek.matches(":active")) {
      // đang kéo thanh vị trí
    }
    attachAudio(entry, token);
    const plan = prebufferPlanFor(token);
    if (plan) markSlowForPlan(plan);
    renderCurrentSegment();
    prefetchWindow(token);
    if (plan && confirmedBufferedMs(token) < plan.targetMs) {
      const ok = await ensurePrebufferBeforePlay(token, plan);
      if (!ok || token !== state.token || state.audioToken !== token || state.audioSegIndex !== index) return;
      stopWaitingTick();
    }
    if (state.wantsPlay) {
      try {
        await audio.play();
        if (token !== state.token) return;
        recordUnderrunIfAny();
      } catch (err) {
        if (token !== state.token) return;
        if (err?.name === "AbortError") return;
        if (err?.name === "NotAllowedError") {
          state.wantsPlay = false;
          renderPlayState();
          setStatus("Bấm ▶ Phát để bắt đầu nghe (trình duyệt cần thao tác của bạn).", "");
        } else {
          handlePlaybackError(err);
          return;
        }
      }
    } else {
      setStatus(`Đã chuẩn bị đoạn ${index + 1}/${state.segments.length}. Bấm ▶ Phát để nghe.`, "");
    }
    renderCurrentSegment();
  }

  function startWaitingTick(index) {
    stopWaitingTick();
    const started = performance.now();
    state.waitingTick = setInterval(() => {
      if (!state.wantsPlay) return;
      const label = state.actualVoice?.label || requestedLabel();
      setStatus(
        `Đang chờ ${label} tạo đoạn ${index + 1}/${state.segments.length}… đã chờ ${((performance.now() - started) / 1000).toFixed(1)} giây`,
        "busy",
      );
    }, 500);
  }

  function stopWaitingTick() {
    if (state.waitingTick) clearInterval(state.waitingTick);
    state.waitingTick = null;
  }

  function attachAudio(entry, token) {
    clientTiming("attach", {
      requestId: entry.meta?.requestId || null,
      segIndex: entry.index,
      cached: entry.meta?.cached,
      engine: entry.meta?.engine,
      voice: entry.meta?.voice,
      durationMs: entry.meta?.durationMs,
      preparedSize: state.prepared.size,
    });
    state.audio = entry;
    state.audioToken = token;
    state.audioSegIndex = entry.index;
    audio.pause();
    audio.src = entry.url;
    audio.playbackRate = state.speed;
    audio.defaultPlaybackRate = state.speed;
    audio.preservesPitch = true;
    audio.mozPreservesPitch = true;
    audio.webkitPreservesPitch = true;
    audio.load();
    applyEntryMeta(entry.meta);
  }

  function handlePlaybackError(err) {
    state.playWait = null;
    clientTiming("playback-error", {
      segIndex: state.segIndex,
      chapterId: state.chapter?.id || null,
      message: escapeMessage(err),
    });
    state.wantsPlay = false;
    state.error = err;
    renderPlayState();
    const message = escapeMessage(err);
    els.errorText.textContent = `${message} Đoạn ${state.segIndex + 1} chưa được phát và sẽ không bị bỏ qua — bấm “Thử lại đoạn này” khi sẵn sàng.`;
    els.error.classList.remove("hidden");
    setStatus("Tạm dừng do lỗi tạo giọng đọc.", "error");
  }

  function recordUnderrunIfAny() {
    if (state.waitStartAt == null) return;
    const waited = performance.now() - state.waitStartAt;
    state.waitStartAt = null;
    if (waited >= UNDERRUN_MS) {
      addWaitEvent(actualKey());
    }
  }

  function snapshotHeard() {
    if (!state.chapter || state.audioSegIndex !== state.segIndex) return;
    if (!audio.duration || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
    const fraction = Math.max(0, Math.min(1, audio.currentTime / audio.duration));
    if (fraction <= 0) return;
    const cp = currentChapterProgress();
    const key = String(state.segIndex);
    cp.heard[key] = Math.max(cp.heard[key] || 0, Math.round(fraction * 10000) / 10000);
  }

  function chapterHeardRatio(chapterId) {
    const cp = state.chaptersProgress[chapterId];
    if (!cp || state.chapter?.id !== chapterId) return 0;
    const segments = state.segments;
    if (!segments?.length) return 0;
    let total = 0;
    let heard = 0;
    for (const seg of segments) {
      const w = seg.end - seg.start;
      total += w;
      heard += w * Math.min(1, cp.heard[String(seg.index)] || 0);
    }
    return total > 0 ? heard / total : 0;
  }

  function buildProgressPayload() {
    if (state.chapter) {
      const cp = currentChapterProgress();
      cp.charOffset = state.segments[state.segIndex]?.start ?? 0;
    }
    return {
      lastChapterId: state.chapter?.id ?? null,
      lastChapterPosition: state.chapterIndex + 1,
      charOffset: state.segments[state.segIndex]?.start ?? 0,
      readThroughPosition: state.readThroughPosition,
      chapters: state.chaptersProgress,
    };
  }

  function emitProgress(progress) {
    window.dispatchEvent(new CustomEvent("voxlens:progress", { detail: { storyId: state.story?.id, progress, rev: state.rev } }));
  }

  // Lưu tiến trình tuần tự theo phiên bản rev; nếu tab khác đã ghi trước (409) thì
  // tab này dừng ghi, không ghi đè, và báo cho người dùng.
  function saveProgress({ keepalive = false } = {}) {
    if (!state.active || !state.story || !state.chapter || state.conflict) return Promise.resolve();
    const payload = buildProgressPayload();
    const session = state.session;
    const storyId = state.story.id;
    const task = state.saveQueue.then(async () => {
      if (session.conflict) return;
      try {
        const res = await fetch(`/api/library/stories/${encodeURIComponent(storyId)}/progress`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rev: session.rev, progress: payload }),
          keepalive,
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409) {
          session.conflict = true;
          if (state.session === session) enterConflict(data);
          return;
        }
        if (!res.ok) throw new Error(data.error || `Máy chủ trả lỗi HTTP ${res.status}.`);
        session.rev = data.rev;
        if (state.session === session && !state.conflict) {
          state.rev = data.rev;
          state.saveError = "";
          emitProgress(data.progress);
          renderMonitor();
        }
      } catch (err) {
        if (state.session === session) {
          state.saveError = escapeMessage(err);
          renderMonitor();
        }
      }
    });
    state.saveQueue = task;
    return task;
  }

  function enterConflict(data) {
    if (state.session) state.session.conflict = true;
    state.conflict = { rev: data.rev, progress: data.progress || null };
    state.wantsPlay = false;
    stopWaitingTick();
    audio.pause();
    renderPlayState();
    els.conflictText.textContent =
      "Một tab khác đã lưu tiến trình mới hơn cho truyện này. Tab này đã tạm dừng và sẽ không ghi đè tiến trình đó. Bấm “Tải vị trí mới nhất” để tiếp tục từ vị trí mới.";
    els.conflict.classList.remove("hidden");
    setStatus("Tiến trình đã thay đổi ở tab khác — đang tạm dừng.", "error");
  }

  /* ---------- Chuyển nội dung chương ---------- */

  function markReadThroughChapter() {
    if (!state.chapter) return;
    const ratio = chapterHeardRatio(state.chapter.id);
    if (ratio >= 0.9) {
      state.readThroughPosition = Math.max(state.readThroughPosition, state.chapterIndex + 1);
      return true;
    }
    return false;
  }

  async function openChapter(targetIndex, charOffset, { autoplay, resetChapter, keepMonitor = false } = {}) {
    if (!state.active || !state.story) return false;
    if (targetIndex < 0 || targetIndex >= state.chapters.length) return false;
    const chapter = state.chapters[targetIndex];
    const chapterChanged = state.chapter?.id !== chapter.id;
    if (!state.playWait && state.wantsPlay) {
      notePlayWait(chapterChanged ? "chapter-open" : "seek", { waitFor: 0 });
    }
    const navSeq = ++state.navSeq;
    // Chương kế đã tải trước (nội dung + vài đoạn audio): giữ lại, không tải lại.
    const carried =
      targetIndex === state.chapterIndex + 1 && !resetChapter && state.nextPreload?.chapterId === chapter.id
        ? state.nextPreload
        : null;
    if (carried) state.nextPreload = null;
    state.wantsPlay = Boolean(autoplay);
    renderPlayState();
    const token = beginGeneration({ keepMonitor });
    state.chapterIndex = targetIndex;
    state.chapter = chapter;
    state.content = carried?.content || null;
    state.segments = state.content?.segments || [];
    state.text = state.content?.text || "";
    state.segIndex = 0;
    renderChapterInfo();
    renderPlayState();
    els.actual.textContent = "";
    els.sentence.textContent = "";
    if (els.segments) els.segments.innerHTML = "";
    state.activeSegIndex = -1;
    els.fallbackNotice.classList.add("hidden");
    els.conflict.classList.add("hidden");
    state.pendingTarget = targetIndex;
    renderChapterInfo();
    setStatus(`Đang tải nội dung ${chapter.title || `chương ${targetIndex + 1}`}…`, "busy");

    if (resetChapter) {
      state.chaptersProgress[chapter.id] = { charOffset: 0, heard: {} };
    } else if (!state.chaptersProgress[chapter.id]) {
      state.chaptersProgress[chapter.id] = { charOffset: 0, heard: {} };
    }
    if (carried?.prepared) {
      for (const [idx, entry] of carried.prepared) {
        if (idx < state.segments.length) state.prepared.set(idx, entry);
        else if (entry?.url) URL.revokeObjectURL(entry.url);
      }
      carried.prepared.clear();
    }

    // Đổi chương: lưu ngay chương đích để “Đọc tiếp” vẫn đúng chương nếu tải nội dung lỗi.
    if (chapterChanged) {
      await saveProgress();
      if (token !== state.token || navSeq !== state.navSeq || !state.active) return false;
      if (state.conflict) {
        state.pendingTarget = null;
        renderChapterInfo();
        return false;
      }
    }

    let content = state.content;
    if (!content) {
      try {
        const res = await fetchJson(
          `/api/library/stories/${encodeURIComponent(state.story.id)}/chapters/${encodeURIComponent(chapter.id)}/content`,
          {},
          token,
        );
        if (navSeq !== state.navSeq || token !== state.token) return false;
        if (!res.ok) throw new Error(res.data.error || `Máy chủ trả lỗi HTTP ${res.status}.`);
        content = res.data;
      } catch (err) {
        if (err?.aborted || navSeq !== state.navSeq || token !== state.token) return false;
        state.pendingTarget = null;
        state.wantsPlay = false;
        renderPlayState();
        renderChapterInfo();
        els.chapterTitle.textContent = chapter.title || `Chương ${targetIndex + 1}`;
        setStatus(escapeMessage(err), "error");
        els.errorText.textContent = `${escapeMessage(err)} Chương chưa tải được — bấm “Thử lại đoạn này” để tải lại chương.`;
        els.error.classList.remove("hidden");
        state.error = err;
        return false;
      }
    }

    if (navSeq !== state.navSeq || token !== state.token) return false;
    state.pendingTarget = null;
    state.content = content;
    state.segments = content.segments;
    state.text = content.text;
    state.segIndex = Math.max(0, Math.min(content.segments.length - 1, segmentIndexAtChar(content.segments, charOffset)));
    const cp = currentChapterProgress();
    cp.charOffset = content.segments[state.segIndex].start;
    els.chapterTitle.textContent = content.title || chapter.title || `Chương ${targetIndex + 1}`;
    renderChapterInfo();
    renderPlayState();
    renderSegmentList();
    renderCurrentSegment({ scroll: true });
    if (chapterChanged || resetChapter) {
      await saveProgress();
      if (token !== state.token || !state.active) return false;
      if (state.conflict) return false;
    }
    await ensureCurrentAudio();
    return true;
  }

  function segmentIndexAtCharLocal(segments, offset) {
    return segmentIndexAtChar(segments, offset);
  }

  function segmentIndexAtChar(segments, charOffset) {
    const pos = Math.max(0, Number(charOffset) || 0);
    if (!segments?.length) return 0;
    for (let i = 0; i < segments.length; i++) if (segments[i].end > pos) return i;
    return segments.length - 1;
  }

  async function startChapter(targetIndex, charOffset, options) {
    if (!state.story || !state.chapters.length) return;
    state.pendingTarget = targetIndex;
    const ok = await openChapter(targetIndex, charOffset, options);
    if (!ok) return;
  }

  function resetSessionForStory(story, progress) {
    state.story = story;
    state.chapters = story.chapters || [];
    state.chapterIndex = -1;
    state.chapter = null;
    state.content = null;
    state.segments = [];
    state.text = "";
    state.segIndex = 0;
    state.active = true;
    renderPlayState();
    const prefs = story.prefs || {};
    window.VoxLensSettings?.applyVoiceOptions?.(els.voice);
    const savedVoice = prefs.voice
      ? (window.VoxLensSettings?.normalizeVoice?.(prefs.voice) || prefs.voice)
      : null;
    if (savedVoice && [...els.voice.options].some((o) => o.value === savedVoice)) {
      els.voice.value = savedVoice;
      if (savedVoice !== prefs.voice) {
        savePrefs({ voice: savedVoice });
        setStatus(`Giọng ${prefs.voice.slice(7)} không có trong cấu hình này; đang dùng ${savedVoice.slice(7)}.`, "warn");
      }
    }
    const savedSpeed = prefs.speed !== undefined ? Number(prefs.speed) : NaN;
    state.speed = normalizeSpeed(Number.isFinite(savedSpeed) ? savedSpeed : state.speed || 1);
    renderSpeed();
    state.autoScrollPausedUntil = 0;
    state.rev = story.progressRev ?? progress?.rev ?? 0;
    state.session = { rev: state.rev, conflict: false };
    state.readThroughPosition = progress?.readThroughPosition ?? 0;
    state.chaptersProgress = progress?.chapters ? JSON.parse(JSON.stringify(progress.chapters)) : {};
    state.conflict = null;
    state.saveError = "";
    state.navSeq++;
    state.autoSaveTimer = setInterval(() => {
      if (state.active && state.wantsPlay && !state.conflict) saveProgress();
    }, SAVE_INTERVAL_MS);
  }

  function stopSession() {
    if (!state.active) return;
    clientTiming("session-stop", {
      chapterId: state.chapter?.id || null,
      segIndex: state.segIndex,
      wantsPlay: state.wantsPlay,
      prepared: [...state.prepared.keys()],
      inflight: [...state.inflight.keys()],
    });
    snapshotHeard();
    saveProgress({ keepalive: true });
    state.active = false;
    state.wantsPlay = false;
    state.playWait = null;
    state.token++;
    state.navSeq++;
    stopWaitingTick();
    setSleepTimer("off");
    if (state.autoSaveTimer) clearInterval(state.autoSaveTimer);
    state.autoSaveTimer = null;
    abortRequests();
    state.inflight.clear();
    state.prepared.forEach((entry) => entry?.url && URL.revokeObjectURL(entry.url));
    state.prepared.clear();
    clearNextPreload();
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    state.audio = null;
    state.audioToken = null;
    state.audioSegIndex = -1;
    updateMediaSession();
  }

  /* ---------- API cho thư viện ---------- */

  async function resume(story) {
    if (story) {
      if (state.active) stopSession();
      const p = story.progress || null;
      resetSessionForStory(story, p);
      showView("player");
      els.conflict.classList.add("hidden");
      els.error.classList.add("hidden");
      els.fallbackNotice.classList.add("hidden");
      els.chapterTitle.textContent = "Đang mở…";
      els.storyTitle.textContent = story.title || "";
      renderChapterInfo();
      renderPlayState();
      if (state.chapters.length) {
        let idx = p?.lastChapterId ? chapterById(p.lastChapterId) : -1;
        if (idx < 0) idx = 0;
        await openChapter(idx, p?.charOffset || 0, { autoplay: true, keepMonitor: false });
      } else {
        setStatus("Truyện không có chương nào để đọc.", "error");
      }
      return;
    }
    // Đọc tiếp trong phiên đã mở: tải lại tiến trình mới nhất rồi phát tiếp.
    await reloadProgressAndResume();
  }

  async function startFromChapter(story, chapter) {
    if (!story || !chapter) return;
    if (state.active) stopSession();
    resetSessionForStory(story, story.progress || null);
    showView("player");
    els.fallbackNotice.classList.add("hidden");
    els.conflict.classList.add("hidden");
    els.error.classList.add("hidden");
    const idx = chapterById(chapter.id);
    if (idx < 0) return;
    // Bắt đầu từ chương N: mọi chương đứng trước được đánh dấu đã đọc.
    state.readThroughPosition = Math.max(state.readThroughPosition, idx);
    state.chaptersProgress[chapter.id] = { charOffset: 0, heard: {} };
    await openChapter(idx, 0, { autoplay: true, resetChapter: true, keepMonitor: false });
  }

  async function reloadProgressAndResume() {
    if (!state.story) return;
    const storyId = state.story.id;
    try {
      const res = await fetch(`/api/library/stories/${encodeURIComponent(storyId)}/progress`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Máy chủ trả lỗi HTTP ${res.status}.`);
      const progress = data.progress || null;
      state.rev = data.rev || 0;
      state.session = { rev: state.rev, conflict: false };
      state.conflict = null;
      state.saveError = "";
      state.readThroughPosition = progress?.readThroughPosition || 0;
      state.chaptersProgress = progress?.chapters ? JSON.parse(JSON.stringify(progress.chapters)) : {};
      let idx = progress?.lastChapterId ? chapterById(progress.lastChapterId) : -1;
      if (idx < 0) idx = 0;
      els.conflict.classList.add("hidden");
      await openChapter(idx, progress?.charOffset || 0, { autoplay: true, keepMonitor: true });
    } catch (err) {
      setStatus(escapeMessage(err), "error");
    }
  }

  function leave() {
    stopSession();
    audio.pause();
  }

  /* ---------- Tương tác ---------- */

  function togglePlayPause() {
    if (!state.active || !state.chapter || state.conflict) return;
    if (state.wantsPlay) {
      state.wantsPlay = false;
      state.playWait = null;
      snapshotHeard();
      audio.pause();
      renderPlayState();
      saveProgress();
      // Tạm dừng phát nhưng vẫn tạo tiếp phần còn lại của chương và chương sau.
      schedulePrefetch(state.token);
      if (state.prebufferWait) renderPrebufferNotice();
      else setStatus("Đã tạm dừng.", "");
      return;
    }
    state.wantsPlay = true;
    renderPlayState();
    if (state.prebufferWait) return;
    if (state.error || !state.audio || state.audioToken !== state.token || state.audioSegIndex !== state.segIndex || audio.ended) {
      ensureCurrentAudio(true);
      return;
    }
    audio.playbackRate = state.speed;
    audio
      .play()
      .then(() => {
        setStatus("Đang phát.", "ok");
        prefetchWindow(state.token);
      })
      .catch((err) => {
        if (err?.name === "AbortError") return;
        if (err?.name === "NotAllowedError") {
          state.wantsPlay = false;
          renderPlayState();
          setStatus("Bấm ▶ Phát để bắt đầu nghe.", "");
          return;
        }
        handlePlaybackError(err);
      });
  }

  function goNextChapter() {
    if (!state.active || !state.chapters.length) return;
    const base = state.pendingTarget ?? state.chapterIndex;
    const target = base + 1;
    if (target >= state.chapters.length) return;
    snapshotHeard();
    markReadThroughChapter();
    state.pendingTarget = target;
    renderChapterInfo();
    openChapter(target, 0, { autoplay: true, keepMonitor: true });
  }

  function goPrevChapter() {
    if (!state.active || !state.chapters.length) return;
    const base = state.pendingTarget ?? state.chapterIndex;
    const target = base - 1;
    if (target < 0) return;
    snapshotHeard();
    state.pendingTarget = target;
    renderChapterInfo();
    openChapter(target, 0, { autoplay: true, keepMonitor: true });
  }

  function seekToChar(targetOffset) {
    if (!state.active || !state.segments.length) return;
    snapshotHeard();
    const targetIndex = segmentIndexAtCharLocal(state.segments, targetOffset);
    state.wantsPlay = state.wantsPlay;
    openChapter(state.chapterIndex, state.segments[targetIndex].start, {
      autoplay: state.wantsPlay,
      keepMonitor: true,
    });
  }

  function jumpToSegment(targetIndex, { autoplay = null } = {}) {
    if (!state.active || !state.segments.length || state.conflict) return;
    const clamped = Math.max(0, Math.min(state.segments.length - 1, targetIndex));
    if (autoplay !== null) state.wantsPlay = Boolean(autoplay);
    snapshotHeard();
    if (state.wantsPlay) resetPlayWait("jump", { waitFor: clamped });
    const offset = state.segments[clamped].start;
    audio.pause();
    state.error = null;
    els.error.classList.add("hidden");
    // Giữ session/rev/chaptersProgress: chỉ đổi đoạn trong cùng chương, không tính là đã nghe đoạn bị bỏ qua.
    state.segIndex = clamped;
    state.autoScrollPausedUntil = 0;
    ++state.token;
    abortRequests();
    state.inflight.clear();
    state.prepared.forEach((entry) => entry?.url && URL.revokeObjectURL(entry.url));
    state.prepared.clear();
    clearNextPreload();
    stopAudio();
    const cp = currentChapterProgress();
    cp.charOffset = offset;
    renderPlayState();
    renderCurrentSegment({ scroll: true });
    saveProgress();
    ensureCurrentAudio(true);
  }

  function onSeekCommit() {
    if (!state.active || !state.segments.length) return;
    const targetOffset = Math.round((Number(els.seek.value) / 1000) * state.text.length);
    jumpToSegment(segmentIndexAtChar(state.segments, targetOffset));
  }

  function changeVoice(value) {
    if (!state.active) return;
    snapshotHeard();
    if (state.wantsPlay) resetPlayWait("voice-change", { waitFor: state.segIndex });
    state.requestedVoice = value;
    state.actualVoice = null;
    savePrefs({ voice: value });
    els.fallbackNotice.classList.add("hidden");
    resetMonitor();
    // Giữ nguyên vị trí ký tự của đoạn hiện tại, huỷ mọi yêu cầu giọng cũ.
    const offset = state.segments[state.segIndex]?.start ?? 0;
    const autoplay = state.wantsPlay;
    openChapter(state.chapterIndex, offset, { autoplay, keepMonitor: false });
  }

  window.addEventListener("voxlens:vieneu-config", () => {
    const result = window.VoxLensSettings?.applyVoiceOptions?.(els.voice);
    if (!result?.changed) return;
    const oldName = result.previous?.slice(7) || "giọng đã chọn";
    const newName = result.value.slice(7);
    if (state.active) changeVoice(result.value);
    else els.voice.value = result.value;
    setStatus(`Giọng ${oldName} không có trong cấu hình này; đang dùng ${newName}. Muốn dùng đúng giọng cũ, chọn Turbo fp32 trong Cài đặt.`, "warn");
  });

  function stepSpeed(direction) {
    const next = normalizeSpeed(state.speed + direction * SPEED_STEP);
    if (next !== state.speed) changeSpeed(next);
  }

  function changeSpeed(value) {
    state.speed = normalizeSpeed(value);
    renderSpeed();
    savePrefs({ speed: state.speed });
    audio.playbackRate = state.speed;
    audio.defaultPlaybackRate = state.speed;
    audio.preservesPitch = true;
    audio.mozPreservesPitch = true;
    audio.webkitPreservesPitch = true;
    // Đổi tốc độ không tạo lại audio; nếu giảm tốc độ và đã đủ nhanh thì thu hồi cảnh báo.
    speedRecovery = true;
    evaluateMonitor();
    speedRecovery = false;
  }

  audio.addEventListener("loadedmetadata", () => {
    renderCurrentSegment();
  });
  audio.addEventListener("timeupdate", () => {
    renderCurrentSegment();
    renderMonitor();
  });
  audio.addEventListener("play", () => {
    recordUnderrunIfAny();
    setStatus("Đang phát.", "ok");
    renderPlayState();
  });
  audio.addEventListener("playing", () => {
    finishPlayWait();
  });
  audio.addEventListener("pause", () => {
    if (!state.active) return;
    if (state.conflict) return;
    const wasWants = state.wantsPlay;
    if (wasWants) return; // pause do kết thúc/đổi nguồn nội bộ
    snapshotHeard();
    if (state.chapter) saveProgress();
  });
  audio.addEventListener("ended", () => {
    if (!state.active || state.conflict) return;
    if (state.audioToken !== state.token || state.audioSegIndex !== state.segIndex) return;
    snapshotHeard();
    const cp = currentChapterProgress();
    cp.heard[String(state.segIndex)] = 1;
    const lastIndex = state.segments.length - 1;
    if (state.segIndex < lastIndex) {
      const endedSeg = state.segIndex;
      state.segIndex++;
      notePlayWait("segment-end", { waitFor: state.segIndex, fromSeg: endedSeg });
      state.waitStartAt = performance.now();
      cp.charOffset = state.segments[state.segIndex].start;
      renderCurrentSegment({ scroll: true });
      saveProgress();
      ensureCurrentAudio();
      return;
    }
    // Hết chương: cập nhật trạng thái đã đọc nếu nghe thực tế >= 90%.
    const ratio = chapterHeardRatio(state.chapter.id);
    if (ratio >= 0.9) state.readThroughPosition = Math.max(state.readThroughPosition, state.chapterIndex + 1);
    if (state.sleepMode === "chapter") {
      state.wantsPlay = false;
      renderPlayState();
      saveProgress();
      setSleepTimer("off");
      setStatus("Đã hết chương — tạm dừng theo hẹn giờ tắt.", "ok");
      return;
    }
    // Tự chuyển chương kế (kể cả tab chạy nền).
    const nextIndex = state.chapterIndex + 1;
    if (nextIndex < state.chapters.length) {
      const keepPlaying = state.wantsPlay;
      if (keepPlaying) {
        state.waitStartAt = performance.now();
        resetPlayWait("auto-chapter", { waitFor: 0 });
      }
      saveProgress();
      // Chuyển chương, giữ monitor để phát hiện chậm liên tục qua chương.
      openChapter(nextIndex, 0, { autoplay: keepPlaying, keepMonitor: true });
    } else {
      state.wantsPlay = false;
      state.playWait = null;
      renderPlayState();
      saveProgress();
      setStatus(
        state.readThroughPosition >= state.chapters.length
          ? "Đã hết truyện — đã nghe đủ 90% ký tự chương cuối."
          : "Đã hết truyện (chương cuối chưa nghe đủ 90% ký tự).",
        "ok",
      );
    }
  });

  els.playPause.addEventListener("click", togglePlayPause);
  els.next.addEventListener("click", goNextChapter);
  els.prev.addEventListener("click", goPrevChapter);
  els.seek.addEventListener("change", onSeekCommit);
  els.voice.addEventListener("change", () => changeVoice(els.voice.value));
  els.speedDown?.addEventListener("click", () => stepSpeed(-1));
  els.speedUp?.addEventListener("click", () => stepSpeed(1));
  els.sleepTimer?.addEventListener("change", () => setSleepTimer(els.sleepTimer.value));
  els.segments?.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-seg-index]");
    if (!btn) return;
    const idx = Number(btn.dataset.segIndex);
    if (!Number.isInteger(idx)) return;
    jumpToSegment(idx, { autoplay: true });
  });
  const pauseAutoScrollBriefly = () => {
    state.autoScrollPausedUntil = Date.now() + 8000;
  };
  els.segments?.addEventListener("wheel", pauseAutoScrollBriefly, { passive: true });
  els.segments?.addEventListener("touchmove", pauseAutoScrollBriefly, { passive: true });
  els.autoScroll?.addEventListener("change", () => {
    if (els.autoScroll.checked) {
      state.autoScrollPausedUntil = 0;
      highlightCurrentSegment({ scroll: true });
    }
  });
  function isTypingTarget(target) {
    if (!(target instanceof Element)) return false;
    if (target.isContentEditable) return true;
    if (target.tagName === "TEXTAREA" || target.tagName === "SELECT") return true;
    if (target.tagName === "INPUT") {
      const type = (target.getAttribute("type") || "text").toLowerCase();
      return !["range", "checkbox", "radio", "button", "submit", "reset", "file", "color"].includes(type);
    }
    return false;
  }

  document.addEventListener("keydown", (event) => {
    if (!state.active || views.player.classList.contains("hidden")) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (isTypingTarget(event.target)) return;
    // Dùng event.code để không phụ thuộc bộ gõ tiếng Việt/layout bàn phím.
    if (event.code === "Space") {
      // Chặn hành vi mặc định cả khi tiêu điểm đang ở nút, tránh kích hoạt hai lần.
      event.preventDefault();
      if (!event.repeat) togglePlayPause();
      return;
    }
    if (event.code === "Period" && event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) stepSpeed(1);
      return;
    }
    if (event.code === "Comma" && event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) stepSpeed(-1);
      return;
    }
    if (event.code === "ArrowLeft") {
      event.preventDefault();
      if (event.shiftKey) goPrevChapter();
      else if (state.segIndex > 0) jumpToSegment(state.segIndex - 1);
      return;
    }
    if (event.code === "ArrowRight") {
      event.preventDefault();
      if (event.shiftKey) goNextChapter();
      else if (state.segIndex < state.segments.length - 1) jumpToSegment(state.segIndex + 1);
    }
  });
  if ("mediaSession" in navigator) {
    const bindMedia = (action, fn) => {
      try {
        navigator.mediaSession.setActionHandler(action, fn);
      } catch {
        /* action không được trình duyệt hỗ trợ */
      }
    };
    bindMedia("play", () => {
      if (state.active && !state.wantsPlay) togglePlayPause();
    });
    bindMedia("pause", () => {
      if (state.active && state.wantsPlay) togglePlayPause();
    });
    bindMedia("stop", () => {
      if (state.active && state.wantsPlay) togglePlayPause();
    });
    bindMedia("previoustrack", () => {
      if (state.active) goPrevChapter();
    });
    bindMedia("nexttrack", () => {
      if (state.active) goNextChapter();
    });
    bindMedia("seekbackward", () => {
      if (state.active && state.segIndex > 0) jumpToSegment(state.segIndex - 1);
    });
    bindMedia("seekforward", () => {
      if (state.active && state.segIndex < state.segments.length - 1) jumpToSegment(state.segIndex + 1);
    });
  }
  els.switchGtts.addEventListener("click", () => {
    els.voice.value = "gtts";
    changeVoice("gtts");
  });
  els.retry.addEventListener("click", () => {
    if (!state.active) return;
    if (!state.chapter) return;
    if (!state.content) {
      state.wantsPlay = true;
      renderPlayState();
      openChapter(state.chapterIndex, 0, { autoplay: true, keepMonitor: true });
      return;
    }
    state.wantsPlay = true;
    renderPlayState();
    state.error = null;
    els.error.classList.add("hidden");
    if (!state.audio || state.audioToken !== state.token || state.audioSegIndex !== state.segIndex) {
      ensureCurrentAudio(true);
    } else {
      audio.play().catch((err) => handlePlaybackError(err));
    }
  });
  els.reload.addEventListener("click", () => {
    if (!state.story) return;
    reloadProgressAndResume();
  });
  els.back.addEventListener("click", () => {
    const story = state.story;
    stopSession();
    window.VoxLensLibrary?.openStory(story?.id);
  });

  document.addEventListener("visibilitychange", () => {
    if (!state.active) return;
    if (document.visibilityState === "hidden") {
      snapshotHeard();
      saveProgress({ keepalive: true });
    } else {
      evaluateMonitor();
      renderMonitor();
    }
  });
  window.addEventListener("pagehide", () => {
    if (!state.active) return;
    snapshotHeard();
    saveProgress({ keepalive: true });
  });

  window.VoxLensPlayer = {
    resume,
    startFromChapter,
    leave,
    openFromLibrary: (story) => resume(story),
  };
  renderPlayState();
  updatePlayButton();
})();
