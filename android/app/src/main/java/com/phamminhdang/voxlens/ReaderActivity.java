package com.phamminhdang.voxlens;

import android.app.Activity;
import android.app.AlertDialog;
import android.os.Bundle;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.view.View;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Trình đọc truyện ngoại tuyến: đọc chương đã tải, lưu tiến độ, đọc to bằng TTS hệ thống. */
public class ReaderActivity extends Activity {

    public static final String EXTRA_STORY_ID = "story_id";
    public static final String EXTRA_CHAPTER_IDX = "chapter_idx";

    private LibraryStore store;
    private ExecutorService executor;
    private LibraryStore.Story story;
    private List<LibraryStore.Chapter> chapters = new ArrayList<>();
    private int currentIdx = -1;
    private boolean contentLoaded = false;

    private ScrollView scrollView;
    private TextView contentView;
    private TextView chapterTitleView;
    private TextView prevView;
    private TextView nextView;
    private TextView speakView;

    private TextToSpeech tts;
    private boolean ttsReady = false;
    private boolean speaking = false;
    private List<String> chunks = new ArrayList<>();
    private int nextChunk = 0;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        String storyId = getIntent().getStringExtra(EXTRA_STORY_ID);
        int startIdx = getIntent().getIntExtra(EXTRA_CHAPTER_IDX, 0);
        store = new LibraryStore(this);
        executor = Executors.newSingleThreadExecutor();
        story = storyId == null ? null : store.getStory(storyId);
        if (story == null) {
            finish();
            return;
        }
        setContentView(R.layout.activity_reader);
        scrollView = findViewById(R.id.readerScroll);
        contentView = findViewById(R.id.readerContent);
        chapterTitleView = findViewById(R.id.readerChapterTitle);
        prevView = findViewById(R.id.readerPrev);
        nextView = findViewById(R.id.readerNext);
        speakView = findViewById(R.id.readerSpeak);
        ((TextView) findViewById(R.id.readerStoryTitle)).setText(story.title);

        findViewById(R.id.readerBack).setOnClickListener(v -> finish());
        findViewById(R.id.readerToc).setOnClickListener(v -> showToc());
        prevView.setOnClickListener(v -> openChapter(currentIdx - 1));
        nextView.setOnClickListener(v -> openChapter(currentIdx + 1));
        speakView.setOnClickListener(v -> toggleSpeak());

