#!/usr/bin/env python3
"""OCR tiếng Việt: RapidOCR phát hiện dòng + VietOCR (vgg_transformer) nhận dạng.

Cách dùng:
  - Một lần:  ocr_vietocr.py <ảnh_vào>   (in JSON {"text": "...", "lines": [...]} ra stdout)
  - Worker:   ocr_vietocr.py --worker    (giữ model trong RAM, nhận yêu cầu JSONL qua stdin)
      {"id": 1, "image": "/tmp/a.png"} -> {"id": 1, "ok": true, "text": "...", "lines": [...]}

Vì sao chọn cấu hình này (đã đo trên ảnh đề thi/ảnh chụp thật):
- VietOCR vgg_transformer nhận dấu tiếng Việt tốt hơn hẳn Tesseract và bản seq2seq/ONNX.
- Dòng quá dài bị nén về width 512 nên dễ bịa thêm chữ ở hai đầu; đệm viền đen 4-8px
  cho các dòng rộng loại bỏ gần hết lỗi này mà không làm giảm chất lượng dòng ngắn.
- Các dòng cùng độ rộng sau khi resize được nhận dạng theo lô (batch) để nhanh hơn
  ~1.4x trên CPU mà kết quả vẫn giống hệt nhận dạng từng dòng.
- Tiền xử lý ảnh (đảo nền tối, tăng tương phản, phóng to ảnh nhỏ) chạy ngay trong
  tiến trình OCR, không cần gọi thêm một tiến trình Python riêng.
"""

import argparse
import contextlib
import json
import math
import os
import re
import statistics
import sys
import time
from collections import defaultdict

import cv2
import numpy as np
from PIL import Image, ImageOps
from rapidocr import RapidOCR
from vietocr.tool.config import Cfg
from vietocr.tool.predictor import Predictor

ROOT = os.path.dirname(os.path.abspath(__file__))
DEFAULT_CONFIG = os.path.join(ROOT, "config", "vietocr_vgg_transformer.yml")
DEFAULT_WEIGHTS = os.path.join(ROOT, "models", "vietocr", "vgg_transformer.pth")

# Dòng dài/rộng dễ sinh chữ ảo ở hai đầu; đệm thêm viền đen giúp model đọc sạch.
PAD_MIN_WIDTH = 500
PAD_MIN_ASPECT = 10.5
PAD_PX_WIDE = 8
PAD_PX_EXTRAWIDE = 4
BATCH_SIZE = 8


def _open_pil(path: str) -> Image.Image:
    im = Image.open(path)
    im = ImageOps.exif_transpose(im)
    if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
        rgba = im.convert("RGBA")
        bg = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        im = Image.alpha_composite(bg, rgba)
        if im.mode != "RGB":
            im = im.convert("RGB")
    return im


def load_image(path: str) -> np.ndarray:
    """Đọc ảnh gốc thành RGB numpy (dùng khi tiền xử lý lỗi hoặc bị tắt)."""
    im = _open_pil(path)
    if im.mode != "RGB":
        im = im.convert("RGB")
    return np.array(im)


def preprocess_image(path: str) -> np.ndarray:
    """Giống ocr_preprocess.py: nền tối -> đảo màu, tăng tương phản, phóng to/thu nhỏ.

    Trả về numpy RGB tương đương với việc lưu PNG xám rồi mở lại thành RGB.
    """
    im = _open_pil(path)
    if im.mode != "L":
        im = im.convert("RGB")
    g = ImageOps.grayscale(im)

    hist = g.histogram()
    total = sum(hist) or 1
    mean = sum(i * c for i, c in enumerate(hist)) / total
    if mean < 128:
        g = ImageOps.invert(g)

    g = ImageOps.autocontrast(g, cutoff=1)

    w, h = g.size
    if max(w, h) < 1600:
        scale = min(3.0, 1600 / max(w, h))
        if scale > 1.05:
            g = g.resize((round(w * scale), round(h * scale)), Image.LANCZOS)
    elif max(w, h) > 4000:
        scale = 3200 / max(w, h)
        g = g.resize((round(w * scale), round(h * scale)), Image.LANCZOS)

    return np.array(g.convert("RGB"))


