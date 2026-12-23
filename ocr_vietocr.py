#!/usr/bin/env python3
"""OCR tiếng Việt: RapidOCR phát hiện dòng + VietOCR (vgg_transformer) nhận dạng.

Cách dùng: ocr_vietocr.py <ảnh_vào>   (in JSON {"text": "...", "lines": [...]} ra stdout)

Vì sao chọn cấu hình này (đã đo trên ảnh đề thi/ảnh chụp thật):
- VietOCR vgg_transformer nhận dấu tiếng Việt tốt hơn hẳn Tesseract và bản seq2seq/ONNX.
- Dòng quá dài bị nén về width 512 nên dễ bịa thêm chữ ở hai đầu; đệm viền đen 8px
  cho các dòng rộng >= 500px loại bỏ gần hết lỗi này mà không làm giảm chất lượng dòng ngắn.
"""

import argparse
import json
import os
import sys
import time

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


def load_image(path: str) -> np.ndarray:
    im = Image.open(path)
    im = ImageOps.exif_transpose(im)
    if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
        rgba = im.convert("RGBA")
        bg = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        im = Image.alpha_composite(bg, rgba).convert("RGB")
    elif im.mode != "RGB":
        im = im.convert("RGB")
    return np.array(im)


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


def ocr_image(path: str, detector, recognizer) -> list[str]:
    img = load_image(path)
    res = detector(img)
    if res.boxes is None:
        return []

    lines = []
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
        text = recognizer.predict(Image.fromarray(crop)).strip()
        if text:
            lines.append({"cy": cy, "cx": cx, "text": text})

    # Đọc theo thứ tự trên -> dưới, trái -> phải (làm tròn nhẹ theo tâm dòng)
    lines.sort(key=lambda it: (round(it["cy"] / 14), it["cx"]))
    return [it["text"] for it in lines]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("image")
    parser.add_argument("--weights", default=os.environ.get("VIETOCR_WEIGHTS", DEFAULT_WEIGHTS))
    parser.add_argument("--config", default=os.environ.get("VIETOCR_CONFIG", DEFAULT_CONFIG))
    args = parser.parse_args()

    if not os.path.isfile(args.weights):
        print(
            f"Thiếu model VietOCR: {args.weights}. Chạy ./scripts/download_models.sh trước.",
            file=sys.stderr,
        )
        return 2

    t0 = time.time()
    try:
        detector, recognizer = build_engine(args.weights, args.config)
        lines = ocr_image(args.image, detector, recognizer)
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
