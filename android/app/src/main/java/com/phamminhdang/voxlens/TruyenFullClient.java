package com.phamminhdang.voxlens;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Đọc và tách HTML truyenfull.live trực tiếp trên điện thoại (bản port rút gọn của adapters/truyenfull.mjs). */
public final class TruyenFullClient {

    private static final String ORIGIN = "https://truyenfull.live";
    private static final int MAX_BYTES = 5 * 1024 * 1024;
    private static final long PAGE_DELAY_MS = 650;
    private static final Pattern COMMENT = Pattern.compile("<!--[\\s\\S]*?-->");
    private static final Pattern SCRIPT_BLOCK = Pattern.compile("<(script|style|iframe|noscript|svg|form)\\b[^>]*>[\\s\\S]*?</\\1>", Pattern.CASE_INSENSITIVE);
    private static final Pattern PROMO = Pattern.compile(
            "[ \\t]*(?:Bạn đang đọc truyện(?: được copy)? tại|Truyện copy tại)[ \\t]+Truyện FULL\\.?[ \\t]*(?=\\n|$)",
            Pattern.CASE_INSENSITIVE | Pattern.MULTILINE | Pattern.UNICODE_CASE);

    public static class LoadedStory {
        public LibraryStore.Story story;
        public List<LibraryStore.Chapter> chapters;
    }

    public interface ProgressCallback {
        void onProgress(String message);
    }

    private TruyenFullClient() {
    }