def crop_quad(img_rgb: np.ndarray, box: np.ndarray) -> np.ndarray:
    """Cắt thẳng dòng chữ theo polygon 4 điểm của bộ phát hiện."""
    pts = np.array(box, dtype=np.float32)
    s = pts.sum(axis=1)
    d = np.diff(pts, axis=1).ravel()
    tl = pts[np.argmin(s)]
    br = pts[np.argmax(s)]
    tr = pts[np.argmin(d)]
    bl = pts[np.argmax(d)]
    src = np.array([tl, tr, br, bl], dtype=np.float32)
    w = int(max(np.linalg.norm(tr - tl), np.linalg.norm(br - bl)))
    h = int(max(np.linalg.norm(bl - tl), np.linalg.norm(br - tr)))
    w = max(w, 2)
    h = max(h, 2)
    dst = np.array([[0, 0], [w, 0], [w, h], [0, h]], dtype=np.float32)
    m = cv2.getPerspectiveTransform(src, dst)
    return cv2.warpPerspective(
        img_rgb, m, (w, h), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE
    )


def build_engine(weights: str, config_path: str):
    try:
        import torch

        threads = int(os.environ.get("VIETOCR_THREADS", "6"))
        torch.set_num_threads(max(1, min(threads, os.cpu_count() or threads)))
    except Exception:  # noqa: BLE001
        pass

    cfg = Cfg.load_config_from_file(config_path)
    cfg["weights"] = weights
    cfg["device"] = "cpu"
    cfg["cnn"]["pretrained"] = False  # checkpoint đã có đủ trọng số VGG, không tải ImageNet
    cfg["predictor"]["beamsearch"] = False  # beamsearch chậm hơn ~3x và kém chính xác hơn trên ảnh thật
    recognizer = Predictor(cfg)
    detector = RapidOCR(
        params={"Global.use_rec": False, "Global.use_cls": False, "Global.log_level": "error"}
    )
    return detector, recognizer


def _processed_width(im: Image.Image, recognizer) -> int:
    """Độ rộng sau resize của VietOCR; dùng để gom các dòng cùng kích thước vào 1 batch."""
    dataset = recognizer.config["dataset"]
    height = dataset["image_height"]
    min_w = dataset["image_min_width"]
    max_w = dataset["image_max_width"]
    w, h = im.size
    new_w = int(height * float(w) / float(h))
    new_w = math.ceil(new_w / 10) * 10
    return max(min_w, min(max_w, new_w))


def recognize_lines(images: list[Image.Image], recognizer) -> list[str]:
    """Nhận dạng theo lô các dòng có cùng độ rộng; kết quả giống hệt chạy từng dòng."""
    use_batch = os.environ.get("VIETOCR_BATCH", "1") != "0"
    texts: list[str] = [""] * len(images)
    if not use_batch:
        return [recognizer.predict(im).strip() for im in images]

    groups: dict[int, list[tuple[int, Image.Image]]] = defaultdict(list)
    for idx, im in enumerate(images):
        groups[_processed_width(im, recognizer)].append((idx, im))

    for entries in groups.values():
        if len(entries) == 1:
            idx, im = entries[0]
            texts[idx] = recognizer.predict(im).strip()
            continue
        for start in range(0, len(entries), BATCH_SIZE):
            part = entries[start : start + BATCH_SIZE]
            outs = recognizer.predict_batch([im for _, im in part])
            for (idx, _), text in zip(part, outs):
                texts[idx] = text.strip()
    return texts


