#!/usr/bin/env python3
"""Worker giữ sẵn mô hình VieNeu-TTS trong bộ nhớ, giao tiếp với Node qua JSONL.

Giao thức:
  - Khi khởi động xong, in 1 dòng JSON: {"ready": true}
  - Mỗi yêu cầu là 1 dòng JSON: {"id": 1, "text": "...", "voice": "Mai Anh", "outPath": "/tmp/out.wav"}
  - Trả lời: {"id": 1, "ok": true} hoặc {"id": 1, "ok": false, "error": "..."}
"""

import contextlib
import json
import sys
import traceback


def main() -> int:
    protocol = sys.stdout
    # Chuyển mọi log/thông báo của thư viện sang stderr để stdout chỉ có JSON
    with contextlib.redirect_stdout(sys.stderr):
        from vieneu import Vieneu

        try:
            engine = Vieneu()
        except Exception as exc:  # noqa: BLE001
            protocol.write(json.dumps({"fatal": f"{type(exc).__name__}: {exc}"}) + "\n")
            protocol.flush()
            return 1

    protocol.write(json.dumps({"ready": True}) + "\n")
    protocol.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            text = str(req.get("text", "")).strip()
            voice = req.get("voice")
            out_path = req.get("outPath")
            if not text or not out_path:
                raise ValueError("thiếu text hoặc outPath")

            with contextlib.redirect_stdout(sys.stderr):
                audio = engine.infer(text, voice=voice)
                engine.save(audio, out_path)

            protocol.write(json.dumps({"id": req_id, "ok": True}) + "\n")
            protocol.flush()
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc(file=sys.stderr)
            sys.stderr.flush()
            try:
                protocol.write(
                    json.dumps(
                        {"id": req_id, "ok": False, "error": f"{type(exc).__name__}: {exc}"}
                    )
                    + "\n"
                )
                protocol.flush()
            except Exception:  # noqa: BLE001
                break
    return 0


if __name__ == "__main__":
    sys.exit(main())
