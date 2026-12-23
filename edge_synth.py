#!/usr/bin/env python3
"""Tạo MP3 bằng giọng Microsoft Edge, không tự retry để server tự quyết định fallback.

Cách dùng: edge_synth.py <voice> <rate> <text_file> <out_file>
"""

import asyncio
import os
import sys

import edge_tts


async def main() -> int:
    if len(sys.argv) != 5:
        print("usage: edge_synth.py <voice> <rate> <text_file> <out_file>", file=sys.stderr)
        return 2

    voice, rate, text_path, out_path = sys.argv[1:5]
    with open(text_path, "r", encoding="utf-8") as f:
        text = f.read().strip()
    if not text:
        print("EmptyText: không có chữ để đọc", file=sys.stderr)
        return 2

    try:
        communicate = edge_tts.Communicate(
            text,
            voice,
            rate=rate,
            max_retries=0,
        )
        await communicate.save(out_path)
    except Exception as exc:  # noqa: BLE001
        print(f"{type(exc).__name__}: {exc}", file=sys.stderr)
        try:
            if os.path.exists(out_path):
                os.remove(out_path)
        except OSError:
            pass
        return 1

    if not os.path.exists(out_path) or os.path.getsize(out_path) == 0:
        print("NoAudio: Edge TTS không trả về audio", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
