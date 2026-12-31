package com.phamminhdang.voxlens;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import java.util.ArrayList;
import java.util.List;

/** Kho truyện offline trên máy: truyện, mục lục, nội dung chương đã tải, tiến độ đọc. */
public class LibraryStore extends SQLiteOpenHelper {

    private static final String DB_NAME = "voxlens_library.db";
    private static final int DB_VERSION = 1;

    public static class Story {
        public String id = "";
        public String sourceUrl = "";
        public String title = "";
        public String author = "";
        public String description = "";
        public String status = "";
        public String coverUrl = "";
        public int totalChapters = 0;
        public long addedAt = 0;
        public long updatedAt = 0;
        public int cachedChapters = 0;
        public int progressChapterIdx = -1;
        public String progressChapterTitle = "";
        public double progressScrollRatio = 0;
        public long progressUpdatedAt = 0;
    }

    public static class Chapter {
        public String storyId = "";
        public int idx = 0;
        public String title = "";
        public String url = "";
        public boolean hasContent = false;
    }

    public static class Progress {
        public String storyId = "";
        public int chapterIdx = 0;
        public String chapterTitle = "";
        public double scrollRatio = 0;
        public long updatedAt = 0;
    }

    public LibraryStore(Context context) {
        super(context, DB_NAME, null, DB_VERSION);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE stories ("
                + "id TEXT PRIMARY KEY, source_url TEXT, title TEXT, author TEXT, description TEXT, "
                + "status TEXT, cover_url TEXT, total_chapters INTEGER, added_at INTEGER, updated_at INTEGER)");
        db.execSQL("CREATE TABLE chapters ("
                + "story_id TEXT, idx INTEGER, title TEXT, url TEXT, content TEXT, fetched_at INTEGER, "
                + "PRIMARY KEY(story_id, idx))");
        db.execSQL("CREATE TABLE progress ("
                + "story_id TEXT PRIMARY KEY, chapter_idx INTEGER, chapter_title TEXT, scroll_ratio REAL, updated_at INTEGER)");
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
    }