# --- Dựng lại bố cục văn bản từ các dòng OCR ---
# OCR trả về từng dòng vật lý (mỗi dòng xuống hàng là một mục riêng). Nếu đưa
# thẳng các dòng đó cho TTS, mỗi dòng bị coi là một đoạn văn và bị chèn nghỉ dài,
# giọng đọc ngắt vụn. Phần dưới gộp các dòng cùng đoạn (dựa trên toạ độ), tách
# tiêu đề/đầu mục/đoạn văn và đẩy chú thích/hình vẽ sang sau cùng để giữ nhịp đọc
# tự nhiên mà không sửa nội dung chữ đã nhận dạng.

BULLET_RE = re.compile(r"^(?:[-–—•*▪●○]\s+)")
SECTION_RE = re.compile(
    r"^(?:\d+[.)]\s+|[IVXL]+[.)]\s+|[a-zđ][)]\s+|[a-zđ]{2,4}\)\s+)", re.I
)
CAPTION_RE = re.compile(r"^Hình\s+\d+", re.I)


def _median(values, default=0.0):
    return statistics.median(values) if values else default


def _is_caps_line(text: str) -> bool:
    letters = [c for c in text if c.isalpha()]
    if len(letters) < 8:
        return False
    return sum(1 for c in letters if c.isupper()) / len(letters) >= 0.85


def _join_fragments(a: str, b: str) -> str:
    """Nối hai mảnh chữ; ghép từ bị ngắt dòng bằng dấu gạch nối."""
    a = a.rstrip()
    b = b.lstrip()
    if not a:
        return b
    if not b:
        return a
    if a.endswith("-") and re.match(r"^[a-zà-ỹ]", b):
        return a[:-1] + b
    return a + " " + b


def _merge_row_fragments(lines: list[dict], med_h: float) -> list[dict]:
    """Gộp các mảnh chữ cùng một dòng (chồng lấn dọc và sát nhau ngang)."""
    items = sorted(
        (dict(line, text=line["text"].strip()) for line in lines if line["text"].strip()),
        key=lambda line: ((line["y0"] + line["y1"]) / 2, line["x0"]),
    )
    max_gap = max(0.9 * med_h, 8.0)
    cells: list[dict] = []
    for item in items:
        h = item["y1"] - item["y0"]
        cy = (item["y0"] + item["y1"]) / 2
        best = None
        best_dist = 1e9
        for cell in cells[-12:]:
            ch = cell["y1"] - cell["y0"]
            overlap = min(item["y1"], cell["y1"]) - max(item["y0"], cell["y0"])
            if overlap <= 0.55 * min(h, ch):
                continue
            hgap = max(item["x0"] - cell["x1"], cell["x0"] - item["x1"])
            if hgap > max_gap:
                continue
            dist = abs(cy - (cell["y0"] + cell["y1"]) / 2)
            if dist < best_dist:
                best = cell
                best_dist = dist
        if best is None:
            cells.append(dict(item))
            continue
        left, right = sorted(
            [(best["x0"], best["text"]), (item["x0"], item["text"])], key=lambda pair: pair[0]
        )
        best["text"] = _join_fragments(left[1], right[1])
        best["x0"] = min(best["x0"], item["x0"])
        best["x1"] = max(best["x1"], item["x1"])
        best["y0"] = min(best["y0"], item["y0"])
        best["y1"] = max(best["y1"], item["y1"])
    return cells


def _largest_gap(cells: list[dict], axis: str):
    intervals = sorted(
        ((c["x0"], c["x1"]) if axis == "x" else (c["y0"], c["y1"])) for c in cells
    )
    merged: list[list[float]] = []
    for a, b in intervals:
        if not merged or a > merged[-1][1]:
            merged.append([a, b])
        else:
            merged[-1][1] = max(merged[-1][1], b)
    gaps = [
        (merged[i][0] - merged[i - 1][1], merged[i - 1][1], merged[i][0])
        for i in range(1, len(merged))
    ]
    return max(gaps, default=None)


