#!/usr/bin/env python3
"""Worker giữ sẵn mô hình VieNeu-TTS trong bộ nhớ, giao tiếp với Node qua JSONL.

Giao thức:
  - Khi khởi động xong, in 1 dòng JSON: {"ready": true}
  - Yêu cầu thường (một file WAV):
      {"id": 1, "text": "...", "voice": "Mai Anh", "outPath": "/tmp/out.wav"}
      Trả lời: {"id": 1, "ok": true} hoặc {"id": 1, "ok": false, "error": "..."}
  - Yêu cầu phát dần theo từng đoạn câu (cùng cách chia câu và khoảng nghỉ của
    VieNeu-TTS, nên chất lượng tương đương đọc cả bài):
      {"id": 2, "mode": "stream", "text": "...", "voice": "Mai Anh",
       "outDir": "/tmp/dir", "maxChars": 120}
      Trả lời lần lượt:
        {"id": 2, "type": "start", "total": 5}
        {"id": 2, "type": "chunk", "index": 0, "total": 5, "outPath": "..."}
        ...
        {"id": 2, "type": "done", "ok": true}
      Gửi SIGUSR1 để yêu cầu dừng sau đoạn đang đọc (dùng khi người dùng bấm Dừng).
"""

import contextlib
import json
import os
import signal
import sys
import traceback

CANCEL = {"flag": False}


def _on_cancel(_signum, _frame):
    CANCEL["flag"] = True


if hasattr(signal, "SIGUSR1"):
    signal.signal(signal.SIGUSR1, _on_cancel)


def write_protocol(protocol, obj):
    protocol.write(json.dumps(obj, ensure_ascii=False) + "\n")
    protocol.flush()


def stream_vieneu(engine, protocol, req_id, text, voice, out_dir, max_chars, cancel_file=None):
    """Đọc văn bản thành từng đoạn WAV, giữ nguyên cách chia câu/khoảng nghỉ của VieNeu."""
    import numpy as np
    from vieneu._v3_turbo_engine.rep_history import DEFAULT_REP_WINDOW
    from vieneu_utils.core_utils import gaps_to_silence, pause_pad_samples
    from vieneu_utils.phonemize_text import normalize_to_chunks_v3_with_gaps

    CANCEL["flag"] = False
    chunks, gaps = normalize_to_chunks_v3_with_gaps(text, max_chars=max_chars)
    if not chunks:
        raise ValueError("không có chữ để đọc")

    write_protocol(protocol, {"id": req_id, "type": "start", "total": len(chunks)})
    os.makedirs(out_dir, exist_ok=True)

    with contextlib.redirect_stdout(sys.stderr):
        speaker_emb, ref_codes = engine._resolve_ref(voice, None, True, True)
    sampling = dict(
        temperature=0.8,
        top_k=25,
        top_p=0.95,
        max_new_frames=300,
        repetition_penalty=1.2,
        repetition_window=DEFAULT_REP_WINDOW,
    )
    silences = gaps_to_silence(gaps)
    prev_raw = None

    for index, chunk in enumerate(chunks):
        if CANCEL["flag"] or (cancel_file and os.path.exists(cancel_file)):
            write_protocol(protocol, {"id": req_id, "type": "done", "ok": True, "cancelled": True})
            return
        with contextlib.redirect_stdout(sys.stderr):
            raw = engine._infer_chunks([chunk], speaker_emb, ref_codes, True, 1, sampling)[0]
            out_wav = raw
            if prev_raw is not None:
                pause_s = silences[index - 1] if index - 1 < len(silences) else 0.0
                pad = pause_pad_samples(prev_raw, raw, engine.sample_rate, pause_s)
                if pad > 0:
                    out_wav = np.concatenate(
                        [np.zeros(pad, dtype=np.float32), raw]
                    )
            else:
                out_wav = raw.copy()
            out_wav = engine._apply_watermark(out_wav)
            out_path = os.path.join(out_dir, f"vw-{req_id}-{index}.wav")
            engine.save(out_wav, out_path)
        prev_raw = raw
        write_protocol(
            protocol,
            {
                "id": req_id,
                "type": "chunk",
                "index": index,
                "total": len(chunks),
                "outPath": out_path,
                "text": chunk,
            },
        )

    write_protocol(protocol, {"id": req_id, "type": "done", "ok": True})


def main() -> int:
    protocol = sys.stdout
    # Chuyển mọi log/thông báo của thư viện sang stderr để stdout chỉ có JSON
    sys.stdout = sys.stderr
    with contextlib.redirect_stdout(sys.stderr):
        from vieneu import Vieneu

        def load_engine(config):
            if config == "nano":
                return Vieneu(mode="v3nano")
            return Vieneu(mode="v3turbo", backend="onnx", precision=config)

        try:
            current_config = os.environ.get("VOXLENS_VIENEU_CONFIG", "nano")
            if current_config not in {"fp32", "int8", "nano"}:
                current_config = "nano"
            engine = load_engine(current_config)
        except Exception as exc:  # noqa: BLE001
            write_protocol(protocol, {"fatal": f"{type(exc).__name__}: {exc}"})
            return 1

    write_protocol(protocol, {"ready": True})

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
            if not text:
                raise ValueError("thiếu text")

            requested_config = req.get("config", current_config)
            if requested_config not in {"fp32", "int8", "nano"}:
                requested_config = current_config
            if requested_config != current_config:
                with contextlib.redirect_stdout(sys.stderr):
                    engine = load_engine(requested_config)
                current_config = requested_config

            if req.get("mode") == "stream":
                out_dir = req.get("outDir")
                if not out_dir:
                    raise ValueError("thiếu outDir")
                max_chars = int(req.get("maxChars") or 120)
                max_chars = max(40, min(256, max_chars))
                stream_vieneu(
                    engine,
                    protocol,
                    req_id,
                    text,
                    voice,
                    out_dir,
                    max_chars,
                    cancel_file=req.get("cancelFile"),
                )
                continue

            out_path = req.get("outPath")
            if not out_path:
                raise ValueError("thiếu outPath")
            with contextlib.redirect_stdout(sys.stderr):
                audio = engine.infer(text, voice=voice)
                engine.save(audio, out_path)
            write_protocol(protocol, {"id": req_id, "ok": True})
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc(file=sys.stderr)
            sys.stderr.flush()
            try:
                if isinstance(locals().get("req"), dict) and req.get("mode") == "stream":
                    write_protocol(
                        protocol,
                        {
                            "id": req_id,
                            "type": "error",
                            "error": f"{type(exc).__name__}: {exc}",
                        },
                    )
                else:
                    write_protocol(
                        protocol,
                        {
                            "id": req_id,
                            "ok": False,
                            "error": f"{type(exc).__name__}: {exc}",
                        },
                    )
            except Exception:  # noqa: BLE001
                break
    return 0


if __name__ == "__main__":
    sys.exit(main())
