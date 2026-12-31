(() => {
  const byId = (id) => document.getElementById(id);
  const els = {
    view: byId("readerView"), shelf: byId("readerShelf"), books: byId("readerBookshelf"), shelfStatus: byId("readerShelfStatus"),
    reader: byId("bookReader"), stage: byId("readerStage"), text: byId("readerText"), strip: byId("readerPageStrip"),
    title: byId("readerBookTitle"), chapter: byId("readerChapterLabel"), pageStatus: byId("readerPageStatus"),
    back: byId("readerBack"), prev: byId("readerPrev"), next: byId("readerNext"), toolbar: byId("readerToolbar"), reveal: byId("readerRevealZone"),
    toc: byId("readerToc"), settings: byId("readerSettings"), scrim: byId("readerScrim"), tocButton: byId("readerOpenToc"), settingsButton: byId("readerOpenSettings"),
    closeToc: byId("readerCloseToc"), closeSettings: byId("readerCloseSettings"), search: byId("readerChapterSearch"), chapterList: byId("readerChapterList"),
    fontSize: byId("readerFontSize"), fontSizeValue: byId("readerFontSizeValue"), fontFamily: byId("readerFontFamily"), lineHeight: byId("readerLineHeight"),
    lineHeightValue: byId("readerLineHeightValue"), width: byId("readerWidth"), theme: byId("readerTheme"), mode: byId("readerMode"),
  };
  const PREFS_KEY = "voxlens.reader.prefs.v1";
  const defaults = { fontSize: "20", fontFamily: "Georgia, 'Noto Serif', serif", lineHeight: "1.8", width: "720", theme: "auto", mode: "scroll" };
  const state = { stories: [], story: null, chapters: [], chapterIndex: -1, content: null, rev: 0, progress: null, saveTimer: null, saveTail: Promise.resolve(), conflict: false, page: 0, pageCount: 1, hideTimer: null };

  function parsePrefs() {
    try { return { ...defaults, ...JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") }; }
    catch { return { ...defaults }; }
  }
  const prefs = parsePrefs();

  function applyPrefs() {
    els.fontSize.value = prefs.fontSize;
    els.fontSizeValue.textContent = `${prefs.fontSize} px`;
    els.fontFamily.value = prefs.fontFamily;
    els.lineHeight.value = prefs.lineHeight;
    els.lineHeightValue.textContent = Number(prefs.lineHeight).toFixed(2).replace(/0$/, "");
    els.width.value = prefs.width;
    els.theme.value = prefs.theme;
    els.mode.value = prefs.mode;
    els.reader.dataset.theme = prefs.theme;
    els.stage.dataset.mode = prefs.mode;
    els.reader.style.setProperty("--reader-font-size", `${prefs.fontSize}px`);
    els.reader.style.setProperty("--reader-font-family", prefs.fontFamily);
    els.reader.style.setProperty("--reader-line-height", prefs.lineHeight);
    els.reader.style.setProperty("--reader-width", `${prefs.width}px`);
    els.reader.classList.toggle("reader-paged", prefs.mode === "page");
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* storage unavailable */ }
    updatePages();
  }

  async function api(url, options) {
    const response = await fetch(url, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Máy chủ trả lỗi HTTP ${response.status}.`);
    return data;
  }

  function completionPercent(story) {
    const total = Number(story.totalChapters || story.chapters?.length || 0);
    if (!total) return 0;
    const done = Number(story.progress?.readThroughPosition || 0);
    return Math.max(0, Math.min(100, Math.floor((done / total) * 100)));
  }

  function renderShelf() {
    els.books.replaceChildren();
    if (!state.stories.length) {
      const empty = document.createElement("p");
      empty.className = "reader-empty";
      empty.textContent = "Kệ sách đang trống. Thêm truyện trong mục Nghe AI để đọc ở đây.";
      els.books.appendChild(empty);
      return;
    }
    for (const story of state.stories) {
      const card = document.createElement("article");
      card.className = "reader-book-card";
      const cover = document.createElement("div");
      cover.className = "reader-book-cover";
      if (story.cover) {
        const image = document.createElement("img");
        image.src = story.cover;
        image.alt = `Bìa ${story.title}`;
        image.loading = "lazy";
        image.addEventListener("error", () => { image.remove(); cover.classList.add("reader-cover-empty"); });
        cover.appendChild(image);
      } else {
        cover.classList.add("reader-cover-empty");
        cover.textContent = "📖";
      }
      const info = document.createElement("div");
      info.className = "reader-book-info";
      const title = document.createElement("h3");
      title.textContent = story.title;
      const author = document.createElement("p");
      author.className = "hint";
      author.textContent = story.author || "Chưa rõ tác giả";
      const percent = completionPercent(story);
      const meter = document.createElement("div");
      meter.className = "reader-progress-meter";
      const fill = document.createElement("span");
      fill.style.width = `${percent}%`;
      meter.appendChild(fill);
      const progressLabel = document.createElement("p");
      progressLabel.className = "reader-progress-label";
      progressLabel.textContent = `${percent}% đã đọc`;
      const resume = document.createElement("button");
      resume.className = "btn primary reader-resume";
      resume.type = "button";
      resume.textContent = "Đọc tiếp";
      resume.addEventListener("click", () => openBook(story.id));
      info.append(title, author, meter, progressLabel, resume);
      card.append(cover, info);
      els.books.appendChild(card);
    }
  }

  async function refreshShelf() {
    try {
      const data = await api("/api/library/stories");
      state.stories = data.stories || [];
      els.shelfStatus.textContent = `${state.stories.length} cuốn`;
      renderShelf();
    } catch (err) {
      els.shelfStatus.textContent = err.message;
    }
  }

  function chapterName(chapter, index) {
    const number = chapter.number ?? chapter.position ?? index + 1;
    return `Chương ${number}${chapter.title ? ` · ${chapter.title}` : ""}`;
  }

  function renderToc(filter = "") {
    const query = filter.trim().toLocaleLowerCase("vi");
    els.chapterList.replaceChildren();
    for (let i = 0; i < state.chapters.length; i++) {
      const chapter = state.chapters[i];
      const label = chapterName(chapter, i);
      if (query && !label.toLocaleLowerCase("vi").includes(query)) continue;
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.classList.toggle("active", i === state.chapterIndex);
      button.addEventListener("click", () => loadChapter(i, 0));
      item.appendChild(button);
      els.chapterList.appendChild(item);
    }
  }

  function renderText(text) {
    els.text.replaceChildren();
    const source = String(text || "").replace(/\r\n?/g, "\n");
    const parts = source.split(/(\n)/);
    let previous = null;
    for (const part of parts) {
      if (!part) continue;
      if (part === "\n" && previous) {
        previous.textContent += part;
        continue;
      }
      const paragraph = document.createElement("p");
      paragraph.textContent = part;
      els.text.appendChild(paragraph);
      previous = paragraph;
    }
  }

  function updatePages() {
    if (!state.content) return;
    requestAnimationFrame(() => {
      els.reader.style.setProperty("--reader-column-width", `${els.strip.clientWidth}px`);
      const size = prefs.mode === "page" ? pageStep() : els.stage.clientHeight;
      const extent = prefs.mode === "page" ? els.text.scrollWidth : els.text.scrollHeight;
      state.pageCount = Math.max(1, Math.ceil(extent / Math.max(1, size)));
      state.page = Math.min(state.page, state.pageCount - 1);
      if (prefs.mode === "page") {
        els.text.style.transform = `translateX(${-state.page * size}px)`;
      } else {
        els.text.style.transform = "none";
      }
      updatePageStatus();
    });
  }

  function pageStep() {
    return Math.max(1, els.strip.clientWidth + 44);
  }

  function updatePageStatus() {
    const modeLabel = prefs.mode === "page" ? "Trang" : "Màn hình";
    els.pageStatus.textContent = `${modeLabel} ${Math.min(state.page + 1, state.pageCount)} / ${state.pageCount}`;
    els.prev.textContent = prefs.mode === "page" ? "← Trang trước" : "↑ Trước";
    els.next.textContent = prefs.mode === "page" ? "Trang sau →" : "↓ Sau";
  }

  function charOffsetAtPoint(x, y) {
    let position;
    if (document.caretPositionFromPoint) position = document.caretPositionFromPoint(x, y);
    else if (document.caretRangeFromPoint) {
      const range = document.caretRangeFromPoint(x, y);
      if (range) position = { offsetNode: range.startContainer, offset: range.startOffset };
    }
    if (!position?.offsetNode || !els.text.contains(position.offsetNode)) return null;
    const range = document.createRange();
    range.selectNodeContents(els.text);
    range.setEnd(position.offsetNode, position.offset);
    return range.toString().length;
  }

  function currentOffset() {
    if (!state.content) return 0;
    const rect = els.stage.getBoundingClientRect();
    const x = prefs.mode === "page" ? els.strip.getBoundingClientRect().left + 28 : rect.left + Math.min(rect.width - 24, rect.width * 0.25);
    const y = rect.top + 22;
    const caret = charOffsetAtPoint(x, y);
    if (caret !== null) return Math.max(0, Math.min(state.content.text.length, caret));
    const available = prefs.mode === "page"
      ? Math.max(1, state.pageCount - 1)
      : Math.max(1, els.text.scrollHeight - els.stage.clientHeight);
    const location = prefs.mode === "page" ? state.page : els.stage.scrollTop;
    return Math.round((location / available) * state.content.text.length);
  }

  function moveToOffset(offset) {
    if (!state.content) return;
    const wanted = Math.max(0, Math.min(state.content.text.length, Number(offset) || 0));
    let remaining = wanted;
    const walker = document.createTreeWalker(els.text, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (remaining <= node.textContent.length) {
        const range = document.createRange();
        range.setStart(node, remaining);
        range.setEnd(node, remaining);
        const rect = range.getBoundingClientRect();
        const stageRect = els.stage.getBoundingClientRect();
        if (prefs.mode === "page") {
          const step = pageStep();
          state.page = Math.max(0, Math.floor((rect.left - stageRect.left + state.page * step) / step));
          state.page = Math.min(state.page, state.pageCount - 1);
          updatePages();
        } else {
          els.stage.scrollTop = Math.max(0, rect.top - stageRect.top + els.stage.scrollTop - 24);
        }
        return;
      }
      remaining -= node.textContent.length;
    }
  }

  async function saveProgress(offset = currentOffset(), finished = false) {
    if (!state.story || !state.content || state.conflict) return;
    const chapter = state.chapters[state.chapterIndex];
    const chaptersProgress = state.progress?.chapters && typeof state.progress.chapters === "object"
      ? structuredClone(state.progress.chapters) : {};
    const entry = chaptersProgress[chapter.id] || { heard: {} };
    entry.charOffset = Math.max(0, Math.min(state.content.text.length, Math.round(offset)));
    if (!entry.heard || typeof entry.heard !== "object") entry.heard = {};
    chaptersProgress[chapter.id] = entry;
    const readThrough = Math.max(Number(state.progress?.readThroughPosition || 0), finished ? chapter.position : 0);
    const payload = {
      lastChapterId: chapter.id,
      lastChapterPosition: chapter.position,
      charOffset: entry.charOffset,
      readThroughPosition: readThrough,
      chapters: chaptersProgress,
    };
    state.progress = payload;
    const storyId = state.story.id;
    const task = state.saveTail.then(async () => {
      const response = await fetch(`/api/library/stories/${encodeURIComponent(storyId)}/progress`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rev: state.rev, progress: payload }),
      });
      const data = await response.json().catch(() => ({}));
      if (response.status === 409) {
        state.conflict = true;
        els.shelfStatus.textContent = "Tiến trình vừa đổi ở chế độ khác. Hãy tải lại sách để đồng bộ.";
        return;
      }
      if (!response.ok) throw new Error(data.error || "Không lưu được vị trí đọc.");
      state.rev = data.rev;
      state.progress = data.progress;
      window.dispatchEvent(new CustomEvent("voxlens:progress", { detail: { storyId, progress: data.progress, rev: data.rev } }));
    }).catch((err) => { els.pageStatus.textContent = err.message; });
    state.saveTail = task;
    return task;
  }

  function scheduleSave() {
    if (state.saveTimer) clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      const offset = currentOffset();
      const finished = offset >= (state.content?.text.length || 0) - 8;
      saveProgress(offset, finished);
    }, 900);
  }

  async function loadChapter(index, offset = null, { completeCurrent = false } = {}) {
    if (!state.story || index < 0 || index >= state.chapters.length) return;
    if (state.content && state.chapterIndex >= 0 && index !== state.chapterIndex) {
      const current = currentOffset();
      const completed = completeCurrent || current >= state.content.text.length - 8;
      await saveProgress(completed ? state.content.text.length : current, completed);
    }
    const chapter = state.chapters[index];
    els.chapter.textContent = "Đang tải chương…";
    try {
      const data = await api(`/api/library/stories/${encodeURIComponent(state.story.id)}/chapters/${encodeURIComponent(chapter.id)}/content`);
      state.chapterIndex = index;
      state.content = data;
      state.page = 0;
      els.chapter.textContent = data.title || chapterName(chapter, index);
      renderText(data.text || "");
      renderToc(els.search.value);
      updatePages();
      const from = offset === null ? (state.progress?.chapters?.[chapter.id]?.charOffset ?? (state.progress?.lastChapterId === chapter.id ? state.progress.charOffset : 0)) : offset;
      requestAnimationFrame(() => {
        moveToOffset(from);
        updatePages();
      });
      scheduleSave();
    } catch (err) {
      els.chapter.textContent = "Không mở được chương";
      els.pageStatus.textContent = err.message;
    }
  }

  async function openBook(storyId) {
    try {
      const { story } = await api(`/api/library/stories/${encodeURIComponent(storyId)}`);
      const progressData = await api(`/api/library/stories/${encodeURIComponent(storyId)}/progress`);
      state.story = story;
      state.chapters = story.chapters || [];
      state.progress = progressData.progress || { lastChapterId: null, lastChapterPosition: 0, charOffset: 0, readThroughPosition: 0, chapters: {} };
      state.rev = progressData.rev || 0;
      state.conflict = false;
      state.chapterIndex = state.chapters.findIndex((chapter) => chapter.id === state.progress.lastChapterId);
      if (state.chapterIndex < 0) state.chapterIndex = 0;
      els.title.textContent = story.title || "Đang đọc sách";
      els.reader.classList.remove("hidden");
      els.shelf.classList.add("hidden");
      document.body.classList.add("book-reading");
      renderToc();
      applyPrefs();
      await loadChapter(state.chapterIndex, state.progress.charOffset || 0);
      revealChrome();
    } catch (err) {
      els.shelfStatus.textContent = err.message;
    }
  }

  async function closeBook({ returnToShelf = true } = {}) {
    if (state.saveTimer) clearTimeout(state.saveTimer);
    state.saveTimer = null;
    if (state.content && state.chapterIndex >= 0) await saveProgress(currentOffset());
    els.reader.classList.add("hidden");
    document.body.classList.remove("book-reading");
    closeDrawers();
    if (returnToShelf) {
      els.shelf.classList.remove("hidden");
      refreshShelf();
    }
    state.story = null;
    state.content = null;
    state.chapters = [];
    state.chapterIndex = -1;
  }

  function openDrawer(which) {
    const target = which === "toc" ? els.toc : els.settings;
    const other = which === "toc" ? els.settings : els.toc;
    other.classList.remove("open");
    other.setAttribute("aria-hidden", "true");
    target.classList.add("open");
    target.setAttribute("aria-hidden", "false");
    els.scrim.classList.remove("hidden");
    (which === "toc" ? els.tocButton : els.settingsButton).setAttribute("aria-expanded", "true");
    revealChrome();
  }

  function closeDrawers() {
    els.toc.classList.remove("open");
    els.settings.classList.remove("open");
    els.toc.setAttribute("aria-hidden", "true");
    els.settings.setAttribute("aria-hidden", "true");
    els.scrim.classList.add("hidden");
    els.tocButton.setAttribute("aria-expanded", "false");
    els.settingsButton.setAttribute("aria-expanded", "false");
  }

  function revealChrome() {
    els.reader.classList.remove("chrome-hidden");
    if (state.hideTimer) clearTimeout(state.hideTimer);
    if (els.toc.classList.contains("open") || els.settings.classList.contains("open")) return;
    state.hideTimer = setTimeout(() => els.reader.classList.add("chrome-hidden"), 2400);
  }

  function turnPage(direction) {
    const step = prefs.mode === "page" ? pageStep() : els.stage.clientHeight;
    const maxOffset = prefs.mode === "page"
      ? Math.max(0, state.pageCount - 1)
      : Math.max(0, Math.ceil((els.stage.scrollHeight - els.stage.clientHeight) / Math.max(1, step)));
    const next = state.page + direction;
    if (next < 0) {
      if (state.chapterIndex > 0) loadChapter(state.chapterIndex - 1, null);
      return;
    }
    if (next > maxOffset) {
      if (state.chapterIndex < state.chapters.length - 1) loadChapter(state.chapterIndex + 1, 0, { completeCurrent: true });
      else saveProgress(state.content?.text.length || 0, true);
      return;
    }
    state.page = next;
    if (prefs.mode === "page") {
      els.text.style.transform = `translateX(${-state.page * step}px)`;
    } else {
      const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      els.stage.scrollTo({ top: state.page * step, behavior: reducedMotion ? "auto" : "smooth" });
    }
    updatePageStatus();
    scheduleSave();
  }

  els.back.addEventListener("click", () => closeBook());
  els.prev.addEventListener("click", () => turnPage(-1));
  els.next.addEventListener("click", () => turnPage(1));
  els.tocButton.addEventListener("click", () => openDrawer("toc"));
  els.settingsButton.addEventListener("click", () => openDrawer("settings"));
  els.closeToc.addEventListener("click", closeDrawers);
  els.closeSettings.addEventListener("click", closeDrawers);
  els.scrim.addEventListener("click", closeDrawers);
  els.search.addEventListener("input", () => renderToc(els.search.value));
  els.stage.addEventListener("scroll", () => {
    if (prefs.mode !== "scroll") return;
    state.page = Math.max(0, Math.round(els.stage.scrollTop / Math.max(1, els.stage.clientHeight)));
    updatePageStatus();
    scheduleSave();
  }, { passive: true });
  for (const setting of [els.fontSize, els.fontFamily, els.lineHeight, els.width, els.theme, els.mode]) {
    const eventName = setting.tagName === "SELECT" ? "change" : "input";
    setting.addEventListener(eventName, () => {
      const offset = currentOffset();
      prefs.fontSize = els.fontSize.value;
      prefs.fontFamily = els.fontFamily.value;
      prefs.lineHeight = els.lineHeight.value;
      prefs.width = els.width.value;
      prefs.theme = els.theme.value;
      prefs.mode = els.mode.value;
      els.fontSizeValue.textContent = `${prefs.fontSize} px`;
      els.lineHeightValue.textContent = Number(prefs.lineHeight).toFixed(2).replace(/0$/, "");
      applyPrefs();
      requestAnimationFrame(() => moveToOffset(offset));
    });
  }
  els.reader.addEventListener("mousemove", (event) => {
    if (event.clientY <= 92) revealChrome();
  });
  els.reveal.addEventListener("mouseenter", revealChrome);
  els.toolbar.addEventListener("mouseenter", revealChrome);
  els.reader.addEventListener("focusin", revealChrome);
  els.reader.addEventListener("keydown", (event) => {
    if (els.reader.classList.contains("hidden") || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.target.matches("input, select, textarea")) return;
    if (event.key === "ArrowLeft") { event.preventDefault(); turnPage(-1); }
    else if (event.key === "ArrowRight") { event.preventDefault(); turnPage(1); }
    else if (event.key === "Escape") closeDrawers();
  });
  window.addEventListener("voxlens:theme-change", () => {
    prefs.theme = "auto";
    applyPrefs();
  });
  window.addEventListener("voxlens:view-change", (event) => {
    if (event.detail?.view !== "reader" && state.story) closeBook({ returnToShelf: false });
  });
  window.addEventListener("resize", updatePages);

  applyPrefs();
  refreshShelf();
  window.VoxLensReader = { refreshShelf, openBook };
})();