        chapters = store.getChapters(story.id);
        if (chapters.isEmpty()) {
            finish();
            return;
        }
        initTts();
        if (startIdx < 0 || startIdx >= chapters.size()) startIdx = 0;
        openChapter(startIdx);
    }

    private void initTts() {
        tts = new TextToSpeech(this, status -> {
            if (status == TextToSpeech.SUCCESS && tts != null) {
                int res = tts.setLanguage(new Locale("vi", "VN"));
                if (res == TextToSpeech.LANG_MISSING_DATA || res == TextToSpeech.LANG_NOT_SUPPORTED) {
                    tts.setLanguage(Locale.getDefault());
                }
                ttsReady = true;
            }
        });
        tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override
            public void onStart(String utteranceId) {
            }

            @Override
            public void onDone(String utteranceId) {
                runOnUiThread(() -> speakNextChunk());
            }

            @Override
            public void onError(String utteranceId) {
                runOnUiThread(() -> stopSpeaking());
            }
        });
    }

    private void openChapter(int idx) {
        if (idx < 0 || idx >= chapters.size()) return;
        if (currentIdx == idx && contentLoaded) return;
        if (contentLoaded) saveProgressCurrent();
        stopSpeaking();
        currentIdx = idx;
        contentLoaded = false;
        LibraryStore.Chapter ch = chapters.get(idx);
        chapterTitleView.setText(ch.title);
        updateNav();
        contentView.setOnClickListener(null);
        contentView.setText(R.string.reader_loading);
        String cached = store.getChapterContent(story.id, idx);
        if (cached != null) {
            showContent(ch, cached);
            return;
        }
        final int requested = idx;
        executor.execute(() -> {
            try {
                String text = TruyenFullClient.fetchChapterContent(ch);
                store.saveChapterContent(story.id, requested, text);
                runOnUiThread(() -> {
                    if (isFinishing() || requested != currentIdx) return;
                    ch.hasContent = true;
                    showContent(ch, text);
                });
            } catch (Exception e) {
                String message = e.getMessage() == null ? "lỗi không rõ" : e.getMessage();
                runOnUiThread(() -> {
                    if (isFinishing() || requested != currentIdx) return;
                    contentView.setText(getString(R.string.reader_error, message) + "\n\n" + getString(R.string.reader_need_network));
                    contentView.setOnClickListener(v -> openChapter(requested));
                });
            }
        });
    }

    private void showContent(LibraryStore.Chapter ch, String text) {
        stopSpeaking();
        contentLoaded = true;
        contentView.setText(text);
        LibraryStore.Progress p = store.getProgress(story.id);
        double ratio = (p != null && p.chapterIdx == ch.idx) ? p.scrollRatio : 0;
        scrollView.post(() -> {
            int range = contentView.getHeight() - scrollView.getHeight();
            int target = range > 0 ? (int) Math.round(range * ratio) : 0;
            scrollView.scrollTo(0, target);
        });
        store.saveProgress(story.id, ch.idx, ch.title, ratio);
        updateNav();
    }

    private void updateNav() {
        boolean hasPrev = currentIdx > 0;
        boolean hasNext = currentIdx >= 0 && currentIdx < chapters.size() - 1;
        prevView.setEnabled(hasPrev);
        prevView.setAlpha(hasPrev ? 1f : 0.4f);
        nextView.setEnabled(hasNext);
        nextView.setAlpha(hasNext ? 1f : 0.4f);
    }

    private void saveProgressCurrent() {
        if (currentIdx < 0 || currentIdx >= chapters.size()) return;
        int range = contentView.getHeight() - scrollView.getHeight();
        double ratio = 0;
        if (range > 0) ratio = Math.max(0, Math.min(1, scrollView.getScrollY() / (double) range));
        LibraryStore.Chapter ch = chapters.get(currentIdx);
        store.saveProgress(story.id, currentIdx, ch.title, ratio);
    }

    private void showToc() {
        CharSequence[] titles = new CharSequence[chapters.size()];
        for (int i = 0; i < chapters.size(); i++) {
            titles[i] = (i == currentIdx ? "● " : "") + chapters.get(i).title;
        }
        new AlertDialog.Builder(this)
                .setTitle(getString(R.string.lib_toc_title, chapters.size()))
                .setItems(titles, (d, which) -> {
                    scrollView.scrollTo(0, 0);
                    openChapter(which);
                })
                .show();
    }

    private void toggleSpeak() {
        if (speaking) {
            stopSpeaking();
            return;
        }
        if (!contentLoaded) return;
        String text = contentView.getText() == null ? "" : contentView.getText().toString();
        if (text.trim().isEmpty()) return;
        if (!ttsReady || tts == null) {
            Toast.makeText(this, R.string.reader_tts_not_ready, Toast.LENGTH_SHORT).show();
            return;
        }
        chunks = splitForTts(text);
        if (chunks.isEmpty()) return;
        speaking = true;
        speakView.setText(R.string.reader_stop);
        nextChunk = 1;
        tts.speak(chunks.get(0), TextToSpeech.QUEUE_FLUSH, null, "voxlens-chunk");
    }

    private void speakNextChunk() {
        if (!speaking || tts == null) return;
        if (nextChunk < chunks.size()) {
            tts.speak(chunks.get(nextChunk), TextToSpeech.QUEUE_ADD, null, "voxlens-chunk");
            nextChunk++;
        } else {
            stopSpeaking();
        }
    }

    private void stopSpeaking() {
        if (tts != null) tts.stop();
        speaking = false;
        if (speakView != null) speakView.setText(R.string.reader_speak);
    }

    /** Chia nội dung thành đoạn ≤ 3000 ký tự theo ranh giới dòng/câu để TTS hệ thống đọc ổn định. */
    private static List<String> splitForTts(String text) {
        List<String> result = new ArrayList<>();
        StringBuilder current = new StringBuilder();
        for (String line : text.split("\n")) {
            String piece = line.trim();
            if (piece.isEmpty()) continue;
            while (piece.length() > 3000) {
                if (current.length() > 0) {
                    result.add(current.toString());
                    current.setLength(0);
                }
                result.add(piece.substring(0, 3000));
                piece = piece.substring(3000);
            }
            if (current.length() + piece.length() + 1 > 3000) {
                result.add(current.toString());
                current.setLength(0);
            }
            if (current.length() > 0) current.append('\n');
            current.append(piece);
        }
        if (current.length() > 0) result.add(current.toString());
        return result;
    }

    @Override
    protected void onPause() {
        saveProgressCurrent();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        stopSpeaking();
        if (tts != null) {
            tts.shutdown();
            tts = null;
        }
        if (executor != null) executor.shutdownNow();
        if (store != null) store.close();
        super.onDestroy();
    }
}
