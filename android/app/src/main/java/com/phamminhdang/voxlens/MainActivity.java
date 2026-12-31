package com.phamminhdang.voxlens;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.provider.MediaStore;
import android.speech.tts.TextToSpeech;
import android.text.Editable;
import android.text.Spanned;
import android.text.TextWatcher;
import android.text.style.BackgroundColorSpan;
import android.view.View;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.SeekBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.core.content.FileProvider;

import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

public class MainActivity extends Activity implements TtsService.Listener {

    private static final int REQ_PICK_IMAGE = 1001;
    private static final int REQ_CAPTURE_IMAGE = 1002;
    private static final int REQ_NOTIFICATIONS = 1003;

    private static final String STATE_TEXT = "recognized_text";
    private static final String STATE_SPEED = "speed_progress";

    private static final String PREFS_NAME = "voxlens_prefs";
    private static final String KEY_SPEED = "speed_progress";
    private static final String KEY_AUTO_READ = "auto_read";
    private static final String KEY_HISTORY = "history";
    private static final String KEY_NOTIF_ASKED = "notif_asked";
    private static final int MAX_HISTORY = 30;
    private static final int MAX_HISTORY_TEXT = 20000;

    private ImageView imagePreview;
    private TextView imageHint;
    private TextView statusText;
    private TextView speedValue;
    private EditText editText;
    private SeekBar speedBar;
    private CheckBox autoReadCheck;
    private TextView btnPause;

    private TextRecognizer recognizer;
    private SharedPreferences prefs;

    private TtsService ttsService;
    private boolean serviceBound = false;

    private boolean ttsReady = false;
    private boolean ttsUnavailable = false;
    private boolean ttsHasOfflineVoice = false;
    private int playbackState = TtsService.STATE_IDLE;
    private boolean sawPlaybackError = false;

    private int ocrSeq = 0;

    private Uri pendingCaptureUri;
    private File pendingCaptureFile;

    private String spokenText = null;
    private BackgroundColorSpan highlightSpan = null;
    private final Map<Integer, int[]> highlightRanges = new HashMap<>();
    private int highlightIndex = -1;
    private int highlightCursor = 0;