def _split_columns(cells: list[dict], min_x_gap: float, min_y_gap: float) -> list[list[dict]]:
    """Tách vùng chữ phụ (cột phải, hình vẽ, chú thích) thành các khối theo khoảng trống."""
    out: list[list[dict]] = []
    stack = [cells]
    while stack:
        group = stack.pop()
        if len(group) <= 1:
            out.append(group)
            continue
        gx = _largest_gap(group, "x")
        gy = _largest_gap(group, "y")
        candidates = []
        if gx and gx[0] >= min_x_gap:
            candidates.append((gx[0], "x", gx))
        if gy and gy[0] >= min_y_gap:
            candidates.append((gy[0], "y", gy))
        if not candidates:
            out.append(group)
            continue
        candidates.sort(key=lambda t: (t[0], 1 if t[1] == "x" else 0), reverse=True)
        _, axis, (_, lo, hi) = candidates[0]
        mid = (lo + hi) / 2
        if axis == "x":
            first = [c for c in group if (c["x0"] + c["x1"]) / 2 < mid]
            second = [c for c in group if (c["x0"] + c["x1"]) / 2 >= mid]
        else:
            first = [c for c in group if (c["y0"] + c["y1"]) / 2 < mid]
            second = [c for c in group if (c["y0"] + c["y1"]) / 2 >= mid]
        if not first or not second:
            out.append(group)
            continue
        # Ngăn xếp LIFO: đẩy cột phải trước để cột trái được xử lý trước.
        stack.append(second)
        stack.append(first)
    # stack LIFO ở trên đảo thứ tự nhóm đầu tiên; sắp xếp theo vị trí đọc
    out.sort(key=lambda g: (min(c["y0"] for c in g), min(c["x0"] for c in g)))
    return out


def _join_cells(cells: list[dict]) -> str:
    out = ""
    for cell in cells:
        out = _join_fragments(out, cell["text"].strip())
    return re.sub(r"[ \t]+", " ", out).strip()


def _group_paragraphs(cells: list[dict], med_h: float) -> list[str]:
    """Gộp các dòng trong một cột thành đoạn; tách đoạn theo thụt lề, khoảng cách, đầu mục."""
    if not cells:
        return []
    cells = sorted(cells, key=lambda c: ((c["y0"] + c["y1"]) / 2, c["x0"]))
    x0s = [c["x0"] for c in cells]
    body_left = _median(x0s, cells[0]["x0"])
    right = max(c["x1"] for c in cells)
    left = min(x0s)
    blocks: list[str] = []
    cur: list[dict] = []
    cur_caps = False
    prev = None

    for original in cells:
        text = original["text"].strip()
        if not text:
            continue
        cell = dict(original, text=text)
        caps = _is_caps_line(text)
        new_block = False
        is_bullet = bool(BULLET_RE.match(text))
        is_section = bool(SECTION_RE.match(text)) and not is_bullet
        is_caption = bool(CAPTION_RE.match(text))
        if prev is not None:
            gap = cell["y0"] - prev["y1"]
            if is_bullet:
                outdented = cell["x0"] < body_left - 0.35 * med_h
                prev_ends = prev["text"].rstrip().endswith((".", "!", "?", ":", ";", "…"))
                if outdented or prev_ends or gap > 0.18 * med_h:
                    new_block = True
                else:
                    # Gạch đầu dòng lạc giữa câu do OCR bắt nhầm nét gạch -> nối tiếp
                    cell["text"] = BULLET_RE.sub("", text, count=1)
                    text = cell["text"]
                    is_bullet = False
            if is_section or is_caption:
                new_block = True
            if caps and cur_caps:
                new_block = False
            elif gap > 0.22 * med_h:
                new_block = True
            if not (caps and cur_caps):
                cur_center = (cell["x0"] + cell["x1"]) / 2
                prev_center = (prev["x0"] + prev["x1"]) / 2
                if cell["x0"] > body_left + 0.45 * med_h and abs(cur_center - prev_center) > 0.35 * med_h:
                    new_block = True
            if cur_caps and not caps:
                new_block = True
            if (
                prev["text"].rstrip().endswith((".", "!", "?", "…"))
                and prev["x1"] < right - 0.18 * (right - left)
                and not cur_caps
                and cell["x0"] > body_left + 0.15 * med_h
            ):
                new_block = True
        if new_block and cur:
            blocks.append(_join_cells(cur))
            cur = []
        cur.append(cell)
        cur_caps = caps
        prev = cell
    if cur:
        blocks.append(_join_cells(cur))
    return [block for block in blocks if block.strip()]


