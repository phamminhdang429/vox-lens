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


def ocr_image_array(img: np.ndarray, detector, recognizer) -> list[str]:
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
        candidates.append({"cy": cy, "cx": cx, "image": Image.fromarray(crop)})

    # Đọc theo thứ tự trên -> dưới, trái -> phải (làm tròn nhẹ theo tâm dòng)
    candidates.sort(key=lambda it: (round(it["cy"] / 14), it["cx"]))
    images = [it["image"] for it in candidates]
    texts = recognize_lines(images, recognizer)
    return [text for text in texts if text]


def ocr_image(path: str, detector, recognizer, preprocess: bool = True) -> list[str]:
    img = None
    if preprocess:
        try:
            img = preprocess_image(path)
        except Exception:  # noqa: BLE001
            img = None
    if img is None:
        img = load_image(path)
    return ocr_image_array(img, detector, recognizer)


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
            lines = ocr_image(
                image, detector, recognizer, preprocess=bool(req.get("preprocess", True))
            )
            text = "\n".join(lines).strip()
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
        lines = ocr_image(
            args.image, detector, recognizer, preprocess=not args.no_preprocess
        )
    except Exception as exc:  # noqa: BLE001
        print(f"OCR lỗi: {exc}", file=sys.stderr)
        return 1

    text = "\n".join(lines).strip()
    print(
        f"[ocr_vietocr] {len(lines)} dòng trong {time.time() - t0:.1f}s",
        file=sys.stderr,
    )
    print(json.dumps({"text": text, "lines": lines}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
