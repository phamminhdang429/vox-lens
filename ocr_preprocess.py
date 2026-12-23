#!/usr/bin/env python3
"""Tiền xử lý ảnh trước khi OCR: nền tối -> đảo màu, tăng tương phản, phóng to ảnh nhỏ.

Cách dùng: ocr_preprocess.py <ảnh_vào> <ảnh_ra.png>
"""

import sys

from PIL import Image, ImageOps


def preprocess(src: str, dst: str) -> None:
    im = Image.open(src)
    im = ImageOps.exif_transpose(im)

    # Ảnh có kênh trong suốt -> ghép nền trắng
    if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
        rgba = im.convert("RGBA")
        bg = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        im = Image.alpha_composite(bg, rgba).convert("RGB")
    elif im.mode != "L":
        im = im.convert("RGB")

    g = ImageOps.grayscale(im)

    # Ảnh nền tối (dark mode) -> đảo thành chữ đen nền trắng để Tesseract đọc tốt hơn
    hist = g.histogram()
    total = sum(hist) or 1
    mean = sum(i * c for i, c in enumerate(hist)) / total
    if mean < 128:
        g = ImageOps.invert(g)

    g = ImageOps.autocontrast(g, cutoff=1)

    w, h = g.size
    # Phóng to ảnh nhỏ để chữ đạt kích thước tốt cho OCR
    if max(w, h) < 1600:
        scale = min(3.0, 1600 / max(w, h))
        if scale > 1.05:
            g = g.resize((round(w * scale), round(h * scale)), Image.LANCZOS)
    # Giới hạn ảnh quá lớn để tránh OCR chậm
    elif max(w, h) > 4000:
        scale = 3200 / max(w, h)
        g = g.resize((round(w * scale), round(h * scale)), Image.LANCZOS)

    # Không làm nét mạnh: thử nghiệm cho thấy sharpen làm Tesseract nhầm dấu tiếng Việt nhiều hơn
    g.save(dst, "PNG")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        print("usage: ocr_preprocess.py <input> <output.png>", file=sys.stderr)
        sys.exit(2)
    preprocess(sys.argv[1], sys.argv[2])