    public static String canonicalize(String raw) throws IOException {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty()) throw new IOException("Link truyện không hợp lệ.");
        if (!value.matches("(?i)^https?://.*")) value = "https://" + value;
        try {
            URI uri = new URI(value);
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if (scheme == null || host == null || uri.getUserInfo() != null
                    || !(scheme.equalsIgnoreCase("http") || scheme.equalsIgnoreCase("https"))) {
                throw new IOException("Link truyện không hợp lệ.");
            }
            if (!host.toLowerCase(Locale.ROOT).equals("truyenfull.live")
                    && !host.toLowerCase(Locale.ROOT).equals("www.truyenfull.live")) {
                throw new IOException("Chưa hỗ trợ trang này. Hiện chỉ hỗ trợ truyenfull.live.");
            }
            if (uri.getPort() != -1 && uri.getPort() != 80 && uri.getPort() != 443) {
                throw new IOException("Link truyện không hợp lệ.");
            }
            String path = uri.getPath() == null ? "" : uri.getPath();
            Matcher m = Pattern.compile("^/([a-z0-9-]+)/(?:trang-\\d+/?)?$", Pattern.CASE_INSENSITIVE).matcher(path);
            if (!m.matches()) {
                if (Pattern.compile("/chuong-[^/]+/?$", Pattern.CASE_INSENSITIVE).matcher(path).find()) {
                    throw new IOException("Hãy dán link trang giới thiệu truyện, không phải link chương.");
                }
                throw new IOException("Link không phải trang giới thiệu truyện của truyenfull.live.");
            }
            return ORIGIN + "/" + m.group(1).toLowerCase(Locale.ROOT) + "/";
        } catch (IOException e) {
            throw e;
        } catch (Exception e) {
            throw new IOException("Link truyện không hợp lệ.");
        }
    }

    public static String storyId(String canonicalUrl) {
        String[] parts = canonicalUrl.split("/");
        String slug = parts.length > 0 ? parts[parts.length - 1] : "";
        return "truyenfull:" + slug.toLowerCase(Locale.ROOT);
    }

    public static LoadedStory fetchStory(String inputUrl, ProgressCallback callback) throws Exception {
        String canonical = canonicalize(inputUrl);
        String sid = storyId(canonical);
        if (callback != null) callback.onProgress("Đang tải trang truyện…");
        String first = fetchHtml(canonical, canonical);
        if (!first.matches("(?is).*\\bid=[\"']list-chapter[\"'].*")) {
            throw new IOException("Trang giới thiệu không có danh sách chương đọc được (cấu trúc trang có thể đã thay đổi).");
        }
        LibraryStore.Story story = parseStory(first, canonical, sid);
        int totalPages = parseTotalPages(first);
        LinkedHashMap<String, LibraryStore.Chapter> map = new LinkedHashMap<>();
        addChapters(map, parseChapterList(first, canonical, sid));
        if (callback != null) callback.onProgress("Đang tải danh sách chương (1/" + totalPages + ")…");
        for (int page = 2; page <= totalPages; page++) {
            Thread.sleep(PAGE_DELAY_MS);
            String html = fetchHtml(canonical + "trang-" + page + "/", canonical);
            List<LibraryStore.Chapter> pageChapters = parseChapterList(html, canonical, sid);
            if (pageChapters.isEmpty()) {
                throw new IOException("Trang danh sách " + page + "/" + totalPages + " không có chương nào (cấu trúc trang có thể đã thay đổi).");
            }
            addChapters(map, pageChapters);
            if (callback != null) callback.onProgress("Đang tải danh sách chương (" + page + "/" + totalPages + ")…");
        }
        List<LibraryStore.Chapter> chapters = new ArrayList<>(map.values());
        // Trang truyện thường liệt kê chương mới nhất trước; sắp xếp theo số chương tăng dần.
        boolean allNumbered = true;
        for (LibraryStore.Chapter ch : chapters) {
            if (chapterNumber(ch.title) == null) {
                allNumbered = false;
                break;
            }
        }
        if (allNumbered) {
            Collections.sort(chapters, new Comparator<LibraryStore.Chapter>() {
                @Override
                public int compare(LibraryStore.Chapter a, LibraryStore.Chapter b) {
                    Integer na = chapterNumber(a.title), nb = chapterNumber(b.title);
                    if (na == null) return 1;
                    if (nb == null) return -1;
                    return Integer.compare(na, nb);
                }
            });
        } else {
            Collections.reverse(chapters);
        }
        for (int i = 0; i < chapters.size(); i++) chapters.get(i).idx = i;
        if (chapters.isEmpty()) throw new IOException("Truyện không có chương nào đọc được.");
        story.totalChapters = chapters.size();
        long now = System.currentTimeMillis();
        story.addedAt = now;
        story.updatedAt = now;
        LoadedStory result = new LoadedStory();
        result.story = story;
        result.chapters = chapters;
        return result;
    }

    public static String fetchChapterContent(LibraryStore.Chapter chapter) throws Exception {
        String html = fetchHtml(chapter.url, ORIGIN + "/");
        String inner = extractById(html, "chapter-c");
        if (inner == null) throw new IOException("Không tìm thấy nội dung chương (trang lỗi hoặc cấu trúc đã thay đổi).");
        String body = removeAdsDivs(inner);
        body = COMMENT.matcher(body).replaceAll("");
        body = SCRIPT_BLOCK.matcher(body).replaceAll("");
        body = body.replaceAll("(?i)<br\\s*/?>", "\n");
        body = body.replaceAll("(?i)</?(p|div|h[1-6]|li|ul|ol|blockquote|section|article|table|tr|td)\\b[^>]*>", "\n");
        body = body.replaceAll("<[^>]*>", "");
        body = decodeHtml(body).replace("\r\n", "\n").replace('\r', '\n');
        body = normalizeLines(body, false);
        body = normalizeLines(PROMO.matcher(body).replaceAll(""), true);
        if (body.length() < 20) throw new IOException("Nội dung chương rỗng hoặc quá ngắn.");
        return body;
    }

    private static String normalizeLines(String text, boolean collapseTriple) {
        String[] lines = text.split("\n", -1);
        StringBuilder sb = new StringBuilder();
        int empty = 0;
        for (String line : lines) {
            String clean = line.replace('\u00a0', ' ').replaceAll("[ \\t\\f\\v]+", " ").trim();
            if (clean.isEmpty()) {
                empty++;
                if (collapseTriple && empty > 2) continue;
                if (sb.length() == 0) continue;
                sb.append('\n');
            } else {
                empty = 0;
                if (sb.length() > 0 && sb.charAt(sb.length() - 1) != '\n') sb.append('\n');
                sb.append(clean).append('\n');
            }
        }
        return sb.toString().trim();
    }

    private static void addChapters(LinkedHashMap<String, LibraryStore.Chapter> map, List<LibraryStore.Chapter> list) {
        for (LibraryStore.Chapter ch : list) {
            if (!map.containsKey(ch.url)) map.put(ch.url, ch);
        }
    }

    private static LibraryStore.Story parseStory(String html, String canonical, String sid) throws Exception {
        JSONObject book = findBookJsonLd(html);
        String title = book != null ? book.optString("name", "").trim() : "";
        if (title.isEmpty()) title = stripTags(firstGroup("<h1\\b[^>]*>([\\s\\S]*?)</h1>", html));
        if (title.isEmpty()) throw new IOException("Không tìm thấy tên truyện trên trang giới thiệu.");
        String author = "";
        if (book != null) {
            Object a = book.opt("author");
            if (a instanceof String) author = (String) a;
            else if (a instanceof JSONObject) author = ((JSONObject) a).optString("name", "");
            else if (a instanceof JSONArray) {
                JSONArray arr = (JSONArray) a;
                List<String> names = new ArrayList<>();
                for (int i = 0; i < arr.length(); i++) {
                    Object item = arr.opt(i);
                    if (item instanceof String) names.add((String) item);
                    else if (item instanceof JSONObject) names.add(((JSONObject) item).optString("name", ""));
                }
                author = joinNonEmpty(names, ", ");
            }
        }
        if (author.isEmpty()) author = stripTags(firstGroup("<a\\b[^>]*itemprop=[\"']author[\"'][^>]*>([\\s\\S]*?)</a>", html));
        String description = book != null ? book.optString("description", "").trim() : "";
        if (description.isEmpty()) description = metaContent(html, "name", "description");
        if (description.isEmpty()) description = metaContent(html, "property", "og:description");
        String status = book != null ? book.optString("creativeWorkStatus", "").trim() : "";
        if (status.isEmpty()) {
            Matcher m = Pattern.compile("Trạng thái:\\s*(Full|Hoàn thành|Đang ra|Đang viết)", Pattern.CASE_INSENSITIVE).matcher(stripTags(html));
            if (m.find()) status = m.group(1);
        }
        String cover = metaContent(html, "property", "og:image");
        if (cover.isEmpty() && book != null) cover = book.optString("image", "");
        if (!cover.isEmpty()) {
            try {
                URI resolved = URI.create(canonical).resolve(cover.trim());
                String host = resolved.getHost() == null ? "" : resolved.getHost().toLowerCase(Locale.ROOT);
                if (host.equals("truyenfull.live") || host.equals("www.truyenfull.live") || host.equals("static.truyenfull.live")) {
                    cover = resolved.toString();
                } else {
                    cover = "";
                }
            } catch (Exception e) {
                cover = "";
            }
        }
        LibraryStore.Story s = new LibraryStore.Story();
        s.id = sid;
        s.sourceUrl = canonical;
        s.title = title;
        s.author = author;
        s.description = description;
        s.status = status;
        s.coverUrl = cover;
        return s;
    }

    private static JSONObject findBookJsonLd(String html) {
        Matcher m = Pattern.compile("<script\\b[^>]*\\btype=[\"']application/ld\\+json[\"'][^>]*>([\\s\\S]*?)</script>", Pattern.CASE_INSENSITIVE).matcher(html);
        while (m.find()) {
            try {
                String raw = m.group(1).trim();
                Object parsed = raw.startsWith("[") ? new JSONArray(raw) : new JSONObject(raw);
                if (parsed instanceof JSONObject) {
                    JSONObject found = bookFromObject((JSONObject) parsed);
                    if (found != null) return found;
                } else {
                    JSONArray arr = (JSONArray) parsed;
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject found = bookFromObject(arr.optJSONObject(i));
                        if (found != null) return found;
                    }
                }
            } catch (Exception ignored) {
            }
        }
        return null;
    }

    private static JSONObject bookFromObject(JSONObject obj) {
        if (obj == null) return null;
        if ("Book".equals(obj.optString("@type"))) return obj;
        JSONArray graph = obj.optJSONArray("@graph");
        if (graph != null) {
            for (int i = 0; i < graph.length(); i++) {
                JSONObject g = graph.optJSONObject(i);
                if (g != null && "Book".equals(g.optString("@type"))) return g;
            }
        }
        return null;
    }

    private static int parseTotalPages(String html) {
        Matcher ul = Pattern.compile("<ul\\b[^>]*\\bclass=[\"'][^\"']*\\bpagination\\b[^\"']*[\"'][^>]*>([\\s\\S]*?)</ul>", Pattern.CASE_INSENSITIVE).matcher(html);
        if (!ul.find()) return 1;
        int max = 1;
        Matcher m = Pattern.compile("/trang-(\\d+)/?", Pattern.CASE_INSENSITIVE).matcher(ul.group(1));
        while (m.find()) {
            try {
                int page = Integer.parseInt(m.group(1));
                if (page > max) max = page;
            } catch (Exception ignored) {
            }
        }
        return max;
    }

    private static List<LibraryStore.Chapter> parseChapterList(String html, String canonical, String sid) throws IOException {
        List<LibraryStore.Chapter> list = new ArrayList<>();
        String inner = extractById(html, "list-chapter");
        if (inner == null) return list;
        String slug = sid.substring("truyenfull:".length());
        Pattern pathRe = Pattern.compile("^/" + Pattern.quote(slug) + "/chuong-([^/]+?)/?$", Pattern.CASE_INSENSITIVE);
        Map<String, Boolean> seen = new LinkedHashMap<>();
        Matcher m = Pattern.compile("<a\\b[^>]*\\bhref=[\"']([^\"']+)[\"'][^>]*>([\\s\\S]*?)</a>", Pattern.CASE_INSENSITIVE).matcher(inner);
        while (m.find()) {
            String href = decodeHtml(m.group(1)).trim();
            String path;
            try {
                if (href.matches("(?i)^https?://.*")) path = new URI(href).getPath();
                else path = new URI(href).getPath();
                if (path == null) continue;
                if (href.matches("(?i)^https?://.*")) {
                    String host = new URI(href).getHost();
                    if (host == null || !(host.equalsIgnoreCase("truyenfull.live") || host.equalsIgnoreCase("www.truyenfull.live"))) continue;
                }
            } catch (Exception e) {
                continue;
            }
            Matcher pm = pathRe.matcher(path);
            if (!pm.matches()) continue;
            String segment = "chuong-" + pm.group(1);
            String key = segment.toLowerCase(Locale.ROOT);
            if (seen.containsKey(key)) continue;
            seen.put(key, true);
            String chapterTitle = stripTags(m.group(2));
            if (chapterTitle.isEmpty()) chapterTitle = segment;
            LibraryStore.Chapter ch = new LibraryStore.Chapter();
            ch.storyId = sid;
            ch.title = chapterTitle;
            ch.url = ORIGIN + "/" + slug + "/" + segment + "/";
            list.add(ch);
        }
        return list;
    }

    private static Integer chapterNumber(String title) {
        if (title == null) return null;
        Matcher m = Pattern.compile("^Chương\\s+(\\d+)\\b", Pattern.CASE_INSENSITIVE).matcher(title.trim());
        if (m.find()) {
            try {
                return Integer.parseInt(m.group(1));
            } catch (Exception ignored) {
            }
        }
        return null;
    }

    private static String fetchHtml(String url, String referer) throws IOException {
        HttpURLConnection conn = null;
        try {
            URL u = new URL(url);
            String host = u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.ROOT);
            if (!host.equals("truyenfull.live") && !host.equals("www.truyenfull.live")) {
                throw new IOException("Link ngoài truyenfull.live.");
            }
            conn = (HttpURLConnection) u.openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(15000);
            conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36");
            conn.setRequestProperty("Accept", "text/html,application/xhtml+xml");
            conn.setRequestProperty("Accept-Language", "vi,en;q=0.8");
            conn.setRequestProperty("Referer", referer == null ? ORIGIN + "/" : referer);
            int status = conn.getResponseCode();
            if (status == 200) {
                InputStream in = conn.getInputStream();
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                    if (out.size() > MAX_BYTES) throw new IOException("Trang nguồn quá lớn.");
                }
                in.close();
                String html = new String(out.toByteArray(), StandardCharsets.UTF_8);
                if (Pattern.compile("Just a moment\\.\\.\\.|Attention Required!\\s*\\|\\s*Cloudflare|cf-browser-verification|cf-chl-", Pattern.CASE_INSENSITIVE).matcher(html).find()) {
                    throw new IOException("Trang nguồn đang chặn truy cập tự động (Cloudflare). VoxLens không vượt qua chặn.");
                }
                return html;
            }
            if (status == 404) throw new IOException("Không tìm thấy trang nguồn (404).");
            if (status == 403 || status == 503) {
                throw new IOException("Trang nguồn đang chặn truy cập tự động (HTTP " + status + "). VoxLens không vượt qua chặn.");
            }
            throw new IOException("Không tải được trang nguồn (HTTP " + status + ").");
        } catch (IOException e) {
            throw e;
        } catch (Exception e) {
            throw new IOException(e.getMessage() == null ? "Lỗi mạng không rõ." : e.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String removeAdsDivs(String html) {
        String result = html;
        Pattern open = Pattern.compile("<div\\b[^>]*\\bid=[\"']ads-[^\"']*[\"'][^>]*>", Pattern.CASE_INSENSITIVE);
        int searchFrom = 0;
        while (true) {
            Matcher m = open.matcher(result);
            if (!m.find(searchFrom)) break;
            String extracted = extractInnerDivAt(result, m.start(), m.end() - m.start());
            if (extracted == null) break;
            int end = innerEnd(result, m.start(), m.end() - m.start());
            result = result.substring(0, m.start()) + result.substring(end);
            searchFrom = m.start();
        }
        return result;
    }

    private static String extractById(String html, String id) {
        Pattern open = Pattern.compile("<div\\b[^>]*\\bid=[\"']" + Pattern.quote(id) + "[\"'][^>]*>", Pattern.CASE_INSENSITIVE);
        Matcher m = open.matcher(html);
        if (!m.find()) return null;
        return extractInnerDivAt(html, m.start(), m.end() - m.start());
    }

    private static String extractInnerDivAt(String html, int start, int openTagLength) {
        Pattern tag = Pattern.compile("</?div\\b[^>]*>", Pattern.CASE_INSENSITIVE);
        Matcher m = tag.matcher(html);
        m.region(start + openTagLength, html.length());
        int depth = 1;
        while (m.find()) {
            if (m.group().startsWith("</")) depth--;
            else depth++;
            if (depth == 0) return html.substring(start + openTagLength, m.start());
        }
        return null;
    }

    private static int innerEnd(String html, int start, int openTagLength) {
        Pattern tag = Pattern.compile("</?div\\b[^>]*>", Pattern.CASE_INSENSITIVE);
        Matcher m = tag.matcher(html);
        m.region(start + openTagLength, html.length());
        int depth = 1;
        while (m.find()) {
            if (m.group().startsWith("</")) depth--;
            else depth++;
            if (depth == 0) return m.end();
        }
        return -1;
    }

    private static String metaContent(String html, String attr, String value) {
        Pattern p1 = Pattern.compile("<meta\\b[^>]*\\b" + attr + "=[\"']" + Pattern.quote(value) + "[\"'][^>]*\\bcontent=[\"']([^\"']*)[\"'][^>]*>", Pattern.CASE_INSENSITIVE);
        Pattern p2 = Pattern.compile("<meta\\b[^>]*\\bcontent=[\"']([^\"']*)[\"'][^>]*\\b" + attr + "=[\"']" + Pattern.quote(value) + "[\"'][^>]*>", Pattern.CASE_INSENSITIVE);
        Matcher m = p1.matcher(html);
        if (m.find()) return decodeHtml(m.group(1)).trim();
        Matcher m2 = p2.matcher(html);
        return m2.find() ? decodeHtml(m2.group(1)).trim() : "";
    }

    private static String firstGroup(String regex, String text) {
        Matcher m = Pattern.compile(regex, Pattern.CASE_INSENSITIVE).matcher(text == null ? "" : text);
        return m.find() ? m.group(1) : "";
    }

    private static String joinNonEmpty(List<String> list, String sep) {
        StringBuilder sb = new StringBuilder();
        for (String s : list) {
            if (s == null || s.trim().isEmpty()) continue;
            if (sb.length() > 0) sb.append(sep);
            sb.append(s.trim());
        }
        return sb.toString();
    }

    private static String stripTags(String html) {
        if (html == null) return "";
        return decodeHtml(html.replaceAll("<[^>]*>", " ")).replaceAll("\\s+", " ").trim();
    }

    private static String decodeHtml(String text) {
        if (text == null) return "";
        Matcher m = Pattern.compile("&(#x[0-9a-f]+|#\\d+|[a-z][a-z0-9]+);", Pattern.CASE_INSENSITIVE).matcher(text);
        StringBuffer sb = new StringBuffer();
        while (m.find()) {
            String entity = m.group(1);
            String replacement = m.group();
            if (entity.charAt(0) == '#') {
                try {
                    int code = (entity.length() > 1 && (entity.charAt(1) == 'x' || entity.charAt(1) == 'X'))
                            ? Integer.parseInt(entity.substring(2), 16) : Integer.parseInt(entity.substring(1), 10);
                    if (code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
                        replacement = new String(Character.toChars(code));
                    }
                } catch (Exception ignored) {
                }
            } else {
                switch (entity.toLowerCase(Locale.ROOT)) {
                    case "amp": replacement = "&"; break;
                    case "lt": replacement = "<"; break;
                    case "gt": replacement = ">"; break;
                    case "quot": replacement = "\""; break;
                    case "apos": replacement = "'"; break;
                    case "nbsp": replacement = " "; break;
                    case "ndash": replacement = "–"; break;
                    case "mdash": replacement = "—"; break;
                    case "hellip": replacement = "…"; break;
                    case "laquo": replacement = "«"; break;
                    case "raquo": replacement = "»"; break;
                    case "ldquo": replacement = "“"; break;
                    case "rdquo": replacement = "”"; break;
                    case "lsquo": replacement = "‘"; break;
                    case "rsquo": replacement = "’"; break;
                    default: break;
                }
            }
            m.appendReplacement(sb, Matcher.quoteReplacement(replacement));
        }
        m.appendTail(sb);
        return sb.toString();
    }
}