    public synchronized void saveStory(Story story, List<Chapter> chapters) {
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            ContentValues v = new ContentValues();
            v.put("id", story.id);
            v.put("source_url", story.sourceUrl);
            v.put("title", story.title);
            v.put("author", story.author);
            v.put("description", story.description);
            v.put("status", story.status);
            v.put("cover_url", story.coverUrl);
            v.put("total_chapters", chapters.size());
            v.put("added_at", story.addedAt);
            v.put("updated_at", story.updatedAt);
            db.insertWithOnConflict("stories", null, v, SQLiteDatabase.CONFLICT_REPLACE);
            // Giữ nội dung chương đã tải nếu truyện được thêm/tải lại.
            db.delete("chapters", "story_id = ? AND idx >= ?", new String[]{story.id, String.valueOf(chapters.size())});
            for (Chapter c : chapters) {
                ContentValues cv = new ContentValues();
                cv.put("story_id", story.id);
                cv.put("idx", c.idx);
                cv.put("title", c.title);
                cv.put("url", c.url);
                db.insertWithOnConflict("chapters", null, cv, SQLiteDatabase.CONFLICT_IGNORE);
                ContentValues upd = new ContentValues();
                upd.put("title", c.title);
                upd.put("url", c.url);
                db.update("chapters", upd, "story_id = ? AND idx = ?", new String[]{story.id, String.valueOf(c.idx)});
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    public synchronized List<Story> listStories() {
        List<Story> list = new ArrayList<>();
        SQLiteDatabase db = getReadableDatabase();
        String sql = "SELECT s.id, s.source_url, s.title, s.author, s.description, s.status, s.cover_url, "
                + "s.total_chapters, s.added_at, s.updated_at, "
                + "(SELECT COUNT(*) FROM chapters c WHERE c.story_id = s.id AND c.content IS NOT NULL) AS cached, "
                + "p.chapter_idx, p.chapter_title, p.scroll_ratio, p.updated_at "
                + "FROM stories s LEFT JOIN progress p ON p.story_id = s.id ORDER BY s.added_at DESC";
        Cursor c = db.rawQuery(sql, null);
        try {
            while (c.moveToNext()) {
                Story s = new Story();
                s.id = c.getString(0);
                s.sourceUrl = c.getString(1);
                s.title = c.getString(2);
                s.author = c.getString(3);
                s.description = c.getString(4);
                s.status = c.getString(5);
                s.coverUrl = c.getString(6);
                s.totalChapters = c.getInt(7);
                s.addedAt = c.getLong(8);
                s.updatedAt = c.getLong(9);
                s.cachedChapters = c.getInt(10);
                if (!c.isNull(11)) {
                    s.progressChapterIdx = c.getInt(11);
                    s.progressChapterTitle = c.getString(12) == null ? "" : c.getString(12);
                    s.progressScrollRatio = c.getDouble(13);
                    s.progressUpdatedAt = c.getLong(14);
                }
                list.add(s);
            }
        } finally {
            c.close();
        }
        return list;
    }

    public synchronized Story getStory(String storyId) {
        for (Story s : listStories()) {
            if (s.id.equals(storyId)) return s;
        }
        return null;
    }

    public synchronized List<Chapter> getChapters(String storyId) {
        List<Chapter> list = new ArrayList<>();
        SQLiteDatabase db = getReadableDatabase();
        Cursor c = db.rawQuery("SELECT idx, title, url, content IS NOT NULL FROM chapters WHERE story_id = ? ORDER BY idx",
                new String[]{storyId});
        try {
            while (c.moveToNext()) {
                Chapter ch = new Chapter();
                ch.storyId = storyId;
                ch.idx = c.getInt(0);
                ch.title = c.getString(1) == null ? "" : c.getString(1);
                ch.url = c.getString(2) == null ? "" : c.getString(2);
                ch.hasContent = c.getInt(3) != 0;
                list.add(ch);
            }
        } finally {
            c.close();
        }
        return list;
    }

    public synchronized Chapter getChapter(String storyId, int idx) {
        SQLiteDatabase db = getReadableDatabase();
        Cursor c = db.rawQuery("SELECT title, url, content IS NOT NULL FROM chapters WHERE story_id = ? AND idx = ?",
                new String[]{storyId, String.valueOf(idx)});
        try {
            if (c.moveToFirst()) {
                Chapter ch = new Chapter();
                ch.storyId = storyId;
                ch.idx = idx;
                ch.title = c.getString(0) == null ? "" : c.getString(0);
                ch.url = c.getString(1) == null ? "" : c.getString(1);
                ch.hasContent = c.getInt(2) != 0;
                return ch;
            }
        } finally {
            c.close();
        }
        return null;
    }

    public synchronized String getChapterContent(String storyId, int idx) {
        SQLiteDatabase db = getReadableDatabase();
        Cursor c = db.rawQuery("SELECT content FROM chapters WHERE story_id = ? AND idx = ?",
                new String[]{storyId, String.valueOf(idx)});
        try {
            if (c.moveToFirst()) return c.getString(0);
        } finally {
            c.close();
        }
        return null;
    }

    public synchronized void saveChapterContent(String storyId, int idx, String content) {
        SQLiteDatabase db = getWritableDatabase();
        ContentValues v = new ContentValues();
        v.put("content", content);
        v.put("fetched_at", System.currentTimeMillis());
        int n = db.update("chapters", v, "story_id = ? AND idx = ?", new String[]{storyId, String.valueOf(idx)});
        if (n == 0) {
            Chapter ch = getChapter(storyId, idx);
            if (ch == null) return;
            v.put("story_id", storyId);
            v.put("idx", idx);
            v.put("title", ch.title);
            v.put("url", ch.url);
            db.insertWithOnConflict("chapters", null, v, SQLiteDatabase.CONFLICT_REPLACE);
        }
    }

    public synchronized void saveProgress(String storyId, int chapterIdx, String chapterTitle, double scrollRatio) {
        saveProgressAt(storyId, chapterIdx, chapterTitle, scrollRatio, System.currentTimeMillis());
    }

    public synchronized void saveProgressAt(String storyId, int chapterIdx, String chapterTitle, double scrollRatio, long updatedAt) {
        SQLiteDatabase db = getWritableDatabase();
        ContentValues v = new ContentValues();
        v.put("story_id", storyId);
        v.put("chapter_idx", chapterIdx);
        v.put("chapter_title", chapterTitle == null ? "" : chapterTitle);
        v.put("scroll_ratio", Math.max(0, Math.min(1, scrollRatio)));
        v.put("updated_at", updatedAt);
        db.insertWithOnConflict("progress", null, v, SQLiteDatabase.CONFLICT_REPLACE);
    }

    public synchronized Progress getProgress(String storyId) {
        SQLiteDatabase db = getReadableDatabase();
        Cursor c = db.rawQuery("SELECT chapter_idx, chapter_title, scroll_ratio, updated_at FROM progress WHERE story_id = ?",
                new String[]{storyId});
        try {
            if (c.moveToFirst()) {
                Progress p = new Progress();
                p.storyId = storyId;
                p.chapterIdx = c.getInt(0);
                p.chapterTitle = c.getString(1) == null ? "" : c.getString(1);
                p.scrollRatio = c.getDouble(2);
                p.updatedAt = c.getLong(3);
                return p;
            }
        } finally {
            c.close();
        }
        return null;
    }

    public synchronized void deleteStory(String storyId) {
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            db.delete("chapters", "story_id = ?", new String[]{storyId});
            db.delete("progress", "story_id = ?", new String[]{storyId});
            db.delete("stories", "id = ?", new String[]{storyId});
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }
}