def reconstruct_layout(lines: list[dict], width: int, height: int) -> str:
    """Dựng lại đoạn văn từ danh sách dòng OCR có toạ độ (x0, x1, y0, y1)."""
    items = []
    for line in lines:
        text = (line.get("text") or "").strip()
        if not text:
            continue
        x0 = float(line["x0"])
        x1 = float(line["x1"])
        y0 = float(line["y0"])
        y1 = float(line["y1"])
        if max(x1, y1) <= 1.5:  # toạ độ chuẩn hoá (dùng cho kiểm thử)
            x0 *= width
            x1 *= width
            y0 *= height
            y1 *= height
        if re.fullmatch(r"\d{1,3}", text) and (y0 > 0.92 * height or y1 < 0.05 * height):
            continue  # số trang
        items.append({"text": text, "x0": x0, "x1": x1, "y0": y0, "y1": y1})
    if not items:
        return ""

    med_h = _median([it["y1"] - it["y0"] for it in items], 20.0)
    cells = _merge_row_fragments(items, med_h)
    body_left = _median([c["x0"] for c in cells], cells[0]["x0"])
    side_threshold = body_left + 0.30 * width
    main = [c for c in cells if c["x0"] <= side_threshold]
    side = [c for c in cells if c["x0"] > side_threshold]

    paragraphs: list[str] = []
    if main:
        paragraphs.extend(_group_paragraphs(main, med_h))
    if side:
        blocks = _split_columns(
            side, min_x_gap=max(0.6 * med_h, 10.0), min_y_gap=max(0.25 * med_h, 6.0)
        )
        for block in blocks:
            paragraphs.extend(_group_paragraphs(block, med_h))
    return "\n\n".join(paragraphs)


def ocr_image_array(img: np.ndarray, detector, recognizer) -> list[dict]:
    """Nhận dạng ảnh, trả danh sách dòng kèm khung toạ độ (pixel)."""
    res = detector(img)
    if res.boxes is None:
        return []

    candidates = []
    for box in res.boxes:
        pts = np.array(box, dtype=np.float32)
        x0, y0 = pts.min(axis=0)
        x1, y1 = pts.max(axis=0)
        cy = float(pts[:, 1].mean())
        cx = float(pts[:, 0].mean())
        w, h = x1 - x0, y1 - y0
        if w < 6 or h < 5:
            continue

        crop = crop_quad(img, pts)
        ch, cw = crop.shape[:2]
        if cw >= PAD_MIN_WIDTH and cw / max(ch, 1) >= PAD_MIN_ASPECT:
            pad = PAD_PX_EXTRAWIDE if cw >= 1100 else PAD_PX_WIDE
            crop = cv2.copyMakeBorder(
                crop, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=(0, 0, 0)
            )
        candidates.append(
            {
                "cy": cy,
                "cx": cx,
                "x0": float(x0),
                "x1": float(x1),
                "y0": float(y0),
                "y1": float(y1),
                "image": Image.fromarray(crop),
            }
        )

    # Đọc theo thứ tự trên -> dưới, trái -> phải (làm tròn nhẹ theo tâm dòng)
    candidates.sort(key=lambda it: (round(it["cy"] / 14), it["cx"]))
    images = [it["image"] for it in candidates]
    texts = recognize_lines(images, recognizer)
    lines = []
    for candidate, text in zip(candidates, texts):
        text = text.strip()
        if not text:
            continue
        lines.append(
            {
                "text": text,
                "x0": candidate["x0"],
                "x1": candidate["x1"],
                "y0": candidate["y0"],
                "y1": candidate["y1"],
            }
        )
    return lines


