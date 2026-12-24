package com.phamminhdang.voxlens;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Binder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.text.TextUtils;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Giữ TextToSpeech trong foreground service để đọc tiếp khi app ra nền,
 * kèm thông báo có nút Câu trước / Tạm dừng / Câu sau / Dừng và MediaSession
 * cho tai nghe / màn hình khóa.
 */
public class TtsService extends Service {

    public static final String ACTION_SPEAK = "com.phamminhdang.voxlens.action.SPEAK";
    public static final String ACTION_PAUSE = "com.phamminhdang.voxlens.action.PAUSE";
    public static final String ACTION_RESUME = "com.phamminhdang.voxlens.action.RESUME";
    public static final String ACTION_TOGGLE = "com.phamminhdang.voxlens.action.TOGGLE";
    public static final String ACTION_STOP = "com.phamminhdang.voxlens.action.STOP";
    public static final String ACTION_NEXT = "com.phamminhdang.voxlens.action.NEXT";
    public static final String ACTION_PREV = "com.phamminhdang.voxlens.action.PREV";

    public static final String EXTRA_TEXT = "text";
    public static final String EXTRA_RATE = "rate";

    public static final int STATE_IDLE = 0;
    public static final int STATE_PLAYING = 1;
    public static final int STATE_PAUSED = 2;

    public interface Listener {
        void onTtsStatus(boolean ready, boolean unavailable, boolean hasOfflineVoice);

        void onStateChanged(int state);

        void onSentence(int index, String sentence, int total);

        void onCompleted();

        void onError(int messageRes);
    }

    public class LocalBinder extends Binder {
        public TtsService getService() {
            return TtsService.this;
        }
    }

    private static final String CHANNEL_ID = "voxlens_playback";
    private static final int NOTIFICATION_ID = 1201;
    private static final Locale VI_LOCALE = new Locale("vi", "VN");
    private static final int MAX_SENTENCE_LENGTH = 1000;

    private final IBinder binder = new LocalBinder();
    private final Handler main = new Handler(Looper.getMainLooper());

    private TextToSpeech tts;
    private boolean ttsReady = false;
    private boolean ttsUnavailable = false;
    private boolean ttsHasOfflineVoice = false;

    private Listener listener;
    private final List<String> sentences = new ArrayList<>();
    private int currentIndex = 0;
    private int state = STATE_IDLE;
    private int session = 0;
    private float speechRate = 1.0f;
    private String pendingText = null;
    private float pendingRate = 1.0f;
    private boolean foregroundStarted = false;

