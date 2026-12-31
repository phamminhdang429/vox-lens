package com.phamminhdang.voxlens;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Đồng bộ tối giản với VoxLens trên laptop: tiến độ đọc truyện + lịch sử OCR. */
public final class SyncClient {

    private static final String PREFS = "voxlens_prefs";
    private static final String KEY_HISTORY = "history";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String KEY_SYNC_TOKEN = "sync_token";
    private static final String DEFAULT_URL = "http://192.168.1.6:8787";
    private static final int LOCAL_HISTORY_CAP = 30;

    private SyncClient() {
    }

    /** Chạy trên luồng nền; trả về câu mô tả kết quả, ném Exception kèm thông báo tiếng Việt khi lỗi. */
    public static String sync(Context context, LibraryStore store) throws Exception {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String base = prefs.getString(KEY_SERVER_URL, DEFAULT_URL);
        if (base == null || base.trim().isEmpty()) base = DEFAULT_URL;
        base = base.trim();
        while (base.endsWith("/")) base = base.substring(0, base.length() - 1);
        String token = prefs.getString(KEY_SYNC_TOKEN, "");
        if (token == null) token = "";

        // 1) Lấy snapshot máy chủ.
        Response get = request(base + "/api/sync/snapshot", "GET", null, token);
        JSONObject snapshot = new JSONObject(get.body).optJSONObject("data");
        if (snapshot == null) throw new IOException("Máy chủ không trả về dữ liệu đồng bộ hợp lệ.");

        // 2) Gộp dữ liệu máy chủ vào máy.
        applyProgress(snapshot.optJSONObject("progress"), store);
        List<HistoryItem> history = mergeHistory(loadLocalHistory(prefs), snapshot.optJSONArray("history"));

        // 3) Gửi tiến độ + lịch sử của máy lên máy chủ (máy chủ tự gộp theo updatedAt/ts).
        JSONObject progressOut = new JSONObject();
        for (LibraryStore.Story s : store.listStories()) {
            LibraryStore.Progress p = store.getProgress(s.id);
            if (p == null) continue;
            JSONObject item = new JSONObject();
            item.put("storyId", s.id);
            item.put("storyUrl", s.sourceUrl);
            item.put("storyTitle", s.title);
            item.put("chapterIdx", p.chapterIdx);
            item.put("chapterTitle", p.chapterTitle);
            item.put("scrollRatio", p.scrollRatio);
            item.put("updatedAt", p.updatedAt);
            progressOut.put(s.id, item);
        }
        JSONArray historyOut = new JSONArray();
        for (HistoryItem h : history) {
            JSONObject item = new JSONObject();
            item.put("text", h.text);
            item.put("ts", h.ts);
            historyOut.put(item);
        }
        JSONObject dataOut = new JSONObject();
        dataOut.put("progress", progressOut);
        dataOut.put("history", historyOut);
        dataOut.put("prefs", new JSONArray());
        JSONObject body = new JSONObject();
        body.put("data", dataOut);

        Response post = request(base + "/api/sync/snapshot", "POST", body.toString(), token);
        JSONObject merged = new JSONObject(post.body).optJSONObject("data");
        if (merged != null) {
            applyProgress(merged.optJSONObject("progress"), store);
            history = mergeHistory(history, merged.optJSONArray("history"));
        }
        saveLocalHistory(prefs, history);
        return "tiến độ đọc và lịch sử (" + history.size() + " mục)";
    }

    private static void applyProgress(JSONObject remote, LibraryStore store) {
        if (remote == null) return;
        List<LibraryStore.Story> stories = store.listStories();
        Map<String, LibraryStore.Story> byId = new LinkedHashMap<>();
        for (LibraryStore.Story s : stories) byId.put(s.id, s);
        JSONArray names = remote.names();
        if (names == null) return;
        for (int i = 0; i < names.length(); i++) {
            String storyId = names.optString(i);
            LibraryStore.Story local = byId.get(storyId);
            if (local == null) continue;
            JSONObject p = remote.optJSONObject(storyId);
            if (p == null) continue;
            long remoteAt = p.optLong("updatedAt", 0);
            if (remoteAt <= local.progressUpdatedAt) continue;
            int idx = p.optInt("chapterIdx", 0);
            if (idx < 0) idx = 0;
            if (idx >= local.totalChapters && local.totalChapters > 0) idx = local.totalChapters - 1;
            store.saveProgressAt(storyId, idx, p.optString("chapterTitle", ""),
                    p.optDouble("scrollRatio", 0), remoteAt);
        }
    }

    private static class HistoryItem {
        String text;
        long ts;
    }

