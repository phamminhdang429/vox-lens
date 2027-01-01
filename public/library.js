(() => {
  const byId = (id) => document.getElementById(id);
  const tabs = Array.from(document.querySelectorAll(".tab"));
  const views = {
    library: byId("libraryView"),
    reader: byId("readerView"),
    paste: byId("pasteView"),
  };
  const addForm = byId("addStoryForm");
  const storyUrl = byId("storyUrl");
  const addBtn = byId("addStoryBtn");
  const libraryStatus = byId("libraryStatus");
  const listView = byId("libraryListView");
  const libraryList = byId("libraryList");
  const detail = byId("storyDetail");
  const playerView = byId("playerView");
  const resumeStoryBtn = byId("resumeStoryBtn");
  const resumeStoryHint = byId("resumeStoryHint");
  const prepareChaptersCount = byId("prepareChaptersCount");
  const prepareChaptersBtn = byId("prepareChaptersBtn");
  const prepareChaptersStatus = byId("prepareChaptersStatus");
  const startChapterNumber = byId("startChapterNumber");
  const startChapterBtn = byId("startChapterBtn");
  const startChapterStatus = byId("startChapterStatus");
  const storyBack = byId("storyBack");
  const refreshStoryBtn = byId("refreshStoryBtn");
  const detailCover = byId("detailCover");
  const detailTitle = byId("detailTitle");
  const detailMeta = byId("detailMeta");
  const detailStatus = byId("detailStatus");
  const detailDesc = byId("detailDesc");
  const chapterSearch = byId("chapterSearch");
  const chapterResultCount = byId("chapterResultCount");
  const chapterList = byId("chapterList");
  const chapterListWrap = byId("chapterListWrap");

  const BATCH_SIZE = 150;
  let chapters = [];
  let filtered = [];
  let nextIndex = 0;
  let detailRequestSeq = 0;
  let preparePollTimer = null;
  let prepareStoryId = null;

  function switchView(name) {
    const target = views[name] ? name : "library";
    for (const [key, view] of Object.entries(views)) {
      view.classList.toggle("hidden", key !== target);
    }
    for (const tab of tabs) {
      const selected = tab.dataset.view === target;
      tab.classList.toggle("active", selected);
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    if (target === "reader") {
      window.VoxLensPlayer?.leave();
      window.VoxLensReader?.refreshShelf();
    }
    window.dispatchEvent(new CustomEvent("voxlens:view-change", { detail: { view: target } }));
  }
  window.switchView = switchView;

  for (const tab of tabs) {
    tab.addEventListener("click", () => switchView(tab.dataset.view));
    tab.addEventListener("keydown", (event) => {
      const index = tabs.indexOf(tab);
      let next = index;
      if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
      else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = tabs.length - 1;
      else return;
      event.preventDefault();
      tabs[next].focus();
      switchView(tabs[next].dataset.view);
    });
  }

  function setLibraryStatus(message, kind = "") {
    libraryStatus.textContent = message;
    libraryStatus.className = "status" + (kind ? " " + kind : "");
  }

  function setDetailStatus(message, kind = "") {
    detailStatus.textContent = message;
    detailStatus.className = "status" + (kind ? " " + kind : "");
  }

  async function api(url, options) {
    let response;
    try {
      response = await fetch(url, options);
    } catch {
      throw new Error("Không kết nối được máy chủ VoxLens. Kiểm tra server còn chạy không.");
    }
    let data = {};
    try {
      data = await response.json();
    } catch {
      /* phản hồi không phải JSON */
    }
    if (!response.ok) {
      throw new Error(data.error || `Máy chủ trả lỗi HTTP ${response.status}.`);
    }
    return data;
  }

  function formatCount(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number.toLocaleString("vi-VN") : String(value ?? "");
  }

  function coverElement(url, alt) {
    const wrap = document.createElement("div");
    wrap.className = "cover-wrap";
    const fallback = document.createElement("span");
    fallback.className = "cover-fallback";
    fallback.setAttribute("aria-hidden", "true");
    fallback.textContent = "📖";
    wrap.appendChild(fallback);
    if (url) {
      const img = document.createElement("img");
      img.src = url;
      img.alt = alt || "";
      img.loading = "lazy";
      img.addEventListener("error", () => img.remove());
      wrap.appendChild(img);
    }
    return wrap;
  }

  function progressText(story) {
    const total = story.totalChapters || (story.chapters || []).length || 0;
    const progress = story.progress;
    const position = progress?.lastChapterPosition;
    if (progress && position) {
      const state = progress.readThroughPosition >= total && position >= total ? "Đã đọc" : "Đang đọc";
      return `${state}: chương ${formatCount(position)} / tổng ${formatCount(total)}`;
    }
    return `Chưa đọc · tổng ${formatCount(total)} chương`;
  }

  function resumeHintText(story) {
    const p = story.progress;
    if (p?.lastChapterPosition) {
      return `Lần trước dừng ở chương ${formatCount(p.lastChapterPosition)} (ký tự ${formatCount(p.charOffset || 0)}). Bấm để nghe tiếp từ đầu câu.`;
    }
    return "Chưa có tiến trình — bấm để bắt đầu từ chương 1.";
  }

  function renderLibrary(stories) {
    libraryList.replaceChildren();
    if (!stories.length) {
      const empty = document.createElement("p");
      empty.className = "library-empty";
      empty.textContent = "Thư viện chưa có truyện nào. Dán link trang giới thiệu truyện ở ô trên để thêm.";
      libraryList.appendChild(empty);
      return;
    }
    for (const story of stories) {
      const card = document.createElement("article");
      card.className = "story-card";
      card.dataset.storyId = story.id;
      const main = document.createElement("button");
      main.type = "button";
      main.className = "story-card-main";
      main.appendChild(coverElement(story.cover, `Bìa ${story.title}`));

      const info = document.createElement("div");
      info.className = "story-info";
      const title = document.createElement("h3");
      title.textContent = story.title;
      const author = document.createElement("p");
      author.className = "story-author";
      author.textContent = story.author ? `Tác giả: ${story.author}` : "Chưa rõ tác giả";
      const progress = document.createElement("p");
      progress.className = "story-progress";
      progress.textContent = progressText(story);
      info.append(title, author, progress);
      main.appendChild(info);
      main.addEventListener("click", () => openStory(story.id));

      const cont = document.createElement("button");
      cont.type = "button";
      cont.className = "btn primary small story-continue";
      cont.textContent = story.progress?.lastChapterPosition ? "▶ Đọc tiếp" : "▶ Đọc từ đầu";
      cont.addEventListener("click", () => continueStory(story.id));

      card.append(main, cont);
      libraryList.appendChild(card);
    }
  }

  async function continueStory(storyId) {
    try {
      const data = await api(`/api/library/stories/${encodeURIComponent(storyId)}`);
      await window.VoxLensPlayer.resume(data.story);
    } catch (err) {
      setLibraryStatus(err.message, "error");
    }
  }

  async function refreshLibrary() {
    try {
      const data = await api("/api/library/stories");
      renderLibrary(data.stories || []);
      return true;
    } catch (err) {
      setLibraryStatus(err.message, "error");
      return false;
    }
  }

  function updateChapterCount() {
    const total = chapters.length;
    const shown = filtered.length;
    chapterResultCount.textContent =
      shown === total
        ? `${formatCount(total)} chương`
        : `Khớp ${formatCount(shown)} / ${formatCount(total)} chương`;
  }

  function appendChapterBatch() {
    if (nextIndex >= filtered.length) return;
    const end = Math.min(nextIndex + BATCH_SIZE, filtered.length);
    const fragment = document.createDocumentFragment();
    for (let i = nextIndex; i < end; i++) {
      const chapter = filtered[i];
      const li = document.createElement("li");
      li.className = "chapter-item";
      li.dataset.chapterId = chapter.id;
      const progress = currentDetail?.progress;
      const isRead = Boolean(progress && chapter.position <= (progress.readThroughPosition || 0));
      const isReading = Boolean(progress && chapter.id === progress.lastChapterId);
      if (isReading) li.classList.add("current");
      const num = document.createElement("span");
      num.className = "chapter-num";
      num.textContent = chapter.number !== null && chapter.number !== undefined ? `Chương ${chapter.number}` : `#${chapter.position}`;
      const title = document.createElement("span");
      title.className = "chapter-title";
      let displayTitle = chapter.title;
      if (chapter.number !== null && chapter.number !== undefined) {
        const stripped = displayTitle.replace(new RegExp(`^Chương\\s+${chapter.number}\\s*[:.:-]?\\s*`, "i"), "").trim();
        if (stripped) displayTitle = stripped;
      }
      title.textContent = displayTitle;
      const pos = document.createElement("span");
      pos.className = "chapter-pos";
      pos.textContent = `Vị trí ${chapter.position}/${chapters.length}`;
      const stateSpan = document.createElement("span");
      stateSpan.className = "chapter-state" + (isRead ? " read" : isReading ? " reading" : "");
      stateSpan.textContent = isRead ? "Đã đọc" : isReading ? "Đang đọc" : "Chưa đọc";
      const start = document.createElement("button");
      start.type = "button";
      start.className = "chapter-start";
      start.dataset.chapterId = chapter.id;
      start.textContent = "▶ Đọc từ đây";
      start.addEventListener("click", () => {
        if (!currentDetail) return;
        window.VoxLensPlayer.startFromChapter(currentDetail, chapter);
      });
      li.append(num, title, pos, stateSpan, start);
      fragment.appendChild(li);
    }
    chapterList.appendChild(fragment);
    nextIndex = end;
  }

  let currentDetail = null;

  function detailCurrentProgressChapter() {
    return currentDetail?.progress?.lastChapterPosition ?? null;
  }

  function refreshResumeHint() {
    resumeStoryHint.textContent = currentDetail ? resumeHintText(currentDetail) : "";
  }

  function applyChapterFilter() {
    const query = chapterSearch.value.replace(/\D/g, "");
    if (chapterSearch.value !== query) chapterSearch.value = query;
    filtered = query
      ? chapters.filter((chapter) => chapter.number !== null && chapter.number !== undefined && String(chapter.number).startsWith(query))
      : chapters.slice();
    chapterList.replaceChildren();
    nextIndex = 0;
    updateChapterCount();
    if (!filtered.length) {
      const li = document.createElement("li");
      li.className = "chapter-empty";
      li.textContent = `Không có chương nào khớp số “${query}”.`;
      chapterList.appendChild(li);
      return;
    }
    appendChapterBatch();
    chapterListWrap.scrollTop = 0;
  }

  function renderDetailHeader(story) {
    detailTitle.textContent = story.title;
    const metaParts = [];
    if (story.author) metaParts.push(`Tác giả: ${story.author}`);
    if (story.status) metaParts.push(`Trạng thái: ${story.status}`);
    metaParts.push(`Tổng ${formatCount((story.chapters || []).length)} chương`);
    detailMeta.textContent = metaParts.join(" · ");
    detailDesc.textContent = story.description || "";
  }

  function stopPreparePolling() {
    if (preparePollTimer) clearInterval(preparePollTimer);
    preparePollTimer = null;
    prepareStoryId = null;
  }

  function prepareCountValue() {
    const raw = Number(prepareChaptersCount.value);
    if (!Number.isFinite(raw) || raw < 1) return 1;
    return Math.min(20, Math.floor(raw));
  }

  function updatePrepareButtonLabel() {
    prepareChaptersBtn.textContent = `Chuẩn bị trước ${prepareCountValue()} chương`;
  }

  function prepareStatusText(job) {
    if (!job) return "Chưa chuẩn bị trước.";
    if (job.status === "running") {
      const pct = job.currentChapterTotal
        ? Math.min(100, Math.round((job.currentChapterDone / job.currentChapterTotal) * 100))
        : 0;
      const current = job.currentChapterTotal
        ? ` · ${job.currentChapterTitle || "chương hiện tại"} (${formatCount(job.currentChapterDone)}/${formatCount(job.currentChapterTotal)} đoạn, ${pct}%)`
        : "";
      return `Đang chuẩn bị trước: ${formatCount(job.completedChapters)}/${formatCount(job.totalChapters)} chương${current} · mới tạo ${formatCount(job.generatedSegments)} đoạn, cache ${formatCount(job.cachedSegments)}${job.fallbackSegments ? `, ${formatCount(job.fallbackSegments)} đoạn phải đổi giọng dự phòng` : ""}. Đã ghim để không bị xoá khỏi cache trước khi nghe.`;
    }
    if (job.status === "done") {
      return `Đã chuẩn bị trước xong ${formatCount(job.totalChapters)} chương (${formatCount(job.totalSegments)} đoạn: mới tạo ${formatCount(job.generatedSegments)}, cache ${formatCount(job.cachedSegments)}).`;
    }
    if (job.status === "error") return `Chuẩn bị trước bị lỗi: ${job.error || "không rõ nguyên nhân"}.`;
    return "";
  }

  function showPrepareJob(job) {
    prepareChaptersStatus.textContent = prepareStatusText(job);
    const running = job?.status === "running";
    prepareChaptersBtn.disabled = running;
    if (running) prepareChaptersBtn.textContent = "Đang chuẩn bị trước…";
    else updatePrepareButtonLabel();
  }

  function startPreparePolling(storyId) {
    stopPreparePolling();
    prepareStoryId = storyId;
    preparePollTimer = setInterval(async () => {
      if (!currentDetail || currentDetail.id !== storyId || prepareStoryId !== storyId) {
        stopPreparePolling();
        return;
      }
      try {
        const data = await api(`/api/library/stories/${encodeURIComponent(storyId)}/prepare`);
        if (!currentDetail || currentDetail.id !== storyId) return;
        showPrepareJob(data.job);
        if (!data.job || data.job.status !== "running") stopPreparePolling();
      } catch (err) {
        prepareChaptersStatus.textContent = `Không kiểm tra được tiến độ chuẩn bị trước: ${err.message}`;
        stopPreparePolling();
      }
    }, 1000);
  }

  async function syncPrepareJob(storyId) {
    showPrepareJob(null);
    try {
      const data = await api(`/api/library/stories/${encodeURIComponent(storyId)}/prepare`);
      if (!currentDetail || currentDetail.id !== storyId) return;
      showPrepareJob(data.job);
      if (data.job?.status === "running") startPreparePolling(storyId);
    } catch {
      /* chưa có tiến độ thì thôi */
    }
  }

  async function startPrepare() {
    if (!currentDetail || prepareChaptersBtn.disabled) return;
    const storyId = currentDetail.id;
    const count = prepareCountValue();
    prepareChaptersCount.value = String(count);
    prepareChaptersBtn.disabled = true;
    prepareChaptersBtn.textContent = "Đang gửi yêu cầu…";
    prepareChaptersStatus.textContent = "Đang bắt đầu chuẩn bị trước…";
    try {
      const data = await api(`/api/library/stories/${encodeURIComponent(storyId)}/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          count,
          vieneuConfig: window.VoxLensSettings?.getVieneuConfig?.() || "nano",
        }),
      });
      if (!currentDetail || currentDetail.id !== storyId) return;
      showPrepareJob(data.job);
      if (data.job?.status === "running") startPreparePolling(storyId);
    } catch (err) {
      prepareChaptersStatus.textContent = `Không bắt đầu được chuẩn bị trước: ${err.message}`;
      showPrepareJob(null);
    }
  }

  async function openStory(storyId) {
    stopPreparePolling();
    const seq = ++detailRequestSeq;
    if (window.VoxLensPlayer) window.VoxLensPlayer.leave();
    playerView.classList.add("hidden");
    listView.classList.add("hidden");
    detail.classList.remove("hidden");
    currentDetail = null;
    startChapterStatus.textContent = "";
    startChapterNumber.value = "";
    showPrepareJob(null);
    resumeStoryHint.textContent = "";
    chapters = [];
    filtered = [];
    nextIndex = 0;
    chapterSearch.value = "";
    chapterList.replaceChildren();
    chapterResultCount.textContent = "";
    detailTitle.textContent = "Đang tải…";
    detailMeta.textContent = "";
    detailDesc.textContent = "";
    detailCover.hidden = true;
    detailCover.removeAttribute("src");
    setDetailStatus("Đang tải chi tiết truyện…", "busy");

    let data;
    try {
      data = await api(`/api/library/stories/${encodeURIComponent(storyId)}`);
    } catch (err) {
      if (seq !== detailRequestSeq) return;
      detailTitle.textContent = "Không mở được truyện";
      setDetailStatus(err.message, "error");
      return;
    }
    if (seq !== detailRequestSeq) return;
    const story = data.story;
    currentDetail = story;
    chapters = story.chapters || [];

    renderDetailHeader(story);
    if (story.cover) {
      detailCover.src = story.cover;
      detailCover.hidden = false;
      detailCover.onerror = () => {
        detailCover.hidden = true;
      };
    }
    setDetailStatus(
      story.progress ? progressText(story) : "Đã tải đủ danh sách chương.",
      "ok",
    );
    refreshResumeHint();
    applyChapterFilter();
    syncPrepareJob(storyId);
  }

  prepareChaptersCount.addEventListener("input", updatePrepareButtonLabel);
  prepareChaptersBtn.addEventListener("click", startPrepare);

  resumeStoryBtn.addEventListener("click", () => {
    if (!currentDetail) return;
    window.VoxLensPlayer.resume(currentDetail);
  });

  startChapterBtn.addEventListener("click", () => {
    if (!currentDetail) return;
    const raw = startChapterNumber.value.trim();
    const number = Number(raw);
    if (!raw || !Number.isFinite(number) || number < 1 || !Number.isInteger(number)) {
      startChapterStatus.textContent = "Hãy nhập số chương hiển thị (số nguyên dương), VD: 1000.";
      startChapterNumber.focus();
      return;
    }
    const chapter = chapters.find((c) => c.number !== null && c.number !== undefined && Number(c.number) === number);
    if (!chapter) {
      startChapterStatus.textContent = `Không có chương nào mang số ${formatCount(number)} trong truyện này.`;
      return;
    }
    startChapterStatus.textContent = `Đang mở chương ${formatCount(number)}… Các chương trước được đánh dấu đã đọc.`;
    window.VoxLensPlayer.startFromChapter(currentDetail, chapter);
  });

  window.addEventListener("voxlens:progress", (event) => {
    const { storyId, progress, rev } = event.detail || {};
    if (!currentDetail || currentDetail.id !== storyId) return;
    currentDetail.progress = progress;
    currentDetail.progressRev = rev;
    refreshResumeHint();
    setDetailStatus(progressText(currentDetail), "ok");
  });

  refreshStoryBtn?.addEventListener("click", async () => {
    if (!currentDetail || refreshStoryBtn.disabled) return;
    const storyId = currentDetail.id;
    refreshStoryBtn.disabled = true;
    setDetailStatus("Đang kiểm tra chương mới từ trang nguồn…", "busy");
    try {
      const data = await api(`/api/library/stories/${encodeURIComponent(storyId)}/refresh`, {
        method: "POST",
      });
      if (!currentDetail || currentDetail.id !== storyId) return;
      currentDetail = data.story;
      chapters = currentDetail.chapters || [];
      renderDetailHeader(currentDetail);
      refreshResumeHint();
      applyChapterFilter();
      const total = formatCount(data.totalChapters ?? chapters.length);
      if (data.addedCount > 0) {
        setDetailStatus(
          `Đã cập nhật: thêm ${formatCount(data.addedCount)} chương mới (tổng ${total} chương).`,
          "ok",
        );
      } else {
        const checkedAt = data.lastCheckedAt
          ? new Date(data.lastCheckedAt).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" })
          : "";
        setDetailStatus(
          `Chưa có chương mới${checkedAt ? ` (đã kiểm tra lúc ${checkedAt})` : ""} · tổng ${total} chương.`,
          "ok",
        );
      }
      refreshLibrary();
    } catch (err) {
      if (!currentDetail || currentDetail.id !== storyId) return;
      setDetailStatus(err.message, "error");
    } finally {
      refreshStoryBtn.disabled = false;
    }
  });

  storyBack.addEventListener("click", () => {
    stopPreparePolling();
    detailRequestSeq++;
    if (window.VoxLensPlayer) window.VoxLensPlayer.leave();
    detail.classList.add("hidden");
    playerView.classList.add("hidden");
    listView.classList.remove("hidden");
    refreshLibrary();
  });

  chapterSearch.addEventListener("input", applyChapterFilter);
  chapterListWrap.addEventListener("scroll", () => {
    if (chapterListWrap.scrollTop + chapterListWrap.clientHeight >= chapterListWrap.scrollHeight - 140) {
      appendChapterBatch();
    }
  });

  addForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const url = storyUrl.value.trim();
    if (!url) {
      setLibraryStatus("Hãy dán link trang giới thiệu truyện trước.", "error");
      storyUrl.focus();
      return;
    }
    addBtn.disabled = true;
    setLibraryStatus(
      "Đang tải trang truyện và toàn bộ danh sách chương (có thể mất vài phút, nghỉ giữa các trang)…",
      "busy",
    );
    try {
      const data = await api("/api/library/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const story = data.story;
      const count = formatCount((story.chapters || []).length || story.totalChapters || 0);
      setLibraryStatus(
        data.existed
          ? `“${story.title}” đã có trong thư viện (${count} chương).`
          : `Đã thêm “${story.title}” với ${count} chương.`,
        "ok",
      );
      storyUrl.value = "";
      await refreshLibrary();
      await openStory(story.id);
    } catch (err) {
      setLibraryStatus(err.message, "error");
    } finally {
      addBtn.disabled = false;
    }
  });

  window.VoxLensLibrary = { openStory };
  switchView("library");
  refreshLibrary().then((ok) => {
    if (ok) setLibraryStatus("Sẵn sàng — dán link trang giới thiệu truyện để thêm vào thư viện.");
  });
})();