def recognize_image(
    path: str, detector, recognizer, preprocess: bool = True
) -> tuple[str, list[dict]]:
    img = None
    if preprocess:
        try:
            img = preprocess_image(path)
        except Exception:  # noqa: BLE001
            img = None
    if img is None:
        img = load_image(path)
    lines = ocr_image_array(img, detector, recognizer)
    text = reconstruct_layout(lines, img.shape[1], img.shape[0])
    return text, lines


def ocr_image(path: str, detector, recognizer, preprocess: bool = True) -> list[str]:
    _, lines = recognize_image(path, detector, recognizer, preprocess=preprocess)
    return [line["text"] for line in lines]


# Giữ tên cũ cho tương thích
def ocr_image_lines(path: str, detector, recognizer) -> list[str]:
    return ocr_image(path, detector, recognizer)


def run_worker(weights: str, config_path: str) -> int:
    protocol = sys.stdout
    # Mọi log/thông báo của thư viện đi stderr; stdout chỉ dành cho JSONL giao thức.
    sys.stdout = sys.stderr

    def write(obj) -> None:
        protocol.write(json.dumps(obj, ensure_ascii=False) + "\n")
        protocol.flush()

    with contextlib.redirect_stdout(sys.stderr):
        try:
            detector, recognizer = build_engine(weights, config_path)
        except Exception as exc:  # noqa: BLE001
            write({"fatal": f"{type(exc).__name__}: {exc}"})
            return 1

    write({"ready": True})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            image = req.get("image")
            if not image:
                raise ValueError("thiếu image")
            t0 = time.time()
            text, line_items = recognize_image(
                image, detector, recognizer, preprocess=bool(req.get("preprocess", True))
            )
            lines = [item["text"] for item in line_items]
            write(
                {
                    "id": req_id,
                    "ok": True,
                    "text": text,
                    "lines": lines,
                    "ms": round((time.time() - t0) * 1000),
                }
            )
        except Exception as exc:  # noqa: BLE001
            write({"id": req_id, "ok": False, "error": f"{type(exc).__name__}: {exc}"})
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("image", nargs="?")
    parser.add_argument("--worker", action="store_true")
    parser.add_argument("--no-preprocess", action="store_true")
    parser.add_argument("--weights", default=os.environ.get("VIETOCR_WEIGHTS", DEFAULT_WEIGHTS))
    parser.add_argument("--config", default=os.environ.get("VIETOCR_CONFIG", DEFAULT_CONFIG))
    args = parser.parse_args()

    if not os.path.isfile(args.weights):
        print(
            f"Thiếu model VietOCR: {args.weights}. Chạy ./scripts/download_models.sh trước.",
            file=sys.stderr,
        )
        return 2

    if args.worker:
        return run_worker(args.weights, args.config)

    if not args.image:
        parser.error("thiếu đường dẫn ảnh")

    t0 = time.time()
    try:
        with contextlib.redirect_stdout(sys.stderr):
            detector, recognizer = build_engine(args.weights, args.config)
        text, line_items = recognize_image(
            args.image, detector, recognizer, preprocess=not args.no_preprocess
        )
    except Exception as exc:  # noqa: BLE001
        print(f"OCR lỗi: {exc}", file=sys.stderr)
        return 1

    lines = [item["text"] for item in line_items]
    print(
        f"[ocr_vietocr] {len(lines)} dòng trong {time.time() - t0:.1f}s",
        file=sys.stderr,
    )
    print(json.dumps({"text": text, "lines": lines}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
