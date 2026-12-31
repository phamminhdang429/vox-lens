package com.phamminhdang.voxlens;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Typeface;
import android.os.Bundle;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.BaseAdapter;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;
import android.widget.Toast;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Thư viện truyện ngoại tuyến: thêm truyện từ truyenfull.live, tải chương, mở trình đọc. */
public class LibraryActivity extends Activity {

    public static final String PREFS = "voxlens_prefs";

    private LibraryStore store;
    private final List<LibraryStore.Story> stories = new ArrayList<>();
    private StoryAdapter adapter;
    private TextView emptyView;
    private ExecutorService executor;
    private AlertDialog busyDialog;
    private volatile boolean downloadCancelled;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_library);
        store = new LibraryStore(this);
        executor = Executors.newSingleThreadExecutor();

        findViewById(R.id.libBack).setOnClickListener(v -> finish());
        findViewById(R.id.libAdd).setOnClickListener(v -> showAddDialog());
        findViewById(R.id.libSync).setOnClickListener(v -> startSync());
        emptyView = findViewById(R.id.libEmpty);
        ListView list = findViewById(R.id.libList);
        adapter = new StoryAdapter();
        list.setAdapter(adapter);
        list.setOnItemClickListener((parent, view, position, id) -> {
            if (position < stories.size()) openStory(stories.get(position));
        });
        list.setOnItemLongClickListener((parent, view, position, id) -> {
            if (position < stories.size()) showStoryMenu(stories.get(position));
            return true;
        });
    }

    @Override
    protected void onResume() {
        super.onResume();
        reload();
    }

    @Override
    protected void onDestroy() {
        if (busyDialog != null && busyDialog.isShowing()) busyDialog.dismiss();
        if (executor != null) executor.shutdownNow();
        if (store != null) store.close();
        super.onDestroy();
    }

    private void reload() {
        stories.clear();
        stories.addAll(store.listStories());
        adapter.notifyDataSetChanged();
        emptyView.setVisibility(stories.isEmpty() ? View.VISIBLE : View.GONE);
    }

    private void openStory(LibraryStore.Story s) {
        int idx = s.progressChapterIdx >= 0 ? s.progressChapterIdx : 0;
        if (s.totalChapters > 0 && idx >= s.totalChapters) idx = s.totalChapters - 1;
        openReader(s.id, idx);
    }

    private void openReader(String storyId, int idx) {
        Intent i = new Intent(this, ReaderActivity.class);
        i.putExtra(ReaderActivity.EXTRA_STORY_ID, storyId);
        i.putExtra(ReaderActivity.EXTRA_CHAPTER_IDX, idx);
        startActivity(i);
    }

    private void showStoryMenu(LibraryStore.Story s) {
        String[] options = {getString(R.string.lib_open), getString(R.string.lib_toc),
                getString(R.string.lib_download_title), getString(R.string.lib_sync), getString(R.string.lib_delete)};
        new AlertDialog.Builder(this)
                .setTitle(s.title)
                .setItems(options, (d, which) -> {
                    if (which == 0) openStory(s);
                    else if (which == 1) showToc(s);
                    else if (which == 2) confirmDownloadAll(s);
                    else if (which == 3) startSync();
                    else if (which == 4) confirmDelete(s);
                })
                .show();
    }

    private void showToc(LibraryStore.Story s) {
        List<LibraryStore.Chapter> chapters = store.getChapters(s.id);
        if (chapters.isEmpty()) {
            Toast.makeText(this, R.string.lib_empty, Toast.LENGTH_SHORT).show();
            return;
        }
        CharSequence[] titles = new CharSequence[chapters.size()];
        for (int i = 0; i < chapters.size(); i++) {
            LibraryStore.Chapter c = chapters.get(i);
            titles[i] = (i == s.progressChapterIdx ? "● " : "") + c.title;
        }
        new AlertDialog.Builder(this)
                .setTitle(getString(R.string.lib_toc_title, chapters.size()))
                .setItems(titles, (d, which) -> openReader(s.id, which))
                .show();
    }

    private void showAddDialog() {
        EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setHint("https://truyenfull.live/ten-truyen/");
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setTextColor(getColor(R.color.text_primary));
        input.setHintTextColor(getColor(R.color.text_muted));
        input.setBackgroundResource(R.drawable.bg_edit);
        int pad = dp(12);
        input.setPadding(pad, pad, pad, pad);
        LinearLayout wrap = new LinearLayout(this);
        wrap.setPadding(dp(20), dp(8), dp(20), 0);
        wrap.addView(input, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        new AlertDialog.Builder(this)
                .setTitle(R.string.lib_add_title)
                .setMessage(R.string.lib_add_hint)
                .setView(wrap)
                .setPositiveButton(R.string.lib_download, (d, w) -> addStory(input.getText().toString()))
                .setNegativeButton(R.string.lib_cancel, null)
                .show();
    }

    private void addStory(String url) {
        showBusy(getString(R.string.lib_loading), null);
        executor.execute(() -> {
            try {
                TruyenFullClient.LoadedStory loaded = TruyenFullClient.fetchStory(url, message -> runOnUiThread(() -> {
                    if (!isFinishing() && busyDialog != null && busyDialog.isShowing()) busyDialog.setMessage(message);
                }));
                LibraryStore.Story existing = store.getStory(loaded.story.id);
                if (existing != null) {
                    loaded.story.addedAt = existing.addedAt;
                    // Giữ tiến độ đang đọc khi tải lại danh sách chương.
                    if (existing.progressChapterIdx >= 0) {
                        store.saveProgress(loaded.story.id, Math.min(existing.progressChapterIdx, loaded.chapters.size() - 1),
                                existing.progressChapterTitle, existing.progressScrollRatio);
                    }
                }
                store.saveStory(loaded.story, loaded.chapters);
                runOnUiThread(() -> {
                    dismissBusy();
                    if (!isFinishing()) {
                        Toast.makeText(this, getString(R.string.lib_added, loaded.story.title, loaded.chapters.size()), Toast.LENGTH_LONG).show();
                        reload();
                    }
                });
            } catch (Exception e) {
                runOnUiThread(() -> {
                    dismissBusy();
                    if (!isFinishing()) {
                        Toast.makeText(this, getString(R.string.lib_load_error, safeMessage(e)), Toast.LENGTH_LONG).show();
                    }
                });
            }
        });
    }

    private void confirmDelete(LibraryStore.Story s) {
        new AlertDialog.Builder(this)
                .setTitle(R.string.lib_delete_title)
                .setMessage(getString(R.string.lib_delete_message, s.title))
                .setPositiveButton(R.string.lib_delete, (d, w) -> {
                    store.deleteStory(s.id);
                    Toast.makeText(this, R.string.lib_deleted, Toast.LENGTH_SHORT).show();
                    reload();
                })
                .setNegativeButton(R.string.lib_cancel, null)
                .show();
    }

    private void confirmDownloadAll(LibraryStore.Story s) {
        List<LibraryStore.Chapter> chapters = store.getChapters(s.id);
        int missing = 0;
        for (LibraryStore.Chapter c : chapters) {
            if (!c.hasContent) missing++;
        }
        if (missing == 0) {
            Toast.makeText(this, getString(R.string.lib_download_done, 0), Toast.LENGTH_SHORT).show();
            return;
        }
        final int need = missing;
        new AlertDialog.Builder(this)
                .setTitle(R.string.lib_download_title)
                .setMessage(getString(R.string.lib_download_message, need))
                .setPositiveButton(R.string.lib_download_start, (d, w) -> downloadAll(s, chapters, need))
                .setNegativeButton(R.string.lib_cancel, null)
                .show();
    }

    private void downloadAll(LibraryStore.Story story, List<LibraryStore.Chapter> chapters, int missing) {
        downloadCancelled = false;
        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle(getString(R.string.lib_download_title, story.title))
                .setMessage(getString(R.string.lib_downloading_progress, 0, missing))
                .setNegativeButton(R.string.lib_cancel, (d, w) -> downloadCancelled = true)
                .setCancelable(false)
                .create();
        dialog.show();
        executor.execute(() -> {
            int done = 0;
            int total = chapters.size();
            String failure = null;
            for (int i = 0; i < total; i++) {
                if (downloadCancelled) break;
                LibraryStore.Chapter ch = chapters.get(i);
                if (ch.hasContent) continue;
                final int shown = done;
                final int pos = i + 1;
                runOnUiThread(() -> {
                    if (!isFinishing() && dialog.isShowing()) {
                        dialog.setMessage(getString(R.string.lib_downloading_progress, pos, total));
                    }
                });
                try {
                    String content = TruyenFullClient.fetchChapterContent(ch);
                    store.saveChapterContent(story.id, ch.idx, content);
                    done++;
                } catch (Exception e) {
                    failure = safeMessage(e);
                    break;
                }
                final int after = done;
                runOnUiThread(() -> {
                    if (!isFinishing() && dialog.isShowing()) {
                        dialog.setMessage(getString(R.string.lib_downloading_progress, pos, total));
                    }
                });
                try {
                    Thread.sleep(650);
                } catch (InterruptedException e) {
                    failure = null;
                    break;
                }
            }
            final int finished = done;
            final boolean cancelled = downloadCancelled;
            final String error = failure;
            runOnUiThread(() -> {
                if (dialog.isShowing()) dialog.dismiss();
                if (isFinishing()) return;
                String msg;
                if (error != null) msg = getString(R.string.lib_download_failed, error, finished);
                else if (cancelled) msg = getString(R.string.lib_download_stopped, finished);
                else msg = getString(R.string.lib_download_done, finished);
                Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
                reload();
            });
        });
    }

    private void startSync() {
        showBusy(getString(R.string.lib_sync_running), null);
        executor.execute(() -> {
            try {
                String detail = SyncClient.sync(this, store);
                runOnUiThread(() -> {
                    dismissBusy();
                    if (!isFinishing()) {
                        Toast.makeText(this, getString(R.string.lib_sync_ok, detail), Toast.LENGTH_LONG).show();
                        reload();
                    }
                });
            } catch (Exception e) {
                runOnUiThread(() -> {
                    dismissBusy();
                    if (!isFinishing()) {
                        Toast.makeText(this, getString(R.string.lib_sync_error, safeMessage(e)), Toast.LENGTH_LONG).show();
                    }
                });
            }
        });
    }

    private void showBusy(String message, String title) {
        if (busyDialog != null && busyDialog.isShowing()) busyDialog.dismiss();
        AlertDialog.Builder b = new AlertDialog.Builder(this);
        if (title != null) b.setTitle(title);
        b.setMessage(message).setCancelable(false);
        busyDialog = b.create();
        busyDialog.show();
    }

    private void dismissBusy() {
        if (busyDialog != null && busyDialog.isShowing()) busyDialog.dismiss();
    }

    private String safeMessage(Exception e) {
        String m = e == null ? null : e.getMessage();
        return (m == null || m.trim().isEmpty()) ? "lỗi không rõ" : m;
    }

    private int dp(int value) {
        return (int) (value * getResources().getDisplayMetrics().density + 0.5f);
    }

    private class StoryAdapter extends BaseAdapter {
        @Override
        public int getCount() {
            return stories.size();
        }

        @Override
        public Object getItem(int position) {
            return stories.get(position);
        }

        @Override
        public long getItemId(int position) {
            return position;
        }

        @Override
        public View getView(int position, View convertView, ViewGroup parent) {
            LinearLayout row = new LinearLayout(LibraryActivity.this);
            row.setOrientation(LinearLayout.VERTICAL);
            row.setBackgroundResource(R.drawable.bg_card);
            int pad = dp(14);
            row.setPadding(pad, pad, pad, pad);

            LibraryStore.Story s = stories.get(position);
            TextView title = new TextView(LibraryActivity.this);
            title.setText(s.title);
            title.setTextColor(getColor(R.color.text_primary));
            title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
            title.setTypeface(Typeface.DEFAULT_BOLD);
            row.addView(title);

            TextView meta = new TextView(LibraryActivity.this);
            String author = s.author == null || s.author.trim().isEmpty() ? "Chưa rõ tác giả" : s.author.trim();
            meta.setText(getString(R.string.lib_row_meta, author, s.totalChapters, s.cachedChapters));
            meta.setTextColor(getColor(R.color.text_muted));
            meta.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            meta.setPadding(0, dp(4), 0, 0);
            row.addView(meta);

            TextView progress = new TextView(LibraryActivity.this);
            if (s.progressChapterIdx >= 0 && s.totalChapters > 0) {
                int pct = Math.round((s.progressChapterIdx + 1) * 100f / s.totalChapters);
                progress.setText(getString(R.string.lib_row_progress, "chương " + (s.progressChapterIdx + 1) + "/" + s.totalChapters + " (" + pct + "%)"));
                progress.setTextColor(getColor(R.color.accent));
            } else {
                progress.setText(R.string.lib_row_no_progress);
                progress.setTextColor(getColor(R.color.text_muted));
            }
            progress.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            progress.setPadding(0, dp(4), 0, 0);
            row.addView(progress);

            if (s.description != null && !s.description.trim().isEmpty()) {
                TextView desc = new TextView(LibraryActivity.this);
                desc.setText(s.description.trim());
                desc.setMaxLines(2);
                desc.setEllipsize(android.text.TextUtils.TruncateAt.END);
                desc.setTextColor(getColor(R.color.text_muted));
                desc.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
                desc.setPadding(0, dp(6), 0, 0);
                row.addView(desc);
            }
            row.setGravity(Gravity.START);
            return row;
        }
    }
}
