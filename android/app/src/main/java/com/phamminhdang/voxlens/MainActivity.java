package com.phamminhdang.voxlens;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.text.TextUtils;
import android.view.View;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.SeekBar;
import android.widget.TextView;
import android.widget.Toast;

import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

public class MainActivity extends Activity {

    private static final int REQ_PICK_IMAGE = 1001;
    private static final String STATE_TEXT = "recognized_text";
    private static final String STATE_SPEED = "speed_progress";
    private static final Locale VI_LOCALE = new Locale("vi", "VN");

    private ImageView imagePreview;
    private TextView imageHint;
    private TextView statusText;
    private TextView speedValue;
    private EditText editText;
    private SeekBar speedBar;

    private TextRecognizer recognizer;
    private TextToSpeech tts;
    private boolean ttsReady = false;
    private boolean ttsUnavailable = false;
    private boolean ttsHasOfflineVoice = false;

    private int ocrSeq = 0;
    private int utteranceSeq = 0;
    private String lastUtteranceId = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        imagePreview = findViewById(R.id.imagePreview);
        imageHint = findViewById(R.id.imageHint);
        statusText = findViewById(R.id.statusText);
        speedValue = findViewById(R.id.speedValue);
        editText = findViewById(R.id.editText);
        speedBar = findViewById(R.id.speedBar);

        recognizer = TextRecognition.getClient(new TextRecognizerOptions.Builder().build());

        if (savedInstanceState != null) {
            String savedText = savedInstanceState.getString(STATE_TEXT, "");
            editText.setText(savedText);
            speedBar.setProgress(savedInstanceState.getInt(STATE_SPEED, 50));
        }

        findViewById(R.id.btnPick).setOnClickListener(v -> pickImage());
        findViewById(R.id.btnPaste).setOnClickListener(v -> pasteImage());
        findViewById(R.id.btnCopy).setOnClickListener(v -> copyText());
        findViewById(R.id.btnSpeak).setOnClickListener(v -> speakCurrent());
        findViewById(R.id.btnStop).setOnClickListener(v -> stopSpeaking());

        speedBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override
            public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
                updateSpeedLabel();
                if (ttsReady && tts != null) {
                    tts.setSpeechRate(getSpeechRate());
                }
            }

            @Override
            public void onStartTrackingTouch(SeekBar seekBar) {
            }

            @Override
            public void onStopTrackingTouch(SeekBar seekBar) {
            }
        });

        updateSpeedLabel();
        initTts();
        handleIntent(getIntent());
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
        if (tts != null) {
            try {
                tts.stop();
                tts.shutdown();
            } catch (Exception ignored) {
            }
            tts = null;
        }
        super.onDestroy();
    }

    private void initTts() {
        setStatus(getString(R.string.status_tts_loading), false);
        tts = new TextToSpeech(this, status -> {
            if (isFinishing() || isDestroyed()) {
                return;
            }
            if (status != TextToSpeech.SUCCESS || tts == null) {
                ttsReady = false;
                ttsUnavailable = true;
                setStatus(getString(R.string.status_tts_failed), true);
                return;
            }
            int result = tts.setLanguage(VI_LOCALE);
            if (result == TextToSpeech.LANG_MISSING_DATA
                    || result == TextToSpeech.LANG_NOT_SUPPORTED) {
                ttsReady = false;
                ttsUnavailable = true;
                setStatus(getString(R.string.status_tts_unavailable), true);
                return;
            }
            ttsReady = true;
            ttsUnavailable = false;
            chooseVietnameseVoice();
            tts.setSpeechRate(getSpeechRate());
            tts.setPitch(1.0f);
            tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override
                public void onStart(String utteranceId) {
                    runOnUiThread(() -> {
                        if (!isFinishing() && !isDestroyed()) {
                            setStatus(getString(R.string.status_speaking), false);
                        }
                    });
                }

                @Override
                public void onDone(String utteranceId) {
                    runOnUiThread(() -> {
                        if (!isFinishing() && !isDestroyed() && utteranceId != null
                                && utteranceId.equals(lastUtteranceId)) {
                            setStatus(getString(R.string.status_speak_done), false);
                        }
                    });
                }

                @Override
                public void onError(String utteranceId) {
                    runOnUiThread(() -> {
                        if (!isFinishing() && !isDestroyed()) {
                            int msg = ttsHasOfflineVoice
                                    ? R.string.status_speak_error
                                    : R.string.status_tts_need_offline;
                            setStatus(getString(msg), true);
                        }
                    });
                }
            });
            if (TextUtils.isEmpty(editText.getText())) {
                int msg = ttsHasOfflineVoice
                        ? R.string.status_tts_ready_offline
                        : R.string.status_tts_ready_online;
                setStatus(getString(msg), false);
            }
        });
    }

    /**
     * Ưu tiên giọng vi-VN đã cài sẵn trên máy (đọc được khi không có mạng).
     * Nếu máy chỉ có giọng vi-VN cần mạng, vẫn dùng được khi online nhưng app sẽ
     * nhắc người dùng tải dữ liệu giọng nói để đọc ngoại tuyến.
     */
    private void chooseVietnameseVoice() {
        ttsHasOfflineVoice = false;
        java.util.Set<Voice> voices = null;
        try {
            voices = tts.getVoices();
        } catch (Exception ignored) {
        }
        Voice offline = null;
        if (voices != null) {
            for (Voice voice : voices) {
                Locale locale = voice.getLocale();
                if (locale == null || !"vi".equals(locale.getLanguage())) {
                    continue;
                }
                if (voice.isNetworkConnectionRequired()) {
                    continue;
                }
                if (voice.getFeatures() != null
                        && voice.getFeatures().contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED)) {
                    continue;
                }
                if (offline == null || "VN".equalsIgnoreCase(locale.getCountry())) {
                    offline = voice;
                }
            }
        }
        if (offline != null) {
            try {
                ttsHasOfflineVoice = tts.setVoice(offline) == TextToSpeech.SUCCESS;
            } catch (Exception ignored) {
                ttsHasOfflineVoice = false;
            }
        }
        if (!ttsHasOfflineVoice) {
            tts.setLanguage(VI_LOCALE);
        }
    }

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
        if (requestCode == REQ_PICK_IMAGE && resultCode == RESULT_OK && data != null) {
            Uri uri = data.getData();
            if (uri != null) {
                loadImage(uri);
            }
        }
    }

    private void loadImage(Uri uri) {
        final int seq = ++ocrSeq;
        if (tts != null && ttsReady) {
            tts.stop();
        }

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
                    editText.setText(result);
                    setStatus(getString(R.string.status_ocr_done, result.length()), false);
                    speakCurrent();
                })
                .addOnFailureListener(e -> {
                    if (seq != ocrSeq || isFinishing() || isDestroyed()) {
                        return;
                    }
                    String reason = e.getMessage() == null ? "unknown" : e.getMessage();
                    setStatus(getString(R.string.status_ocr_error, reason), true);
                });
    }

    private void speakCurrent() {
        String text = editText.getText().toString().trim();
        if (text.isEmpty()) {
            setStatus(getString(R.string.status_no_text), true);
            return;
        }
        if (tts == null) {
            setStatus(getString(R.string.status_tts_failed), true);
            return;
        }
        if (!ttsReady) {
            setStatus(getString(
                    ttsUnavailable ? R.string.status_tts_unavailable : R.string.status_tts_not_ready
            ), true);
            return;
        }

        tts.setSpeechRate(getSpeechRate());
        String session = "voxlens-" + (++utteranceSeq) + "-";
        int limit = Math.min(3000, TextToSpeech.getMaxSpeechInputLength());
        List<String> chunks = splitText(text, limit);
        for (int i = 0; i < chunks.size(); i++) {
            String utteranceId = session + i;
            if (i == chunks.size() - 1) {
                lastUtteranceId = utteranceId;
            }
            int queueMode = i == 0 ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD;
            int rc = tts.speak(chunks.get(i), queueMode, null, utteranceId);
            if (rc == TextToSpeech.ERROR) {
                int msg = ttsHasOfflineVoice
                        ? R.string.status_speak_error
                        : R.string.status_tts_need_offline;
                setStatus(getString(msg), true);
                return;
            }
        }
        setStatus(getString(R.string.status_speaking), false);
    }

    private void stopSpeaking() {
        if (tts != null) {
            tts.stop();
        }
        lastUtteranceId = null;
        setStatus(getString(R.string.status_stopped), false);
    }

    private static List<String> splitText(String text, int limit) {
        List<String> chunks = new ArrayList<>();
        int start = 0;
        int length = text.length();
        while (start < length) {
            int end = Math.min(length, start + limit);
            if (end < length) {
                int cut = -1;
                for (int i = end; i > start; i--) {
                    char c = text.charAt(i - 1);
                    if (c == '\n' || c == '.' || c == '!' || c == '?' || c == ';'
                            || c == ':' || c == ',') {
                        cut = i;
                        break;
                    }
                }
                if (cut <= start) {
                    for (int i = end; i > start; i--) {
                        if (Character.isWhitespace(text.charAt(i - 1))) {
                            cut = i;
                            break;
                        }
                    }
                }
                if (cut <= start) {
                    cut = end;
                }
                end = cut;
            }
            String chunk = text.substring(start, end).trim();
            if (!chunk.isEmpty()) {
                chunks.add(chunk);
            }
            start = end;
            while (start < length && Character.isWhitespace(text.charAt(start))) {
                start++;
            }
        }
        if (chunks.isEmpty()) {
            chunks.add(text);
        }
        return chunks;
    }
}