    private MediaSession mediaSession;

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
        initMediaSession();
        initTts();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.getAction() != null) {
            String action = intent.getAction();
            if (ACTION_SPEAK.equals(action)) {
                String text = intent.getStringExtra(EXTRA_TEXT);
                float rate = intent.getFloatExtra(EXTRA_RATE, speechRate);
                if (!TextUtils.isEmpty(text)) {
                    requestSpeak(text, rate);
                }
            } else if (ACTION_PAUSE.equals(action)) {
                pausePlayback();
            } else if (ACTION_RESUME.equals(action)) {
                resumePlayback();
            } else if (ACTION_TOGGLE.equals(action)) {
                if (state == STATE_PLAYING) {
                    pausePlayback();
                } else if (state == STATE_PAUSED) {
                    resumePlayback();
                }
            } else if (ACTION_STOP.equals(action)) {
                stopPlayback();
            } else if (ACTION_NEXT.equals(action)) {
                nextSentence();
            } else if (ACTION_PREV.equals(action)) {
                prevSentence();
            }
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        session++;
        if (tts != null) {
            try {
                tts.stop();
                tts.shutdown();
            } catch (Exception ignored) {
            }
            tts = null;
        }
        if (mediaSession != null) {
            try {
                mediaSession.setActive(false);
                mediaSession.release();
            } catch (Exception ignored) {
            }
            mediaSession = null;
        }
        foregroundStarted = false;
        super.onDestroy();
    }

    public void setListener(Listener newListener) {
        listener = newListener;
        if (newListener != null) {
            main.post(() -> {
                if (listener != newListener) {
                    return;
                }
                listener.onTtsStatus(ttsReady, ttsUnavailable, ttsHasOfflineVoice);
                listener.onStateChanged(state);
                if (state == STATE_PLAYING && currentIndex < sentences.size()) {
                    listener.onSentence(currentIndex, sentences.get(currentIndex), sentences.size());
                }
            });
        }
    }

    public void setSpeechRate(float rate) {
        speechRate = Math.max(0.5f, Math.min(1.5f, rate));
        if (tts != null && ttsReady) {
            try {
                tts.setSpeechRate(speechRate);
            } catch (Exception ignored) {
            }
        }
    }

    public void requestSpeak(String text, float rate) {
        String value = String.valueOf(text).trim();
        if (value.isEmpty()) {
            return;
        }
        speechRate = Math.max(0.5f, Math.min(1.5f, rate));
        if (!ttsReady || ttsUnavailable) {
            pendingText = value;
            pendingRate = speechRate;
            ensureForeground();
            if (ttsUnavailable) {
                pendingText = null;
                notifyError(ttsHasOfflineVoice
                        ? R.string.status_speak_error
                        : R.string.status_tts_unavailable);
                finishToIdle(false);
            }
            return;
        }
        startSpeak(value, speechRate);
    }

    public void pausePlayback() {
        if (state != STATE_PLAYING) {
            return;
        }
        session++;
        if (tts != null) {
            try {
                tts.stop();
            } catch (Exception ignored) {
            }
        }
        state = STATE_PAUSED;
        updateMediaSessionState();
        updateNotification();
        notifyState();
    }

    public void resumePlayback() {
        if (state != STATE_PAUSED || sentences.isEmpty()) {
            return;
        }
        ensureForeground();
        speakFromIndex(currentIndex);
    }

    public void stopPlayback() {
        session++;
        pendingText = null;
        if (tts != null) {
            try {
                tts.stop();
            } catch (Exception ignored) {
            }
        }
        if (state != STATE_IDLE || foregroundStarted) {
            state = STATE_IDLE;
            updateMediaSessionState();
            stopForegroundNow();
            stopSelf();
            notifyState();
        }
    }

    public void nextSentence() {
        if (sentences.isEmpty() || state == STATE_IDLE) {
            return;
        }
        int next = Math.min(currentIndex + 1, sentences.size() - 1);
        if (next == currentIndex && state == STATE_PLAYING) {
            return;
        }
        currentIndex = next;
        if (state == STATE_PAUSED) {
            updateNotification();
            notifySentence();
        } else {
            speakFromIndex(currentIndex);
        }
    }

    public void prevSentence() {
        if (sentences.isEmpty() || state == STATE_IDLE) {
            return;
        }
        int prev = Math.max(currentIndex - 1, 0);
        currentIndex = prev;
        if (state == STATE_PAUSED) {
            updateNotification();
            notifySentence();
        } else {
            speakFromIndex(currentIndex);
        }
    }

    /* ---------- TTS ---------- */

    private void initTts() {
        ttsReady = false;
        ttsUnavailable = false;
        tts = new TextToSpeech(this, status -> main.post(() -> {
            if (status != TextToSpeech.SUCCESS || tts == null) {
                ttsReady = false;
                ttsUnavailable = true;
                notifyStatus();
                failPending();
                return;
            }
            int result = tts.setLanguage(VI_LOCALE);
            if (result == TextToSpeech.LANG_MISSING_DATA
                    || result == TextToSpeech.LANG_NOT_SUPPORTED) {
                ttsReady = false;
                ttsUnavailable = true;
                notifyStatus();
                failPending();
                return;
            }
            ttsReady = true;
            ttsUnavailable = false;
            chooseVietnameseVoice();
            try {
                tts.setSpeechRate(speechRate);
                tts.setPitch(1.0f);
            } catch (Exception ignored) {
            }
            tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override
                public void onStart(String utteranceId) {
                    main.post(() -> handleUtteranceStart(utteranceId));
                }

                @Override
                public void onDone(String utteranceId) {
                    main.post(() -> handleUtteranceDone(utteranceId));
                }

                @Override
                public void onError(String utteranceId) {
                    main.post(() -> handleUtteranceError(utteranceId));
                }

                @Override
                public void onError(String utteranceId, int errorCode) {
                    main.post(() -> handleUtteranceError(utteranceId));
                }
            });
            notifyStatus();
            if (pendingText != null) {
                String text = pendingText;
                float rate = pendingRate;
                pendingText = null;
                startSpeak(text, rate);
            }
        }));
    }

    private void failPending() {
        if (pendingText != null) {
            pendingText = null;
            notifyError(ttsUnavailable
                    ? R.string.status_tts_unavailable
                    : R.string.status_tts_failed);
            finishToIdle(false);
        }
    }

    private void chooseVietnameseVoice() {
        ttsHasOfflineVoice = false;
        Set<Voice> voices = null;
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

    private void startSpeak(String text, float rate) {
        sentences.clear();
        sentences.addAll(splitSentences(text));
        if (sentences.isEmpty()) {
            return;
        }
        speechRate = rate;
        currentIndex = 0;
        ensureForeground();
        speakFromIndex(0);
    }

    private void speakFromIndex(int index) {
        if (!ttsReady || ttsUnavailable || tts == null || sentences.isEmpty()) {
            notifyError(ttsUnavailable
                    ? R.string.status_tts_unavailable
                    : R.string.status_tts_failed);
            finishToIdle(false);
            return;
        }
        ensureForeground();
        int start = Math.max(0, Math.min(index, sentences.size() - 1));
        currentIndex = start;
        session++;
        int mySession = session;
        try {
            tts.setSpeechRate(speechRate);
        } catch (Exception ignored) {
        }
        boolean first = true;
        for (int i = start; i < sentences.size(); i++) {
            String utteranceId = makeUtteranceId(mySession, i);
            int mode = first ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD;
            int rc = tts.speak(sentences.get(i), mode, null, utteranceId);
            if (rc == TextToSpeech.ERROR) {
                notifyError(ttsHasOfflineVoice
                        ? R.string.status_speak_error
                        : R.string.status_tts_need_offline);
                finishToIdle(false);
                return;
            }
            first = false;
        }
        state = STATE_PLAYING;
        updateMediaSessionState();
        updateNotification();
        notifyState();
        notifySentence();
    }

    private String makeUtteranceId(int sessionId, int index) {
        return "voxlens-" + sessionId + "-" + index;
    }

    private int[] parseUtteranceId(String utteranceId) {
        if (utteranceId == null) {
            return null;
        }
        String[] parts = utteranceId.split("-");
        if (parts.length != 3 || !"voxlens".equals(parts[0])) {
            return null;
        }
        try {
            return new int[]{Integer.parseInt(parts[1]), Integer.parseInt(parts[2])};
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private void handleUtteranceStart(String utteranceId) {
        int[] parsed = parseUtteranceId(utteranceId);
        if (parsed == null || parsed[0] != session) {
            return;
        }
        currentIndex = parsed[1];
        notifySentence();
    }

    private void handleUtteranceDone(String utteranceId) {
        int[] parsed = parseUtteranceId(utteranceId);
        if (parsed == null || parsed[0] != session) {
            return;
        }
        if (parsed[1] >= sentences.size() - 1) {
            finishToIdle(true);
        }
    }

    private void handleUtteranceError(String utteranceId) {
        int[] parsed = parseUtteranceId(utteranceId);
        if (parsed == null || parsed[0] != session) {
            return;
        }
        int msg = ttsHasOfflineVoice
                ? R.string.status_speak_error
                : R.string.status_tts_need_offline;
        notifyError(msg);
        finishToIdle(false);
    }

    private void finishToIdle(boolean completed) {
        session++;
        state = STATE_IDLE;
        updateMediaSessionState();
        stopForegroundNow();
        stopSelf();
        notifyState();
        if (completed) {
            notifyCompleted();
        }
    }

    /**
     * Tách văn bản thành từng câu/đoạn để tô sáng và điều hướng câu trước/sau.
     * Giữ nguyên nội dung câu để Activity tìm lại đúng vị trí trong EditText.
     */
    private static List<String> splitSentences(String text) {
        List<String> out = new ArrayList<>();
        String normalized = text.replace("\r\n", "\n").replace('\r', '\n');
        int length = normalized.length();
        int start = 0;
        int i = 0;
        while (i < length) {
            char c = normalized.charAt(i);
            boolean boundary = false;
            if (c == '\n') {
                boundary = true;
                i++;
            } else if (c == '.' || c == '!' || c == '?' || c == '…' || c == ';' || c == ':') {
                int j = i + 1;
                while (j < length && (normalized.charAt(j) == '.' || normalized.charAt(j) == '!'
                        || normalized.charAt(j) == '?' || normalized.charAt(j) == '…'
                        || normalized.charAt(j) == '"' || normalized.charAt(j) == '”'
                        || normalized.charAt(j) == ')' || normalized.charAt(j) == ']')) {
                    j++;
                }
                if (j >= length || Character.isWhitespace(normalized.charAt(j))) {
                    boundary = true;
                    i = j;
                } else {
                    i++;
                }
            } else {
                i++;
            }
            if (boundary) {
                addSentenceChunks(out, normalized.substring(start, i));
                start = i;
            }
        }
        if (start < length) {
            addSentenceChunks(out, normalized.substring(start));
        }
        return out;
    }

    private static void addSentenceChunks(List<String> out, String raw) {
        String value = raw.trim();
        if (value.isEmpty()) {
            return;
        }
        if (value.length() <= MAX_SENTENCE_LENGTH) {
            out.add(value);
            return;
        }
        int pos = 0;
        while (pos < value.length()) {
            int end = Math.min(value.length(), pos + MAX_SENTENCE_LENGTH);
            if (end < value.length()) {
                int cut = -1;
                for (int i = end; i > pos + MAX_SENTENCE_LENGTH / 2; i--) {
                    char ch = value.charAt(i - 1);
                    if (ch == ' ' || ch == ',' || ch == '\n') {
                        cut = i;
                        break;
                    }
                }
                if (cut > pos) {
                    end = cut;
                }
            }
            String chunk = value.substring(pos, end).trim();
            if (!chunk.isEmpty()) {
                out.add(chunk);
            }
            pos = end;
            while (pos < value.length() && Character.isWhitespace(value.charAt(pos))) {
                pos++;
            }
        }
    }

    /* ---------- Foreground notification + MediaSession ---------- */

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    getString(R.string.notif_channel_name),
                    NotificationManager.IMPORTANCE_LOW);
            channel.setDescription(getString(R.string.notif_channel_desc));
            channel.setShowBadge(false);
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) {
                nm.createNotificationChannel(channel);
            }
        }
    }

    private void initMediaSession() {
        mediaSession = new MediaSession(this, "VoxLens");
        mediaSession.setCallback(new MediaSession.Callback() {
            @Override
            public void onPlay() {
                if (state == STATE_PAUSED) {
                    resumePlayback();
                }
            }

            @Override
            public void onPause() {
                pausePlayback();
            }

            @Override
            public void onStop() {
                stopPlayback();
            }

            @Override
            public void onSkipToNext() {
                nextSentence();
            }

            @Override
            public void onSkipToPrevious() {
                prevSentence();
            }
        }, main);
        mediaSession.setMetadata(new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, "VoxLens")
                .putString(MediaMetadata.METADATA_KEY_ARTIST, getString(R.string.app_label))
                .build());
    }

    private void updateMediaSessionState() {
        if (mediaSession == null) {
            return;
        }
        long actions = PlaybackState.ACTION_PLAY
                | PlaybackState.ACTION_PAUSE
                | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_STOP
                | PlaybackState.ACTION_SKIP_TO_NEXT
                | PlaybackState.ACTION_SKIP_TO_PREVIOUS;
        int playbackState;
        if (state == STATE_PLAYING) {
            playbackState = PlaybackState.STATE_PLAYING;
        } else if (state == STATE_PAUSED) {
            playbackState = PlaybackState.STATE_PAUSED;
        } else {
            playbackState = PlaybackState.STATE_STOPPED;
        }
        PlaybackState.Builder builder = new PlaybackState.Builder()
                .setActions(actions)
                .setState(playbackState, PlaybackState.PLAYBACK_POSITION_UNKNOWN, 1f);
        mediaSession.setPlaybackState(builder.build());
        if (state != STATE_IDLE) {
            mediaSession.setActive(true);
        } else {
            mediaSession.setActive(false);
        }
    }

    private PendingIntent actionIntent(String action, int requestCode) {
        Intent intent = new Intent(this, TtsService.class).setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getService(this, requestCode, intent, flags);
    }

    private Notification buildNotification() {
        boolean playing = state != STATE_PAUSED;
        String text = state == STATE_PAUSED
                ? getString(R.string.notif_paused)
                : (state == STATE_PLAYING
                ? getString(R.string.notif_reading)
                : getString(R.string.status_preparing));

        Intent openIntent = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentIntent = PendingIntent.getActivity(this, 0, openIntent, piFlags);

        Notification.Action prev = new Notification.Action.Builder(
                Icon.createWithResource(this, android.R.drawable.ic_media_previous),
                getString(R.string.notif_action_prev),
                actionIntent(ACTION_PREV, 11)).build();
        Notification.Action toggle = new Notification.Action.Builder(
                Icon.createWithResource(this, playing
                        ? android.R.drawable.ic_media_pause
                        : android.R.drawable.ic_media_play),
                getString(playing ? R.string.notif_action_pause : R.string.notif_action_resume),
                actionIntent(ACTION_TOGGLE, 12)).build();
        Notification.Action next = new Notification.Action.Builder(
                Icon.createWithResource(this, android.R.drawable.ic_media_next),
                getString(R.string.notif_action_next),
                actionIntent(ACTION_NEXT, 13)).build();
        Notification.Action stop = new Notification.Action.Builder(
                Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
                getString(R.string.notif_action_stop),
                actionIntent(ACTION_STOP, 14)).build();

        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        builder.setSmallIcon(R.drawable.ic_stat_voxlens)
                .setContentTitle("VoxLens")
                .setContentText(text)
                .setContentIntent(contentIntent)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setCategory(Notification.CATEGORY_TRANSPORT)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .addAction(prev)
                .addAction(toggle)
                .addAction(next)
                .addAction(stop);
        if (mediaSession != null) {
            builder.setStyle(new Notification.MediaStyle()
                    .setMediaSession(mediaSession.getSessionToken())
                    .setShowActionsInCompactView(0, 1, 2));
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return builder.build();
    }

    private void ensureForeground() {
        Notification notification = buildNotification();
        if (!foregroundStarted) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            foregroundStarted = true;
        } else {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) {
                nm.notify(NOTIFICATION_ID, notification);
            }
        }
    }

    private void updateNotification() {
        if (!foregroundStarted) {
            return;
        }
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) {
            nm.notify(NOTIFICATION_ID, buildNotification());
        }
    }

    private void stopForegroundNow() {
        if (foregroundStarted) {
            stopForeground(STOP_FOREGROUND_REMOVE);
            foregroundStarted = false;
        }
    }

    private void notifyStatus() {
        if (listener != null) {
            listener.onTtsStatus(ttsReady, ttsUnavailable, ttsHasOfflineVoice);
        }
    }

    private void notifyState() {
        if (listener != null) {
            listener.onStateChanged(state);
        }
    }

    private void notifySentence() {
        if (listener != null && currentIndex >= 0 && currentIndex < sentences.size()) {
            listener.onSentence(currentIndex, sentences.get(currentIndex), sentences.size());
        }
    }

    private void notifyCompleted() {
        if (listener != null) {
            listener.onCompleted();
        }
    }

    private void notifyError(int messageRes) {
        if (listener != null) {
            listener.onError(messageRes);
        }
    }
}