    private static List<HistoryItem> loadLocalHistory(SharedPreferences prefs) {
        return parseHistoryArray(prefs.getString(KEY_HISTORY, "[]"));
    }

    private static List<HistoryItem> parseHistoryArray(String raw) {
        List<HistoryItem> list = new ArrayList<>();
        if (raw == null) return list;
        try {
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject obj = arr.optJSONObject(i);
                if (obj == null) continue;
                String text = obj.optString("text", "").trim();
                if (text.isEmpty()) continue;
                HistoryItem h = new HistoryItem();
                h.text = text;
                h.ts = obj.optLong("ts", 0);
                list.add(h);
            }
        } catch (Exception ignored) {
        }
        return list;
    }

    /** Gộp theo nội dung (text đã trim), giữ ts lớn hơn cho mục trùng, mới nhất trước. */
    private static List<HistoryItem> mergeHistory(List<HistoryItem> a, JSONArray b) {
        Map<String, HistoryItem> map = new LinkedHashMap<>();
        for (HistoryItem h : a) addHistory(map, h);
        if (b != null) {
            for (int i = 0; i < b.length(); i++) {
                JSONObject obj = b.optJSONObject(i);
                if (obj == null) continue;
                HistoryItem h = new HistoryItem();
                h.text = obj.optString("text", "").trim();
                h.ts = obj.optLong("ts", 0);
                addHistory(map, h);
            }
        }
        List<HistoryItem> list = new ArrayList<>(map.values());
        Collections.sort(list, new Comparator<HistoryItem>() {
            @Override
            public int compare(HistoryItem x, HistoryItem y) {
                return Long.compare(y.ts, x.ts);
            }
        });
        return list;
    }

    private static void addHistory(Map<String, HistoryItem> map, HistoryItem h) {
        if (h == null || h.text == null || h.text.trim().isEmpty()) return;
        String key = h.text.trim();
        HistoryItem existing = map.get(key);
        if (existing == null || h.ts > existing.ts) {
            HistoryItem copy = new HistoryItem();
            copy.text = key;
            copy.ts = h.ts;
            map.put(key, copy);
        }
    }

    private static void saveLocalHistory(SharedPreferences prefs, List<HistoryItem> list) {
        try {
            JSONArray arr = new JSONArray();
            int count = 0;
            for (HistoryItem h : list) {
                if (count >= LOCAL_HISTORY_CAP) break;
                JSONObject obj = new JSONObject();
                obj.put("text", h.text);
                obj.put("ts", h.ts);
                arr.put(obj);
                count++;
            }
            prefs.edit().putString(KEY_HISTORY, arr.toString()).apply();
        } catch (Exception ignored) {
        }
    }

    private static class Response {
        int status;
        String body;
    }

    private static Response request(String url, String method, String body, String token) throws IOException {
        HttpURLConnection conn = null;
        try {
            URL u = new URL(url);
            String host = u.getHost() == null ? "" : u.getHost().toLowerCase();
            if (!(host.equals("192.168.0.0") || host.startsWith("192.168.") || host.startsWith("10.")
                    || host.startsWith("172.") || host.equals("localhost") || host.equals("127.0.0.1")
                    || host.endsWith(".local"))) {
                throw new IOException("Máy chủ phải nằm trong mạng LAN hoặc máy cục bộ.");
            }
            conn = (HttpURLConnection) u.openConnection();
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(20000);
            conn.setRequestMethod(method);
            conn.setRequestProperty("Accept", "application/json");
            if (token != null && !token.isEmpty()) conn.setRequestProperty("X-VoxLens-Sync-Token", token);
            if (body != null) {
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                conn.setFixedLengthStreamingMode(bytes.length);
                OutputStream os = conn.getOutputStream();
                os.write(bytes);
                os.close();
            }
            Response r = new Response();
            r.status = conn.getResponseCode();
            InputStream is = r.status >= 200 && r.status < 400 ? conn.getInputStream() : conn.getErrorStream();
            r.body = is == null ? "" : readAll(is);
            if (r.status == 404) throw new IOException("Máy chủ VoxLens trên laptop chưa có API đồng bộ (bản server cũ).");
            if (r.status == 401) throw new IOException("Máy chủ yêu cầu mã đồng bộ (VOXLENS_SYNC_TOKEN).");
            if (r.status < 200 || r.status >= 300) throw new IOException("Máy chủ trả lỗi HTTP " + r.status + ".");
            return r;
        } catch (IOException e) {
            throw e;
        } catch (Exception e) {
            throw new IOException(e.getMessage() == null ? "Lỗi mạng không rõ." : e.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
        in.close();
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }
}
