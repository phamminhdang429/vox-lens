(() => {
  const byId = (id) => document.getElementById(id);
  const audio = byId("musicAudio");
  const panel = byId("musicPanel");
  const dialog = byId("musicDialog");
  const launcher = byId("musicLauncher");
  const launcherText = byId("musicLauncherText");
  const closeButton = byId("musicClose");
  const refreshButton = byId("musicRefresh");
  const listRefreshButton = byId("musicListRefresh");
  const mprisRefreshButton = byId("musicMprisRefresh");
  const trackCountEl = byId("musicTrackCount");
  const mprisCountEl = byId("musicMprisCount");
  const sourceLocalBtn = byId("musicSourceLocal");
  const sourceYoutubeBtn = byId("musicSourceYoutube");
  const sourceMprisBtn = byId("musicSourceMpris");
  const localSection = byId("musicLocalSection");
  const youtubeSection = byId("musicYoutubeSection");
  const mprisSection = byId("musicMprisSection");
  const youtubeForm = byId("musicYoutubeForm");
  const youtubeQuery = byId("musicYoutubeQuery");
  const youtubeSearchBtn = byId("musicYoutubeSearchBtn");
  const youtubeResults = byId("musicYoutubeResults");
  const youtubeSuggestions = byId("musicYoutubeWrap");
  const cover = byId("musicCover");
  const coverArt = byId("musicCoverArt");
  const mprisList = byId("musicMprisList");
  const mprisNow = byId("musicMprisNow");
  const mprisArt = byId("musicMprisArt");
  const mprisTitleText = byId("musicMprisTitleText");
  const mprisArtistText = byId("musicMprisArtistText");
  const spotifyCfgState = byId("musicSpotifyCfgState");
  const spotifyForm = byId("musicSpotifyForm");
  const spotifyQuery = byId("musicSpotifyQuery");
  const spotifySearchBtn = byId("musicSpotifySearchBtn");
  const spotifyResults = byId("musicSpotifyResults");
  const spotifySuggestions = byId("musicSuggestionsWrap");
  const eqBox = byId("musicEq");
  const trackName = byId("musicTrackName");
  const trackSub = byId("musicTrackSub");
  const seekInput = byId("musicSeek");
  const currentTimeEl = byId("musicCurrentTime");
  const durationEl = byId("musicDuration");
  const trackList = byId("musicTrackList");
  const trackSelect = byId("musicTrack");
  const playButton = byId("musicPlayPause");
  const prevButton = byId("musicPrev");
  const nextButton = byId("musicNext");
  const repeatButton = byId("musicRepeat");
  const orderSelect = byId("musicOrder");
  const volumeInput = byId("musicVolume");
  const volumeVal = byId("musicVolumeVal");
  const status = byId("musicStatus");

  const STORE_KEY = "voxlens.music.v1";
  const repeatModes = ["off", "all", "one"];
  const orderModes = ["list", "shuffle"];
  const mprisLoopMap = { off: "None", all: "Playlist", one: "Track" };
  const mprisLoopReverse = { None: "off", Playlist: "all", Track: "one" };
  const EQ_DELAYS = [-0.0, -0.35, -0.12, -0.5, -0.22];

  function populateEq() {
    const frag = document.createDocumentFragment();
    for (const delay of EQ_DELAYS) {
      const bar = document.createElement("b");
      bar.style.animationDelay = `${delay}s`;
      frag.appendChild(bar);
    }
    eqBox.replaceChildren(frag);
  }

  populateEq();

  let tracks = [];
  let repeat = "off";
  let order = "list";
  let shuffleQueue = [];
  let shuffleHistory = [];
  let source = "local";
  let trackMeta = {};
  let savedTime = 0;
  let targetVolume = 0.18;
  let fadeTimer = null;
  let transitionToken = 0;
  let isSeeking = false;
  let lastSavedAt = 0;
  let durations = {};

  // MPRIS state (Spotify / Spicetify / VLC / etc.)
  let mprisAvailable = true;
  let mprisPlayers = [];
  let selectedBus = "";
  let mprisPollTimer = null;
  let mprisTickTimer = null;
  let mprisSyncedAt = 0;
  let mprisVolumeBusy = false;
  let spotifyBridgeConnected = false;
  let spotifySearchTimer = null;
  let spotifySearchSequence = 0;

  // YouTube (yt-dlp) state
  let youtubeSearchTimer = null;
  let youtubeSearchSequence = 0;
  let youtubeBusy = false;

  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(STORE_KEY) || "{}"); }
  catch { saved = {}; }
  if (saved.durations && typeof saved.durations === "object") durations = saved.durations;
  if (saved.source === "mpris" || saved.source === "youtube") source = saved.source;
  if (saved.order === "shuffle") order = "shuffle";
  if (typeof saved.mprisBus === "string") selectedBus = saved.mprisBus;
  if (saved.trackMeta && typeof saved.trackMeta === "object") trackMeta = saved.trackMeta;

  function formatTime(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n < 0) return "--:--";
    const total = Math.floor(n);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function setStatus(message) {
    const text = message || "";
    status.textContent = text;
    status.hidden = !text;
  }

  function durationKey(track) {
    return `${track.name}:${track.size || 0}`;
  }

  function safeArtUrl(raw) {
    if (typeof raw !== "string") return "";
    if (raw.startsWith("https://") || raw.startsWith("http://")) return raw;
    return "";
  }

  function persist() {
    try {
      const selected = trackSelect.value || saved.track || "";
      const position = audio.currentTime || (selected === saved.track ? Number(saved.time) || 0 : 0);
      localStorage.setItem(STORE_KEY, JSON.stringify({
        track: selected,
        time: Number.isFinite(position) ? position : 0,
        volume: targetVolume,
        repeat,
        order,
        source,
        mprisBus: selectedBus,
        durations,
        trackMeta,
      }));
      lastSavedAt = Date.now();
    } catch { /* storage may be disabled */ }
  }

  function currentIndex() {
    return tracks.findIndex((track) => track.name === trackSelect.value);
  }

  function currentTrack() {
    return tracks[currentIndex()] || null;
  }

  function activeMprisPlayer() {
    if (!mprisPlayers.length) return null;
    const exact = mprisPlayers.find((p) => p.busName === selectedBus);
    return exact || mprisPlayers[0];
  }

  function mprisDisplayPosition(player) {
    if (!player) return 0;
    let pos = Number(player.positionSec) || 0;
    if (player.status === "Playing" && mprisSyncedAt > 0) {
      pos += (performance.now() - mprisSyncedAt) / 1000;
    }
    if (player.lengthSec > 0) pos = Math.min(pos, player.lengthSec);
    return Math.max(0, pos);
  }

  function isPlaying() {
    if (source === "mpris") return activeMprisPlayer()?.status === "Playing";
    return !audio.paused && !audio.ended;
  }

  function setVolumeDisplay(vol) {
    volumeVal.textContent = `${Math.round(Math.max(0, Math.min(1, vol)) * 100)}%`;
  }

  function updateRepeatUi(mode) {
    const valid = repeatModes.includes(mode) ? mode : "off";
    const label = valid === "one" ? "Bài" : valid === "all" ? "Danh sách" : "Tắt";
    repeatButton.textContent = `🔁 Lặp: ${label}`;
    repeatButton.setAttribute("aria-pressed", String(valid !== "off"));
  }

  function setRepeat(value, save = true) {
    repeat = repeatModes.includes(value) ? value : "off";
    if (source !== "mpris") updateRepeatUi(repeat);
    if (save) persist();
  }

  function shuffled(names) {
    const copy = names.slice();
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  function refillShuffle(currentName) {
    shuffleQueue = shuffled(tracks.map((track) => track.name).filter((name) => name !== currentName));
  }

  function resetShuffle(currentName) {
    refillShuffle(currentName);
    shuffleHistory = [];
  }

  function pruneShuffle() {
    const names = new Set(tracks.map((track) => track.name));
    shuffleQueue = shuffleQueue.filter((name) => names.has(name));
    shuffleHistory = shuffleHistory.filter((name) => names.has(name));
  }

  function setOrder(value, save = true) {
    order = orderModes.includes(value) ? value : "list";
    if (order === "shuffle") resetShuffle(trackSelect.value);
    else {
      shuffleQueue = [];
      shuffleHistory = [];
    }
    if (orderSelect) orderSelect.value = order;
    if (save) persist();
  }

  function nextShuffleName({ auto = false } = {}) {
    const current = trackSelect.value;
    pruneShuffle();
    shuffleQueue = shuffleQueue.filter((name) => name !== current);
    let next = shuffleQueue.shift();
    if (!next) {
      if (auto && repeat !== "all") return null;
      if (tracks.length <= 1) return tracks.length ? current : null;
      refillShuffle(current);
      next = shuffleQueue.shift();
    }
    if (!next) return null;
    shuffleHistory.push(current);
    return next;
  }

  function prevShuffleName() {
    pruneShuffle();
    const current = trackSelect.value;
    while (shuffleHistory.length) {
      const previous = shuffleHistory.pop();
      if (previous === current) continue;
      shuffleQueue = [current, ...shuffleQueue.filter((name) => name !== current && name !== previous)];
      return previous;
    }
    return null;
  }

  function scheduleMprisPolling() {
    if (mprisPollTimer) { clearInterval(mprisPollTimer); mprisPollTimer = null; }
    if (mprisTickTimer) { clearInterval(mprisTickTimer); mprisTickTimer = null; }
    if (source !== "mpris") return;
    const intervalMs = dialog.open ? 1500 : 4000;
    mprisPollTimer = setInterval(() => {
      if (document.visibilityState === "visible") fetchMprisStatus({ silent: true });
    }, intervalMs);
    if (dialog.open) {
      mprisTickTimer = setInterval(() => {
        if (source === "mpris" && !isSeeking && activeMprisPlayer()?.status === "Playing") {
          updateSeekUi();
        }
      }, 500);
    }
  }

  function setSource(next, save = true) {
    source = next === "mpris" || next === "youtube" ? next : "local";
    const isMpris = source === "mpris";
    const isYoutube = source === "youtube";
    const isLocal = source === "local";
    for (const [btn, active] of [[sourceLocalBtn, isLocal], [sourceYoutubeBtn, isYoutube], [sourceMprisBtn, isMpris]]) {
      if (!btn) continue;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
    }
    localSection.hidden = !isLocal;
    youtubeSection.hidden = !isYoutube;
    mprisSection.hidden = !isMpris;
    setStatus("");
    if (isMpris) {
      fetchMprisStatus({ silent: true });
      loadSpotifyConfig();
    } else {
      volumeInput.value = String(targetVolume);
      setVolumeDisplay(targetVolume);
      updateRepeatUi(repeat);
      if (isLocal) loadTracks({ silent: true });
    }
    scheduleMprisPolling();
    updateTrackUi();
    if (save) persist();
  }

  function openDialog() {
    if (dialog.open) return;
    dialog.showModal();
    launcher.setAttribute("aria-expanded", "true");
    if (source === "mpris") fetchMprisStatus({ silent: true });
    else if (source === "local") loadTracks({ silent: true });
    scheduleMprisPolling();
  }

  function closeDialog() {
    if (!dialog.open) return;
    dialog.close();
  }

  dialog.addEventListener("close", () => {
    launcher.setAttribute("aria-expanded", "false");
    scheduleMprisPolling();
  });

  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const outside =
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom;
    if (outside) closeDialog();
  });

  dialog.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.code === "Space" && !event.target?.matches("button, input, select")) {
      event.preventDefault();
      handlePlayToggle();
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && source === "mpris") {
      fetchMprisStatus({ silent: true });
    }
  });

  launcher.addEventListener("click", openDialog);
  closeButton.addEventListener("click", closeDialog);
  refreshButton.addEventListener("click", () => {
    if (source === "mpris") fetchMprisStatus();
    else if (source === "youtube" && youtubeQuery.value.trim().length >= 2) searchYoutubeTracks(youtubeQuery.value.trim());
    else loadTracks();
  });
  listRefreshButton.addEventListener("click", () => loadTracks());
  function spotifyBusName() {
    const exact = mprisPlayers.find((p) => p.busName.toLowerCase().includes("spotify"));
    return exact?.busName || "org.mpris.MediaPlayer2.spotify";
  }

  function looksLikeSpotifyLink(raw) {
    const text = String(raw || "").trim();
    return text.startsWith("spotify:") || /^https?:\/\/open\.spotify\.com\//i.test(text);
  }

  function updateSpotifyCfgUi() {
    spotifyCfgState.textContent = spotifyBridgeConnected
      ? "Đã kết nối Spotify qua Spicetify. Bạn có thể tìm và chọn bài để phát."
      : "Đang chờ extension VoxLens trong Spotify. Mở Spotify rồi thử tìm lại.";
  }

  async function loadSpotifyConfig() {
    try {
      const response = await fetch("/api/music/spicetify/status", { cache: "no-store" });
      const data = await response.json().catch(() => ({}));
      spotifyBridgeConnected = Boolean(data.connected);
      updateSpotifyCfgUi();
    } catch { /* ignore */ }
  }

  async function openSpotifyUri(uri) {
    try {
      const response = await fetch("/api/music/mpris", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ busName: spotifyBusName(), action: "open", value: uri }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Không mở được bài trên Spotify (hãy kiểm tra Spotify đang mở).");
      applyMprisResponse(data);
      setStatus("");
      setTimeout(() => fetchMprisStatus({ silent: true }), 600);
    } catch (err) {
      setStatus(err.message || "Không phát được trên Spotify.");
    }
  }

  function renderSpotifyResults(items) {
    spotifyResults.replaceChildren();
    if (!items.length) {
      const empty = document.createElement("li");
      empty.className = "music-track-empty";
      empty.textContent = "Không tìm thấy bài hát phù hợp.";
      spotifyResults.appendChild(empty);
      spotifyResults.hidden = false;
      return;
    }
    for (const item of items) {
      const li = document.createElement("li");
      li.className = "music-track-item";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "music-track-card";

      const art = safeArtUrl(item.artUrl);
      if (art) {
        const img = document.createElement("img");
        img.className = "music-result-art";
        img.src = art;
        img.alt = "";
        btn.appendChild(img);
      }

      const textWrap = document.createElement("span");
      textWrap.className = "music-result-text";
      const title = document.createElement("strong");
      title.textContent = item.title;
      const meta = document.createElement("span");
      meta.textContent = [item.artist, item.album].filter(Boolean).join(" · ");
      textWrap.append(title, meta);

      const dur = document.createElement("span");
      dur.className = "music-track-dur";
      dur.textContent = formatTime(item.durationSec);

      btn.append(textWrap, dur);
      btn.addEventListener("click", () => {
        if (item.uri) openSpotifyUri(item.uri);
      });
      li.appendChild(btn);
      spotifyResults.appendChild(li);
    }
    spotifyResults.hidden = false;
    spotifySuggestions.hidden = false;
  }

  function renderSpotifyNotice(message) {
    const li = document.createElement("li");
    li.className = "music-suggestion-note";
    li.textContent = message;
    spotifyResults.replaceChildren(li);
    spotifyResults.hidden = false;
    spotifySuggestions.hidden = false;
  }

  async function searchSpotifyTracks(query, { fallbackToSpotify = false } = {}) {
    const sequence = ++spotifySearchSequence;
    try {
      const response = await fetch(`/api/music/spotify/search?q=${encodeURIComponent(query)}&limit=10`, { cache: "no-store" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok && response.status === 503 && fallbackToSpotify) {
        await openSpotifyUri(`spotify:search:${query}`);
        setStatus("Đã mở tìm kiếm trong Spotify. Kết quả gợi ý sẽ hiện ở đây khi extension kết nối.");
        return;
      }
      if (!response.ok) throw new Error(data.error || "Không tìm được trên Spotify.");
      if (sequence !== spotifySearchSequence) return;
      renderSpotifyResults(Array.isArray(data.tracks) ? data.tracks : []);
      if (fallbackToSpotify) setStatus("");
    } catch (err) {
      if (sequence !== spotifySearchSequence) return;
      renderSpotifyNotice(spotifyBridgeConnected
        ? "Chưa lấy được gợi ý lúc này. Thử lại sau một chút."
        : "Mở Spotify để kết nối extension và xem gợi ý bài hát.");
      if (fallbackToSpotify) setStatus(err.message || "Lỗi tìm kiếm Spotify.");
    }
  }

  spotifyQuery?.addEventListener("input", () => {
    if (spotifySearchTimer) clearTimeout(spotifySearchTimer);
    const query = spotifyQuery.value.trim();
    if (looksLikeSpotifyLink(query)) {
      spotifySuggestions.hidden = false;
      renderSpotifyNotice("Nhấn Tìm để mở liên kết Spotify này.");
      return;
    }
    if (query.length < 2) {
      spotifySearchSequence += 1;
      spotifyResults.hidden = true;
      spotifySuggestions.hidden = true;
      return;
    }
    spotifySuggestions.hidden = false;
    renderSpotifyNotice("Đang tìm gợi ý…");
    spotifySearchTimer = setTimeout(() => searchSpotifyTracks(query), 350);
  });

  spotifyForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const q = spotifyQuery.value.trim();
    if (!q) return;
    if (looksLikeSpotifyLink(q)) {
      spotifySearchBtn.disabled = true;
      setStatus("Đang mở trên Spotify…");
      await openSpotifyUri(q);
      spotifySearchBtn.disabled = false;
      return;
    }
    spotifySearchBtn.disabled = true;
    setStatus("Đang tìm trong phiên Spotify…");
    await searchSpotifyTracks(q, { fallbackToSpotify: true });
    spotifySearchBtn.disabled = false;
  });

  function renderYoutubeNotice(message) {
    const li = document.createElement("li");
    li.className = "music-suggestion-note";
    li.textContent = message;
    youtubeResults.replaceChildren(li);
    youtubeResults.hidden = false;
    youtubeSuggestions.hidden = false;
  }

  function renderYoutubeResults(items) {
    youtubeResults.replaceChildren();
    if (!items.length) {
      renderYoutubeNotice("Không tìm thấy bài phù hợp. Thử từ khóa khác.");
      return;
    }
    for (const item of items) {
      const li = document.createElement("li");
      li.className = "music-track-item";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "music-track-card";

      const art = safeArtUrl(item.thumb);
      if (art) {
        const img = document.createElement("img");
        img.className = "music-result-art";
        img.src = art;
        img.alt = "";
        img.loading = "lazy";
        img.referrerPolicy = "no-referrer";
        btn.appendChild(img);
      }

      const textWrap = document.createElement("span");
      textWrap.className = "music-result-text";
      const title = document.createElement("strong");
      title.textContent = item.title;
      const meta = document.createElement("span");
      meta.textContent = [item.channel, item.durationSec != null ? formatTime(item.durationSec) : ""].filter(Boolean).join(" · ");
      textWrap.append(title, meta);

      const action = document.createElement("span");
      action.className = "music-result-action";
      action.textContent = "Phát";

      btn.append(textWrap, action);
      btn.addEventListener("click", () => playYoutubeTrack(item, btn));
      li.appendChild(btn);
      youtubeResults.appendChild(li);
    }
    youtubeResults.hidden = false;
    youtubeSuggestions.hidden = false;
  }

  async function searchYoutubeTracks(query) {
    const sequence = ++youtubeSearchSequence;
    renderYoutubeNotice("Đang tìm trên YouTube…");
    try {
      const response = await fetch(`/api/music/youtube/search?q=${encodeURIComponent(query)}&limit=10`, { cache: "no-store" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Không tìm được bài trên YouTube.");
      if (sequence !== youtubeSearchSequence) return;
      renderYoutubeResults(Array.isArray(data.tracks) ? data.tracks : []);
    } catch (err) {
      if (sequence !== youtubeSearchSequence) return;
      renderYoutubeNotice(err.message || "Không tìm được bài trên YouTube.");
    }
  }

  async function playYoutubeTrack(item, btn) {
    if (youtubeBusy) return;
    youtubeBusy = true;
    const action = btn.querySelector(".music-result-action");
    const previousLabel = action ? action.textContent : "";
    btn.disabled = true;
    if (action) action.textContent = "Đang tải…";
    setStatus(`Đang tải “${item.title}” từ YouTube…`);
    try {
      const response = await fetch("/api/music/youtube/download", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: item.id }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Không tải được bài này từ YouTube.");
      const track = data.track;
      if (!track?.name || !track.url) throw new Error("Không nhận được tệp nhạc từ máy chủ.");
      trackMeta[track.name] = { art: item.thumb, artist: item.channel };
      if (!tracks.some((t) => t.name === track.name)) {
        tracks.push(track);
        tracks.sort((a, b) => a.title.localeCompare(b.title, "vi"));
        rebuildTrackSelect();
      }
      renderTracks();
      await selectTrack(track.name, true);
    } catch (err) {
      setStatus(err.message || "Không tải được bài này từ YouTube.");
    } finally {
      youtubeBusy = false;
      btn.disabled = false;
      if (action) action.textContent = previousLabel;
    }
  }

  youtubeQuery?.addEventListener("input", () => {
    if (youtubeSearchTimer) clearTimeout(youtubeSearchTimer);
    const query = youtubeQuery.value.trim();
    if (query.length < 2) {
      youtubeSearchSequence += 1;
      youtubeResults.hidden = true;
      youtubeSuggestions.hidden = true;
      return;
    }
    youtubeSuggestions.hidden = false;
    renderYoutubeNotice("Đang tìm trên YouTube…");
    youtubeSearchTimer = setTimeout(() => searchYoutubeTracks(query), 400);
  });

  youtubeForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const q = youtubeQuery.value.trim();
    if (!q) return;
    if (youtubeSearchTimer) clearTimeout(youtubeSearchTimer);
    youtubeSearchBtn.disabled = true;
    try {
      await searchYoutubeTracks(q);
    } finally {
      youtubeSearchBtn.disabled = false;
    }
  });

  mprisRefreshButton.addEventListener("click", () => fetchMprisStatus());
  sourceLocalBtn.addEventListener("click", () => setSource("local"));
  sourceYoutubeBtn?.addEventListener("click", () => setSource("youtube"));
  sourceMprisBtn.addEventListener("click", () => setSource("mpris"));

  function rebuildTrackSelect() {
    const previous = trackSelect.value;
    trackSelect.replaceChildren();
    for (const track of tracks) trackSelect.add(new Option(track.title, track.name));
    if (tracks.some((track) => track.name === previous)) trackSelect.value = previous;
  }

  function renderTracks() {
    trackList.replaceChildren();
    trackCountEl.textContent = `${tracks.length} bài`;
    const selected = trackSelect.value;
    if (!tracks.length) {
      const empty = document.createElement("li");
      empty.className = "music-track-empty";
      empty.textContent = "Chưa có bài nhạc nào. Chép tệp vào ~/.voxlens/music/ rồi bấm Làm mới.";
      trackList.appendChild(empty);
      return;
    }
    const playing = !audio.paused && !audio.ended;
    tracks.forEach((track, index) => {
      const li = document.createElement("li");
      li.className = "music-track-item";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "music-track-card";
      const active = track.name === selected;
      btn.classList.toggle("on", active);
      btn.setAttribute("aria-current", active ? "true" : "false");

      const idx = document.createElement("span");
      idx.className = "music-track-idx";
      idx.setAttribute("aria-hidden", "true");
      idx.textContent = active ? (playing ? "♪" : "♫") : String(index + 1).padStart(2, "0");

      const title = document.createElement("span");
      title.className = "music-track-title";
      title.textContent = track.title;

      const dur = document.createElement("span");
      dur.className = "music-track-dur";
      const known = active && Number.isFinite(audio.duration)
        ? audio.duration
        : durations[durationKey(track)];
      dur.textContent = formatTime(known);

      btn.append(idx, title, dur);
      btn.addEventListener("click", () => selectTrack(track.name, true));
      li.appendChild(btn);
      trackList.appendChild(li);
    });
  }

  function renderMprisPlayers() {
    mprisList.replaceChildren();
    mprisCountEl.textContent = `${mprisPlayers.length} app`;
    const active = activeMprisPlayer();
    if (!mprisAvailable) {
      mprisNow.hidden = true;
      const empty = document.createElement("li");
      empty.className = "music-track-empty";
      empty.textContent = "Không kết nối được D-Bus / MPRIS trên máy này.";
      mprisList.appendChild(empty);
      return;
    }
    if (!mprisPlayers.length) {
      mprisNow.hidden = true;
      const empty = document.createElement("li");
      empty.className = "music-track-empty";
      empty.textContent = "Chưa thấy Spotify hay app nhạc nào đang mở. Mở Spotify rồi bấm Dò lại.";
      mprisList.appendChild(empty);
      return;
    }
    if (active) {
      mprisNow.hidden = false;
      mprisTitleText.textContent = active.title || active.identity;
      const subtitle = [active.artist, active.album].filter(Boolean).join(" · ") || active.identity;
      mprisArtistText.textContent = subtitle;
      const art = safeArtUrl(active.artUrl);
      if (art) {
        if (mprisArt.src !== art) mprisArt.src = art;
        mprisArt.hidden = false;
      } else {
        mprisArt.hidden = true;
      }
    }
    mprisPlayers.forEach((p, index) => {
      const li = document.createElement("li");
      li.className = "music-track-item";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "music-track-card";
      const selected = active && p.busName === active.busName;
      btn.classList.toggle("on", selected);
      btn.setAttribute("aria-current", selected ? "true" : "false");

      const idx = document.createElement("span");
      idx.className = "music-track-idx";
      idx.setAttribute("aria-hidden", "true");
      idx.textContent = p.status === "Playing" ? "♪" : String(index + 1).padStart(2, "0");

      const title = document.createElement("span");
      title.className = "music-track-title";
      const isSelfTab = (p.title || "").toLowerCase().includes("voxlens");
      const label = isSelfTab ? `${p.identity} (tab VoxLens)` : p.identity;
      title.textContent = p.title && !isSelfTab ? `${label} — ${p.title}` : label;

      const badge = document.createElement("span");
      badge.className = "music-track-dur";
      badge.textContent = p.status === "Playing" ? "Đang phát" : p.status === "Paused" ? "Tạm dừng" : "Dừng";

      btn.append(idx, title, badge);
      btn.addEventListener("click", () => {
        selectedBus = p.busName;
        persist();
        updateTrackUi();
      });
      li.appendChild(btn);
      mprisList.appendChild(li);
    });
  }

  function updateSeekUi() {
    if (source === "mpris") {
      const p = activeMprisPlayer();
      const dur = p && p.lengthSec > 0 ? p.lengthSec : 0;
      seekInput.disabled = !p || !p.canSeek || !dur;
      if (isSeeking) return;
      const cur = mprisDisplayPosition(p);
      seekInput.value = dur ? String(Math.round((cur / dur) * 1000)) : "0";
      currentTimeEl.textContent = p ? formatTime(cur) : "0:00";
      durationEl.textContent = formatTime(dur || NaN);
      return;
    }
    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    seekInput.disabled = !dur;
    if (isSeeking) return;
    const cur = Number.isFinite(audio.currentTime) ? Math.min(audio.currentTime, dur || audio.currentTime) : 0;
    seekInput.value = dur ? String(Math.round((cur / dur) * 1000)) : "0";
    currentTimeEl.textContent = formatTime(cur);
    const active = currentTrack();
    const fallbackDur = active ? durations[durationKey(active)] : NaN;
    durationEl.textContent = formatTime(dur || fallbackDur);
  }

  function setCoverArt(raw) {
    const art = safeArtUrl(raw);
    if (art) {
      if (coverArt.src !== art) coverArt.src = art;
      coverArt.hidden = false;
    } else {
      coverArt.hidden = true;
      coverArt.removeAttribute("src");
    }
    cover.classList.toggle("has-art", Boolean(art));
  }

  function updateTrackUi() {
    const playing = isPlaying();
    if (source === "mpris") {
      const p = activeMprisPlayer();
      const title = p?.title || "";
      const sub = p ? [p.artist, p.album].filter(Boolean).join(" · ") || p.identity : "";
      launcherText.textContent = title || (p ? p.identity : "Spotify / Nhạc");
      trackName.textContent = title || (p ? p.identity : "Chưa kết nối app nhạc");
      trackSub.textContent = sub;
      trackSub.hidden = !sub;
      setCoverArt(p?.artUrl);
      prevButton.disabled = !p || !p.canGoPrevious;
      nextButton.disabled = !p || !p.canGoNext;
      playButton.disabled = !p || (!p.canPlay && !p.canPause);
      repeatButton.disabled = !p;
      if (orderSelect) {
        orderSelect.disabled = true;
        orderSelect.title = "App nhạc tự quản lý thứ tự phát";
      }
      if (p) {
        updateRepeatUi(mprisLoopReverse[p.loopStatus] || "off");
        if (!mprisVolumeBusy && Number.isFinite(p.volume)) {
          volumeInput.value = String(p.volume);
          setVolumeDisplay(p.volume);
        }
      }
      renderMprisPlayers();
    } else {
      const active = currentTrack();
      const title = active?.title || "";
      const meta = active ? trackMeta[active.name] : null;
      launcherText.textContent = title || "Nhạc nền";
      trackName.textContent = title || "Chưa có bài nhạc";
      trackSub.textContent = active ? (meta?.artist || "Trong thư viện nhạc máy") : "";
      trackSub.hidden = !trackSub.textContent;
      setCoverArt(meta?.art);
      prevButton.disabled = nextButton.disabled = playButton.disabled = repeatButton.disabled = !tracks.length;
      if (orderSelect) {
        orderSelect.disabled = !tracks.length;
        orderSelect.value = order;
        orderSelect.title = "Thứ tự phát nhạc";
      }
      updateRepeatUi(repeat);
      renderTracks();
    }

    playButton.textContent = playing ? "⏸" : "▶";
    playButton.setAttribute("aria-label", playing ? "Tạm dừng nhạc" : "Phát nhạc");
    playButton.title = playing ? "Tạm dừng nhạc" : "Phát nhạc";
    panel.classList.toggle("is-playing", playing);
    dialog.classList.toggle("is-playing", playing);
    updateSeekUi();
  }

  function applyMprisResponse(data) {
    mprisAvailable = Boolean(data?.available);
    mprisPlayers = Array.isArray(data?.players) ? data.players : [];
    mprisSyncedAt = performance.now();
    if (selectedBus && !mprisPlayers.some((p) => p.busName === selectedBus) && mprisPlayers.length) {
      selectedBus = mprisPlayers[0].busName;
    } else if (!selectedBus && mprisPlayers.length) {
      selectedBus = mprisPlayers[0].busName;
    }
    if (source === "mpris") updateTrackUi();
  }

  async function fetchMprisStatus({ silent = false } = {}) {
    if (!silent) {
      refreshButton.disabled = true;
      mprisRefreshButton.disabled = true;
      setStatus("Đang dò ứng dụng nhạc…");
    }
    try {
      const response = await fetch("/api/music/mpris", { cache: "no-store" });
      const data = await response.json().catch(() => ({}));
      applyMprisResponse(data);
      if (!silent) {
        if (!data.available) setStatus(data.error || "Không kết nối được D-Bus.");
        else if (!mprisPlayers.length) setStatus("Chưa thấy Spotify hay app nhạc nào đang mở.");
        else setStatus("");
      }
    } catch (err) {
      if (!silent) setStatus(err.message || "Không đọc được trạng thái app nhạc.");
    } finally {
      if (!silent) {
        refreshButton.disabled = false;
        mprisRefreshButton.disabled = false;
      }
    }
  }

  async function sendMprisControl(action, value) {
    const p = activeMprisPlayer();
    if (!p) return;
    try {
      const response = await fetch("/api/music/mpris", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ busName: p.busName, action, ...(value !== undefined ? { value } : {}) }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Không gửi được lệnh điều khiển.");
      applyMprisResponse(data);
      setStatus("");
    } catch (err) {
      setStatus(err.message || "Lỗi điều khiển app nhạc.");
    }
  }

  function setTrack(name, position = 0) {
    const track = tracks.find((item) => item.name === name);
    if (!track) return false;
    const url = new URL(track.url, location.href).href;
    const changed = trackSelect.value !== track.name || audio.src !== url;
    trackSelect.value = track.name;
    if (changed) {
      savedTime = Math.max(0, Number(position) || 0);
      audio.src = track.url;
      audio.load();
    } else {
      savedTime = 0;
      if (Number.isFinite(audio.duration)) {
        audio.currentTime = Math.min(Math.max(0, Number(position) || 0), audio.duration || 0);
      }
    }
    setStatus("");
    persist();
    updateTrackUi();
    return changed;
  }

  function fadeTo(volume, duration = 280) {
    if (fadeTimer) clearInterval(fadeTimer);
    const target = Math.max(0, Math.min(1, volume));
    return new Promise((resolve) => {
      const start = audio.volume;
      const began = performance.now();
      fadeTimer = setInterval(() => {
        const ratio = Math.min(1, (performance.now() - began) / duration);
        audio.volume = Math.max(0, Math.min(1, start + (target - start) * ratio));
        if (ratio >= 1) {
          clearInterval(fadeTimer);
          fadeTimer = null;
          resolve();
        }
      }, 16);
    });
  }

  async function startPlayback() {
    if (!tracks.length) return;
    if (!audio.src) setTrack(tracks[Math.max(0, currentIndex())]?.name || tracks[0].name, savedTime);
    const token = ++transitionToken;
    audio.volume = 0;
    try {
      await audio.play();
      if (token !== transitionToken) return;
      setStatus("");
      await fadeTo(targetVolume, 280);
    } catch {
      audio.volume = targetVolume;
      setStatus("Không phát được bài nhạc này.");
    }
  }

  async function pausePlayback() {
    const token = ++transitionToken;
    await fadeTo(0, 240);
    if (token !== transitionToken) return;
    audio.pause();
    audio.volume = targetVolume;
  }

  function handlePlayToggle() {
    if (source === "mpris") {
      sendMprisControl("playpause");
    } else {
      if (audio.paused || audio.ended) startPlayback();
      else pausePlayback();
    }
  }

  async function selectTrack(name, autoplay, { preserveShuffle = false } = {}) {
    const previous = trackSelect.value;
    if (name === previous && !audio.paused && !audio.ended) return;
    if (order === "shuffle" && !preserveShuffle) resetShuffle(name);
    const token = ++transitionToken;
    dialog.classList.add("track-changing");
    if (!audio.paused && !audio.ended) {
      await fadeTo(0, 240);
      if (token !== transitionToken) return;
      audio.pause();
    }
    const resumePos = name === previous && !audio.ended ? audio.currentTime : 0;
    setTrack(name, resumePos);
    if (autoplay) await startPlayback();
    else audio.volume = targetVolume;
    updateTrackUi();
    setTimeout(() => dialog.classList.remove("track-changing"), 280);
  }

  async function move(direction, { auto = false } = {}) {
    if (source === "mpris") {
      sendMprisControl(direction < 0 ? "prev" : "next");
      return true;
    }
    if (!tracks.length) return false;
    let nextName = null;
    if (order === "shuffle") {
      nextName = direction < 0 ? prevShuffleName() : nextShuffleName({ auto });
    } else {
      let next = currentIndex() + direction;
      if (next < 0 || next >= tracks.length) {
        if (repeat !== "all") return false;
        next = (next + tracks.length) % tracks.length;
      }
      nextName = tracks[next]?.name || null;
    }
    if (!nextName) return false;
    await selectTrack(nextName, true, { preserveShuffle: true });
    return true;
  }

  seekInput.addEventListener("input", () => {
    const dur = source === "mpris"
      ? (activeMprisPlayer()?.lengthSec || 0)
      : (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0);
    if (!dur) return;
    isSeeking = true;
    const target = (Number(seekInput.value) / 1000) * dur;
    currentTimeEl.textContent = formatTime(target);
  });

  seekInput.addEventListener("change", () => {
    if (source === "mpris") {
      const p = activeMprisPlayer();
      const dur = p?.lengthSec || 0;
      isSeeking = false;
      if (p && dur) {
        const target = (Number(seekInput.value) / 1000) * dur;
        p.positionSec = target;
        mprisSyncedAt = performance.now();
        updateSeekUi();
        sendMprisControl("seek", target);
      }
      return;
    }
    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    if (dur) {
      const target = (Number(seekInput.value) / 1000) * dur;
      audio.currentTime = Math.max(0, Math.min(dur - 0.05, target));
      persist();
    }
    isSeeking = false;
    updateSeekUi();
  });

  trackSelect.addEventListener("change", () => selectTrack(trackSelect.value, true));
  playButton.addEventListener("click", handlePlayToggle);
  prevButton.addEventListener("click", () => move(-1));
  nextButton.addEventListener("click", () => move(1));
  repeatButton.addEventListener("click", () => {
    if (source === "mpris") {
      const p = activeMprisPlayer();
      if (!p) return;
      const curMode = mprisLoopReverse[p.loopStatus] || "off";
      const nextMode = repeatModes[(repeatModes.indexOf(curMode) + 1) % repeatModes.length];
      sendMprisControl("loop", mprisLoopMap[nextMode]);
      return;
    }
    setRepeat(repeatModes[(repeatModes.indexOf(repeat) + 1) % repeatModes.length]);
  });
  orderSelect?.addEventListener("change", () => setOrder(orderSelect.value));

  volumeInput.addEventListener("input", () => {
    const val = Math.max(0, Math.min(1, Number(volumeInput.value)));
    setVolumeDisplay(val);
    if (source === "mpris") {
      mprisVolumeBusy = true;
      return;
    }
    targetVolume = val;
    if (audio.paused || !fadeTimer) audio.volume = targetVolume;
    persist();
  });

  volumeInput.addEventListener("change", () => {
    if (source !== "mpris") return;
    const val = Math.max(0, Math.min(1, Number(volumeInput.value)));
    mprisVolumeBusy = false;
    sendMprisControl("volume", val);
  });

  audio.addEventListener("loadedmetadata", () => {
    const active = currentTrack();
    if (active && Number.isFinite(audio.duration) && audio.duration > 0) {
      durations[durationKey(active)] = audio.duration;
    }
    if (savedTime > 0 && Number.isFinite(audio.duration)) {
      audio.currentTime = Math.min(savedTime, Math.max(0, audio.duration - 0.1));
    }
    savedTime = 0;
    if (source !== "mpris") updateTrackUi();
    persist();
  });
  audio.addEventListener("durationchange", () => { if (source !== "mpris") updateSeekUi(); });
  audio.addEventListener("play", () => { if (source !== "mpris") updateTrackUi(); });
  audio.addEventListener("pause", () => {
    audio.volume = targetVolume;
    persist();
    if (source !== "mpris") updateTrackUi();
  });
  audio.addEventListener("timeupdate", () => {
    if (source !== "mpris") updateSeekUi();
    if (Date.now() - lastSavedAt > 4000) persist();
  });
  audio.addEventListener("ended", async () => {
    if (source === "mpris") return;
    if (dialog.classList.contains("track-changing")) return;
    if (repeat === "one") {
      audio.currentTime = 0;
      startPlayback();
      return;
    }
    const advanced = await move(1, { auto: true });
    if (!advanced && source !== "mpris") {
      setStatus("Đã phát hết danh sách nhạc.");
      persist();
      updateTrackUi();
    }
  });
  audio.addEventListener("error", () => {
    if (source !== "mpris") {
      setStatus("Tệp nhạc không đọc được. Chọn bài khác hoặc kiểm tra định dạng.");
      updateTrackUi();
    }
  });

  targetVolume = Number.isFinite(Number(saved.volume)) ? Math.max(0, Math.min(1, Number(saved.volume))) : 0.18;
  audio.volume = targetVolume;
  volumeInput.value = String(targetVolume);
  setVolumeDisplay(targetVolume);
  setRepeat(saved.repeat, false);
  setOrder(saved.order, false);

  async function loadTracks({ silent = false } = {}) {
    const selectedBefore = trackSelect.value;
    const hadSrc = Boolean(audio.src);
    refreshButton.disabled = true;
    listRefreshButton.disabled = true;
    if (!silent) setStatus("Đang cập nhật danh sách…");
    try {
      const response = await fetch("/api/music", { cache: "no-store" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Không đọc được thư mục nhạc.");
      tracks = Array.isArray(data.tracks) ? data.tracks : [];
      rebuildTrackSelect();
      const selected = tracks.some((track) => track.name === selectedBefore)
        ? selectedBefore
        : tracks.some((track) => track.name === saved.track) ? saved.track : tracks[0]?.name;
      if (selected) {
        if (selected === selectedBefore && hadSrc) {
          trackSelect.value = selected;
          if (!silent && source === "local") setStatus("");
        } else {
          const position = selected === saved.track ? saved.time : 0;
          setTrack(selected, position);
        }
      } else {
        if (!audio.paused) audio.pause();
        audio.removeAttribute("src");
        audio.load();
        if (source === "local") setStatus(`Chép tệp nhạc vào ${data.musicDir || "~/.voxlens/music/"}`);
      }
      if (order === "shuffle") {
        pruneShuffle();
        if (!shuffleQueue.length && !shuffleHistory.length) refillShuffle(trackSelect.value);
      }
      renderTracks();
      updateTrackUi();
    } catch (err) {
      if (!silent && source === "local") setStatus(err.message);
    } finally {
      refreshButton.disabled = false;
      listRefreshButton.disabled = false;
    }
  }

  setSource(source, false);
  if (source !== "local") loadTracks({ silent: true });
})();
