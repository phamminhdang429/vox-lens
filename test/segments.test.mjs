import test from "node:test";
import assert from "node:assert/strict";
import { buildSegments, segmentIndexAtChar, splitSentences, MAX_SEGMENT_CHARS } from "../lib/segments.mjs";

test("tách câu không cắt nhầm số thập phân và giữ dấu tiếng Việt", () => {
  const s = splitSentences("Trời hôm nay đẹp quá! Nàng nói: “Đi thôi.” Rồi cả hai cùng đi. Giá là 1.5 lượng.");
  assert.equal(s.length, 4);
  assert.equal(s[0].text, "Trời hôm nay đẹp quá!");
  assert.equal(s[1].text, "Nàng nói: “Đi thôi.”");
  assert.equal(s[2].text, "Rồi cả hai cùng đi.");
  assert.equal(s[3].text, "Giá là 1.5 lượng.");
});

test("buildSegments giữ offset ký tự chính xác và không mất chữ", () => {
  const paragraphs = [
    "Mở đầu câu một. Mở đầu câu hai.",
    "Đoạn hai có ba câu ngắn. Câu thứ hai ở đây! Câu cuối của đoạn.",
  ];
  const { text, segments } = buildSegments(paragraphs);
  assert.equal(text, paragraphs.join("\n"));
  let covered = 0;
  for (const seg of segments) {
    assert.equal(seg.text, text.slice(seg.start, seg.end));
    assert.ok(seg.end - seg.start <= MAX_SEGMENT_CHARS);
    assert.ok(seg.start >= covered);
    covered = seg.end;
    assert.equal(seg.text, seg.text.trim());
  }
  const joined = segments.map((s) => s.text).join(" ");
  assert.equal(joined.replace(/\s+/g, " "), text.replace(/\s+/g, " "));
  assert.equal(segments[0].paragraphIndex, 0);
  assert.equal(segments[segments.length - 1].paragraphIndex, 1);
});

test("câu dài hơn giới hạn được cắt ở dấu phẩy hoặc khoảng trắng", () => {
  const long = Array.from({ length: 40 }, (_, i) => `đoạn chữ số ${i}`).join(", ") + ".";
  const { text, segments } = buildSegments([long]);
  assert.ok(segments.length >= 2);
  for (const seg of segments) {
    assert.ok(seg.end - seg.start <= MAX_SEGMENT_CHARS, `quá dài: ${seg.end - seg.start}`);
    assert.equal(seg.text, text.slice(seg.start, seg.end));
  }
  assert.equal(segments.map((s) => s.text).join(" ").replace(/\s+/g, " "), long.replace(/\s+/g, " "));
});

test("segmentIndexAtChar trả đúng đoạn chứa vị trí ký tự", () => {
  const para = `Câu một ${"a".repeat(120)}. Câu hai ${"b".repeat(120)}. Câu ba ${"c".repeat(120)}.`;
  const { text, segments } = buildSegments([para]);
  assert.equal(segments.length, 3);
  const pos = text.indexOf("Câu hai");
  assert.equal(segmentIndexAtChar(segments, pos), 1);
  assert.equal(segmentIndexAtChar(segments, 0), 0);
  assert.equal(segmentIndexAtChar(segments, text.length + 10), segments.length - 1);
});

test("bỏ qua đoạn chỉ có dấu câu nhưng giữ nguyên offset ký tự của các đoạn còn lại", () => {
  const paragraphs = [
    "Câu mở đầu.",
    "...",
    "---",
    "***",
    "Câu tiếp theo vẫn đọc bình thường...",
  ];
  const { text, segments } = buildSegments(paragraphs);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].text, "Câu mở đầu.");
  assert.equal(segments[1].text, "Câu tiếp theo vẫn đọc bình thường...");
  for (const seg of segments) {
    assert.equal(seg.text, text.slice(seg.start, seg.end));
  }
  assert.equal(segmentIndexAtChar(segments, text.indexOf("...")), 1);
});
