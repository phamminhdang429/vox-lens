// Segments are sentence-based chunks that map back to exact character offsets in
// chapter text (paragraphs joined by "\n"). Progress is stored as these offsets.
export const SEGMENT_PIPELINE_VERSION = "seg-v2";
export const MAX_SEGMENT_CHARS = 220;
const TARGET_SEGMENT_CHARS = 150;
// Đoạn chỉ chứa dấu câu/ký tự ngắt (vd: "...", "---", "***") không có chữ hay số
// sẽ làm gTTS báo lỗi "No text to send to TTS API".
const SPEAKABLE_RE = /[\p{L}\p{N}]/u;

// Tách câu theo dấu kết câu (. ! ? …) đứng trước khoảng trắng hoặc hết đoạn.
// Không tách ở dấu chấm giữa số (1.2, 3.000) hay "..." theo sau bởi chữ thường.
export function splitSentences(paragraph) {
  const text = String(paragraph || "");
  const sentences = [];
  let start = 0;
  const re = /[.!?…]+["'”’)\]]*/g;
  let match;
  while ((match = re.exec(text))) {
    let end = match.index + match[0].length;
    const next = text[end];
    if (next && !/\s/.test(next)) continue;
    if (/^\d/.test(text.slice(end)) && match[0] === ".") continue;
    if (/^\.\.\.|^…/.test(match[0]) && /^\s*[a-zà-ỹ]/.test(text.slice(end))) continue;
    while (end < text.length && /[”’"'\])]/.test(text[end])) end++;
    if (end > start) sentences.push({ start, end, text: text.slice(start, end) });
    while (end < text.length && /\s/.test(text[end])) end++;
    start = end;
    re.lastIndex = end;
  }
  if (start < text.length && text.slice(start).trim()) {
    sentences.push({ start, end: text.length, text: text.slice(start) });
  }
  return sentences;
}

function splitLongSentence(start, end, text) {
  if (end - start <= MAX_SEGMENT_CHARS) return [{ start, end }];
  const parts = [];
  let pos = start;
  while (pos < end) {
    let cut = Math.min(end, pos + MAX_SEGMENT_CHARS);
    if (cut < end) {
      const window = text.slice(pos, cut);
      let best = -1;
      for (const re of [/[,;:]\s+/g, /\s+/g]) {
        let m;
        while ((m = re.exec(window))) {
          const at = pos + m.index + m[0].length;
          if (at > pos + MAX_SEGMENT_CHARS * 0.4) best = Math.max(best, at);
        }
        if (best > pos) break;
      }
      if (best > pos) cut = best;
    }
    let pieceEnd = cut;
    while (pieceEnd > pos && /\s/.test(text[pieceEnd - 1])) pieceEnd--;
    if (pieceEnd > pos) parts.push({ start: pos, end: pieceEnd });
    pos = cut;
    while (pos < end && /\s/.test(text[pos])) pos++;
  }
  return parts;
}

export function buildSegments(paragraphs) {
  const list = Array.isArray(paragraphs) ? paragraphs.map((p) => String(p || "")) : [];
  const text = list.join("\n");
  const segments = [];
  let paragraphStart = 0;

  for (let paragraphIndex = 0; paragraphIndex < list.length; paragraphIndex++) {
    const paragraph = list[paragraphIndex];
    let current = null;
    const flush = () => {
      if (current && current.end > current.start) {
        const piece = text.slice(current.start, current.end);
        if (piece.trim() && SPEAKABLE_RE.test(piece)) {
          segments.push({
            index: segments.length,
            text: piece,
            start: current.start,
            end: current.end,
            paragraphIndex,
          });
        }
      }
      current = null;
    };

    for (const sentence of splitSentences(paragraph)) {
      const pieces = splitLongSentence(
        paragraphStart + sentence.start,
        paragraphStart + sentence.end,
        text,
      );
      for (const piece of pieces) {
        const len = piece.end - piece.start;
        if (
          current &&
          (current.end - current.start + 1 + len > MAX_SEGMENT_CHARS ||
            current.end - current.start >= TARGET_SEGMENT_CHARS)
        ) {
          flush();
        }
        if (!current) current = { start: piece.start, end: piece.end };
        else current.end = piece.end;
      }
    }
    flush();
    paragraphStart += paragraph.length + 1;
  }
  return { text, segments };
}

// Tìm đoạn bắt đầu đúng tại (hoặc chứa) vị trí ký tự đã lưu.
export function segmentIndexAtChar(segments, charOffset) {
  if (!Array.isArray(segments) || !segments.length) return 0;
  const pos = Math.max(0, Number(charOffset) || 0);
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].end > pos) return i;
  }
  return segments.length - 1;
}