    private final ServiceConnection serviceConnection = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder service) {
            if (!(service instanceof TtsService.LocalBinder)) {
                return;
            }
            ttsService = ((TtsService.LocalBinder) service).getService();
            serviceBound = true;
            ttsService.setSpeechRate(getSpeechRate());
            ttsService.setListener(MainActivity.this);
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            ttsService = null;
            serviceBound = false;
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);

        imagePreview = findViewById(R.id.imagePreview);
        imageHint = findViewById(R.id.imageHint);
        statusText = findViewById(R.id.statusText);
        speedValue = findViewById(R.id.speedValue);
        editText = findViewById(R.id.editText);
        speedBar = findViewById(R.id.speedBar);
        autoReadCheck = findViewById(R.id.chkAutoRead);
        btnPause = findViewById(R.id.btnPause);

        recognizer = TextRecognition.getClient(new TextRecognizerOptions.Builder().build());

        int savedSpeed = savedInstanceState != null
                ? savedInstanceState.getInt(STATE_SPEED, prefs.getInt(KEY_SPEED, 50))
                : prefs.getInt(KEY_SPEED, 50);
        speedBar.setProgress(Math.max(0, Math.min(100, savedSpeed)));
        if (savedInstanceState != null) {
            editText.setText(savedInstanceState.getString(STATE_TEXT, ""));
        }
        autoReadCheck.setChecked(prefs.getBoolean(KEY_AUTO_READ, true));

        findViewById(R.id.btnPick).setOnClickListener(v -> pickImage());
        findViewById(R.id.btnCamera).setOnClickListener(v -> captureImage());
        findViewById(R.id.btnPaste).setOnClickListener(v -> pasteImage());
        findViewById(R.id.btnCopy).setOnClickListener(v -> copyText());
        findViewById(R.id.btnHistory).setOnClickListener(v -> showHistory());
        findViewById(R.id.btnSpeak).setOnClickListener(v -> speakCurrent());
        btnPause.setOnClickListener(v -> togglePause());
        findViewById(R.id.btnStop).setOnClickListener(v -> stopSpeaking());
        findViewById(R.id.btnLibrary).setOnClickListener(v ->
                startActivity(new Intent(MainActivity.this, LibraryActivity.class)));
        findViewById(R.id.btnServerMode).setOnClickListener(v -> {
            stopSpeaking();
            startActivity(new Intent(MainActivity.this, ServerActivity.class));
        });

        speedBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override
            public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
                updateSpeedLabel();
                if (fromUser) {
                    prefs.edit().putInt(KEY_SPEED, progress).apply();
                }
                if (ttsService != null) {
                    ttsService.setSpeechRate(getSpeechRate());
                }
            }

            @Override
            public void onStartTrackingTouch(SeekBar seekBar) {
            }

            @Override
            public void onStopTrackingTouch(SeekBar seekBar) {
            }
        });

        autoReadCheck.setOnCheckedChangeListener((buttonView, isChecked) ->
                prefs.edit().putBoolean(KEY_AUTO_READ, isChecked).apply());

        editText.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {
            }

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {
            }

            @Override
            public void afterTextChanged(Editable s) {
                if (highlightSpan != null && spokenText != null
                        && !s.toString().equals(spokenText)) {
                    s.removeSpan(highlightSpan);
                    highlightSpan = null;
                }
            }
        });

        updateSpeedLabel();
        updatePlaybackUi();
        handleIntent(getIntent());
    }

    @Override
    protected void onStart() {
        super.onStart();
        Intent intent = new Intent(this, TtsService.class);
        bindService(intent, serviceConnection, Context.BIND_AUTO_CREATE);
    }

    @Override
    protected void onStop() {
        if (ttsService != null) {
            ttsService.setListener(null);
        }
        if (serviceBound) {
            unbindService(serviceConnection);
            serviceBound = false;
        }
        ttsService = null;
        super.onStop();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        outState.putString(STATE_TEXT, editText.getText().toString());
        outState.putInt(STATE_SPEED, speedBar.getProgress());
    }

    @Override
    protected void onDestroy() {
        ocrSeq++;
        if (recognizer != null) {
            recognizer.close();
            recognizer = null;
        }
        super.onDestroy();
    }

    /* ---------- TtsService.Listener ---------- */

    @Override
    public void onTtsStatus(boolean ready, boolean unavailable, boolean hasOfflineVoice) {
        ttsReady = ready;
        ttsUnavailable = unavailable;
        ttsHasOfflineVoice = hasOfflineVoice;
        if (unavailable) {
            if (playbackState == TtsService.STATE_IDLE && editText.getText().toString().trim().isEmpty()) {
                setStatus(getString(R.string.status_tts_unavailable), true);
            }
            return;
        }
        if (ready && editText.getText().toString().trim().isEmpty()
                && playbackState == TtsService.STATE_IDLE) {
            setStatus(getString(hasOfflineVoice
                    ? R.string.status_tts_ready_offline
                    : R.string.status_tts_ready_online), false);
        } else if (!ready && playbackState == TtsService.STATE_IDLE
                && editText.getText().toString().trim().isEmpty()) {
            setStatus(getString(R.string.status_tts_loading), false);
        }
    }

    @Override
    public void onStateChanged(int state) {
        int previous = playbackState;
        playbackState = state;
        if (state == TtsService.STATE_PLAYING) {
            sawPlaybackError = false;
            setStatus(getString(R.string.status_speaking), false);
        } else if (state == TtsService.STATE_PAUSED) {
            setStatus(getString(R.string.status_paused), false);
        } else {
            clearHighlight();
            if (previous == TtsService.STATE_PLAYING && !sawPlaybackError) {
                setStatus(getString(R.string.status_speak_done), false);
            }
        }
        updatePlaybackUi();
    }

    @Override
    public void onSentence(int index, String sentence, int total) {
        applyHighlight(index, sentence);
    }

    @Override
    public void onCompleted() {
        clearHighlight();
        setStatus(getString(R.string.status_speak_done), false);
        updatePlaybackUi();
    }

    @Override
    public void onError(int messageRes) {
        sawPlaybackError = true;
        clearHighlight();
        setStatus(getString(messageRes), true);
    }

    private void updatePlaybackUi() {
        boolean active = playbackState == TtsService.STATE_PLAYING
                || playbackState == TtsService.STATE_PAUSED;
        btnPause.setEnabled(active);
        btnPause.setClickable(active);
        btnPause.setAlpha(active ? 1f : 0.45f);
        btnPause.setText(playbackState == TtsService.STATE_PAUSED
                ? R.string.btn_resume
                : R.string.btn_pause);
    }

    /* ---------- Tô sáng câu đang đọc ---------- */

    private void applyHighlight(int index, String sentence) {
        if (sentence == null || sentence.isEmpty()) {
            return;
        }
        Editable editable = editText.getText();
        String current = editable.toString();
        if (spokenText == null || !current.equals(spokenText)) {
            return;
        }
        int[] range = highlightRanges.get(index);
        if (range == null) {
            int searchFrom = 0;
            int[] prev = highlightRanges.get(index - 1);
            if (prev != null) {
                searchFrom = Math.min(prev[1], current.length());
            }
            int pos = current.indexOf(sentence, searchFrom);
            if (pos < 0) {
                pos = current.indexOf(sentence);
            }
            if (pos < 0) {
                return;
            }
            range = new int[]{pos, pos + sentence.length()};
            highlightRanges.put(index, range);
        }
        if (highlightSpan != null) {
            editable.removeSpan(highlightSpan);
        }
        highlightSpan = new BackgroundColorSpan(0x556366F1);
        int start = Math.max(0, Math.min(range[0], editable.length()));
        int end = Math.max(start, Math.min(range[1], editable.length()));
        editable.setSpan(highlightSpan, start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        editText.bringPointIntoView(start);
        highlightIndex = index;
        highlightCursor = end;
    }

    private void clearHighlight() {
        Editable editable = editText.getText();
        if (highlightSpan != null) {
            editable.removeSpan(highlightSpan);
            highlightSpan = null;
        }
        highlightRanges.clear();
        highlightIndex = -1;
        highlightCursor = 0;
    }

    /* ---------- Phát / tạm dừng / dừng ---------- */

    private float getSpeechRate() {
        return 0.5f + (speedBar.getProgress() / 100f);
    }

    private void updateSpeedLabel() {
        speedValue.setText(String.format(Locale.US, "%.1fx", getSpeechRate()));
    }

    private void setStatus(String message, boolean isError) {
        statusText.setText(message);
        statusText.setTextColor(getColor(isError ? R.color.error : R.color.accent));
    }

    private void pickImage() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("image/*");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        startActivityForResult(intent, REQ_PICK_IMAGE);
    }

    private void captureImage() {
        try {
            File dir = new File(getCacheDir(), "captures");
            if (dir.exists()) {
                File[] old = dir.listFiles();
                if (old != null) {
                    for (File f : old) {
                        //noinspection ResultOfMethodCallIgnored
                        f.delete();
                    }
                }
            } else if (!dir.mkdirs()) {
                throw new IOException("Không tạo được thư mục chụp ảnh");
            }
            File file = new File(dir, "capture_" + System.currentTimeMillis() + ".jpg");
            Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", file);
            pendingCaptureFile = file;
            pendingCaptureUri = uri;
            Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            intent.putExtra(MediaStore.EXTRA_OUTPUT, uri);
            intent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                    | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivityForResult(intent, REQ_CAPTURE_IMAGE);
        } catch (android.content.ActivityNotFoundException e) {
            pendingCaptureFile = null;
            pendingCaptureUri = null;
            setStatus(getString(R.string.status_no_camera), true);
        } catch (Exception e) {
            pendingCaptureFile = null;
            pendingCaptureUri = null;
            setStatus(getString(R.string.status_camera_error), true);
        }
    }

    private void pasteImage() {
        ClipboardManager clipboard = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
        if (clipboard == null || !clipboard.hasPrimaryClip()) {
            setStatus(getString(R.string.status_clipboard_empty), true);
            return;
        }
        ClipData clip = clipboard.getPrimaryClip();
        if (clip == null || clip.getItemCount() == 0) {
            setStatus(getString(R.string.status_clipboard_empty), true);
            return;
        }
        Uri uri = clip.getItemAt(0).getUri();
        if (uri == null) {
            setStatus(getString(R.string.status_clipboard_empty), true);
            return;
        }
        String type = getContentResolver().getType(uri);
        if (type != null && !type.startsWith("image/")) {
            setStatus(getString(R.string.status_not_image), true);
            return;
        }
        loadImage(uri);
    }

    private void copyText() {
        String text = editText.getText().toString();
        if (text.trim().isEmpty()) {
            setStatus(getString(R.string.status_no_text), true);
            return;
        }
        ClipboardManager clipboard = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
        if (clipboard != null) {
            clipboard.setPrimaryClip(ClipData.newPlainText("VoxLens", text));
        }
        Toast.makeText(this, R.string.status_copied, Toast.LENGTH_SHORT).show();
    }

    private void showHistory() {
        List<HistoryEntry> list = loadHistory();
        if (list.isEmpty()) {
            setStatus(getString(R.string.status_history_empty), false);
            return;
        }
        CharSequence[] labels = new CharSequence[list.size()];
        SimpleDateFormat fmt = new SimpleDateFormat("HH:mm dd/MM/yyyy", Locale.getDefault());
        for (int i = 0; i < list.size(); i++) {
            HistoryEntry entry = list.get(i);
            String oneLine = entry.text.replaceAll("\\s+", " ").trim();
            if (oneLine.length() > 110) {
                oneLine = oneLine.substring(0, 110) + "…";
            }
            labels[i] = fmt.format(new Date(entry.ts)) + " — " + oneLine;
        }
        new AlertDialog.Builder(this)
                .setTitle(R.string.history_title)
                .setItems(labels, (dialog, which) -> {
                    HistoryEntry entry = list.get(which);
                    clearHighlight();
                    spokenText = null;
                    editText.setText(entry.text);
                    setStatus(getString(R.string.status_history_opened), false);
                })
                .setNeutralButton(R.string.btn_clear_history, (dialog, which) -> {
                    prefs.edit().putString(KEY_HISTORY, "[]").apply();
                    setStatus(getString(R.string.status_history_cleared), false);
                })
                .setNegativeButton(R.string.btn_close, null)
                .show();
    }

    /* ---------- Lịch sử đọc ---------- */

    private static class HistoryEntry {
        String text;
        long ts;

        HistoryEntry(String text, long ts) {
            this.text = text;
            this.ts = ts;
        }
    }

    private List<HistoryEntry> loadHistory() {
        List<HistoryEntry> list = new ArrayList<>();
        try {
            String raw = prefs.getString(KEY_HISTORY, "[]");
            JSONArray arr = new JSONArray(raw == null ? "[]" : raw);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject obj = arr.optJSONObject(i);
                if (obj == null) {
                    continue;
                }
                String text = obj.optString("text", "");
                if (!text.trim().isEmpty()) {
                    list.add(new HistoryEntry(text, obj.optLong("ts", System.currentTimeMillis())));
                }
            }
        } catch (Exception ignored) {
        }
        return list;
    }

    private void saveHistoryEntry(String text) {
        String value = String.valueOf(text).trim();
        if (value.isEmpty()) {
            return;
        }
        if (value.length() > MAX_HISTORY_TEXT) {
            value = value.substring(0, MAX_HISTORY_TEXT);
        }
        List<HistoryEntry> list = loadHistory();
        List<HistoryEntry> next = new ArrayList<>();
        next.add(new HistoryEntry(value, System.currentTimeMillis()));
        for (HistoryEntry entry : list) {
            if (!entry.text.equals(value) && next.size() < MAX_HISTORY) {
                next.add(entry);
            }
        }
        try {
            JSONArray arr = new JSONArray();
            for (HistoryEntry entry : next) {
                JSONObject obj = new JSONObject();
                obj.put("text", entry.text);
                obj.put("ts", entry.ts);
                arr.put(obj);
            }
            prefs.edit().putString(KEY_HISTORY, arr.toString()).apply();
        } catch (Exception ignored) {
        }
    }

    /* ---------- Nguồn ảnh ---------- */

    private void handleIntent(Intent intent) {
        if (intent == null) {
            return;
        }
        String action = intent.getAction();
        Uri uri = null;
        if (Intent.ACTION_SEND.equals(action)) {
            String type = intent.getType();
            if (type != null && type.startsWith("image/")) {
                uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            }
        } else if (Intent.ACTION_VIEW.equals(action)) {
            uri = intent.getData();
            if (uri != null) {
                String type = getContentResolver().getType(uri);
                if (type != null && !type.startsWith("image/")) {
                    setStatus(getString(R.string.status_not_image), true);
                    return;
                }
            }
        }
        if (uri != null) {
            loadImage(uri);
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_PICK_IMAGE) {
            if (resultCode == RESULT_OK && data != null) {
                Uri uri = data.getData();
                if (uri != null) {
                    loadImage(uri);
                }
            }
            return;
        }
        if (requestCode == REQ_CAPTURE_IMAGE) {
            Uri uri = pendingCaptureUri;
            File file = pendingCaptureFile;
            pendingCaptureUri = null;
            pendingCaptureFile = null;
            if (resultCode == RESULT_OK && uri != null) {
                loadImage(uri);
            } else if (file != null) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
            }
        }
    }

    private void stopPlaybackQuietly() {
        if (ttsService != null) {
            ttsService.stopPlayback();
        } else {
            sendTtsAction(TtsService.ACTION_STOP);
        }
        clearHighlight();
    }

    private void loadImage(Uri uri) {
        final int seq = ++ocrSeq;
        stopPlaybackQuietly();
        spokenText = null;

        try {
            imagePreview.setImageURI(uri);
            imagePreview.setVisibility(View.VISIBLE);
            imageHint.setVisibility(View.GONE);
        } catch (Exception e) {
            setStatus(getString(R.string.status_image_error), true);
            return;
        }

        InputImage image;
        try {
            image = InputImage.fromFilePath(this, uri);
        } catch (IOException | SecurityException e) {
            setStatus(getString(R.string.status_image_error), true);
            return;
        }

        setStatus(getString(R.string.status_ocr_reading), false);
        recognizer.process(image)
                .addOnSuccessListener(text -> {
                    if (seq != ocrSeq || isFinishing() || isDestroyed()) {
                        return;
                    }
                    String result = text.getText();
                    if (result != null) {
                        result = result.trim();
                    }
                    if (result == null || result.isEmpty()) {
                        setStatus(getString(R.string.status_ocr_empty), true);
                        return;
                    }
                    clearHighlight();
                    spokenText = null;
                    editText.setText(result);
                    saveHistoryEntry(result);
                    if (autoReadCheck.isChecked()) {
                        setStatus(getString(R.string.status_ocr_done, result.length()), false);
                        speakCurrent();
                    } else {
                        setStatus(getString(R.string.status_ocr_done_manual, result.length()), false);
                    }
                })
                .addOnFailureListener(e -> {
                    if (seq != ocrSeq || isFinishing() || isDestroyed()) {
                        return;
                    }
                    String reason = e.getMessage() == null ? "unknown" : e.getMessage();
                    setStatus(getString(R.string.status_ocr_error, reason), true);
                });
    }

    /* ---------- Đọc thành tiếng ---------- */

    private void speakCurrent() {
        String trimmed = editText.getText().toString().trim();
        if (trimmed.isEmpty()) {
            setStatus(getString(R.string.status_no_text), true);
            return;
        }
        if (ttsUnavailable) {
            setStatus(getString(R.string.status_tts_unavailable), true);
            return;
        }
        saveHistoryEntry(trimmed);
        sawPlaybackError = false;

        maybeRequestNotificationPermission();

        clearHighlight();
        spokenText = editText.getText().toString();
        highlightRanges.clear();
        highlightCursor = 0;
        highlightIndex = -1;

        Intent intent = new Intent(this, TtsService.class)
                .setAction(TtsService.ACTION_SPEAK)
                .putExtra(TtsService.EXTRA_TEXT, trimmed)
                .putExtra(TtsService.EXTRA_RATE, getSpeechRate());
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(intent);
            } else {
                startService(intent);
            }
            if (!ttsReady) {
                setStatus(getString(R.string.status_preparing), false);
            } else {
                setStatus(getString(R.string.status_speaking), false);
            }
        } catch (Exception e) {
            setStatus(getString(R.string.status_tts_failed), true);
            return;
        }
        if (ttsReady) {
            // Khi service đã sẵn sàng, notifyState() sẽ cập nhật trạng thái chính xác.
            updatePlaybackUi();
        }
    }

    private void togglePause() {
        if (playbackState == TtsService.STATE_PLAYING) {
            if (ttsService != null) {
                ttsService.pausePlayback();
            } else {
                sendTtsAction(TtsService.ACTION_PAUSE);
            }
        } else if (playbackState == TtsService.STATE_PAUSED) {
            if (ttsService != null) {
                ttsService.resumePlayback();
            } else {
                sendTtsAction(TtsService.ACTION_RESUME);
            }
        }
    }

    private void stopSpeaking() {
        if (ttsService != null) {
            ttsService.stopPlayback();
        } else {
            sendTtsAction(TtsService.ACTION_STOP);
        }
        clearHighlight();
        setStatus(getString(R.string.status_stopped), false);
        updatePlaybackUi();
    }

    private void sendTtsAction(String action) {
        Intent intent = new Intent(this, TtsService.class).setAction(action);
        try {
            startService(intent);
        } catch (Exception ignored) {
        }
    }

    private void maybeRequestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return;
        }
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED) {
            return;
        }
        if (prefs.getBoolean(KEY_NOTIF_ASKED, false)) {
            return;
        }
        prefs.edit().putBoolean(KEY_NOTIF_ASKED, true).apply();
        requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFICATIONS);
    }
}
