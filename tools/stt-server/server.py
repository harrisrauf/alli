#!/usr/bin/env python3
"""OpenAI-compatible speech endpoint for moondream/parakeet-redux (local).

Alli's voice input records a clip and POSTs it to
`{base}/audio/transcriptions` (multipart: file + model). This tiny server runs
the model with Photon (the `moondream` package) and answers OpenAI-style:

    {"text": "..."}

Setup (one time):

    pip install moondream

Run:

    python server.py                    # device auto: CUDA, then Apple, then CPU
    python server.py --device cpu
    python server.py --port 8765
    python server.py --model moondream/parakeet-redux

Then point Alli at it: Settings -> Advanced -> Voice input ->
Speech endpoint `http://127.0.0.1:8765/v1` (leave the model name default).

Only the standard library plus the moondream package is required. If ffmpeg is
on PATH, uploaded webm/opus recordings are converted to 16 kHz mono WAV in
memory before transcription; otherwise the bytes (or a short-lived temp file)
are handed to Photon as-is and some input formats may be rejected -- in that
case install ffmpeg or point Alli at any other OpenAI-compatible STT endpoint.
"""

import argparse
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODEL_NAME = "moondream/parakeet-redux"
ENGINE = None
FFMPEG = shutil.which("ffmpeg")
# Photon's engine is not thread-safe (device state); serialize transcriptions.
TRANSCRIBE_LOCK = threading.Lock()
_warned_model = False


def load_engine(model: str, device: str | None):
    import moondream as md  # lazy: --help works without the package

    kwargs = {"device": device} if device else {}
    try:
        return md.photon(model, **kwargs)
    except NotImplementedError as err:
        # Some x86 CPUs (e.g. an i9-10885H) report only the scalar reference to
        # the kernel loader even though they support AVX2; forcing the kernel
        # is documented for exactly this case. An unsupported name raises.
        if "ternary" not in str(err):
            raise
        from kestrel_kernels.ternary import set_gemm_isa

        set_gemm_isa("avx2")
        print(
            "note: forced the avx2 ternary kernel (auto-detection said scalar)",
            file=sys.stderr,
        )
        return md.photon(model, **kwargs)


def parse_multipart(body: bytes, content_type: str) -> dict[str, bytes]:
    match = re.search(r"boundary=([^;]+)", content_type)
    if not match:
        return {}
    boundary = match.group(1).strip('"').encode()
    fields: dict[str, bytes] = {}
    for part in body.split(b"--" + boundary):
        if b"\r\n\r\n" not in part:
            continue
        head, payload = part.split(b"\r\n\r\n", 1)
        # Strip exactly the delimiter's trailing CRLF: rstrip() would eat real
        # payload bytes that happen to end in 0x0D/0x0A/0x2D.
        if payload.endswith(b"\r\n"):
            payload = payload[:-2]
        name_match = re.search(rb'name="([^"]+)"', head)
        if not name_match:
            continue
        fields[name_match.group(1).decode()] = payload
    return fields


def to_wav(audio: bytes) -> bytes | None:
    """Converts any ffmpeg-readable input to a 16 kHz mono WAV, in memory.

    ffmpeg writing ``-f wav`` to a pipe emits placeholder chunk sizes, which
    the audio loader rejects ("RIFF length exceeds the encoded audio file");
    decoding to raw s16le and wrapping it in a correct RIFF header here avoids
    that entirely.
    """
    if not FFMPEG:
        return None
    try:
        result = subprocess.run(
            [FFMPEG, "-hide_banner", "-loglevel", "error", "-i", "pipe:0",
             "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"],
            input=audio,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=60,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0 or not result.stdout:
        return None
    pcm = result.stdout
    header = (
        b"RIFF"
        + struct.pack("<I", 36 + len(pcm))
        + b"WAVE"
        + b"fmt "
        + struct.pack("<IHHIIHH", 16, 1, 1, 16000, 32000, 2, 16)
        + b"data"
        + struct.pack("<I", len(pcm))
    )
    return header + pcm


def transcribe_bytes(audio: bytes) -> str:
    # 1) Best path: a 16 kHz mono WAV, which Parakeet natively expects.
    wav = to_wav(audio)
    payload = wav if wav else audio
    with TRANSCRIBE_LOCK:
        try:
            result = ENGINE.transcribe(audio=payload)
        except Exception:
            # 2) Fallback: some runtimes only accept a path. Keep the temp file
            # short-lived and delete it immediately.
            temp_path = None
            try:
                with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as handle:
                    temp_path = handle.name
                    handle.write(payload)
                result = ENGINE.transcribe(audio=temp_path)
            finally:
                if temp_path and os.path.exists(temp_path):
                    os.unlink(temp_path)
    if isinstance(result, dict):
        return str(result.get("text", ""))
    return str(result)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):  # noqa: N802 (stdlib naming)
        if self.path == "/health":
            self._json(200, {"status": "ok", "model": MODEL_NAME})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802
        if not self.path.endswith("/audio/transcriptions"):
            self._json(404, {"error": "not found"})
            return
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length)
        fields = parse_multipart(body, self.headers.get("Content-Type", ""))
        audio = fields.get("file")
        if not audio:
            self._json(400, {"error": "missing multipart 'file' field"})
            return
        global _warned_model
        requested = fields.get("model", b"").decode(errors="ignore").strip()
        if requested and requested != MODEL_NAME and not _warned_model:
            _warned_model = True
            print(
                f"note: client asked for model '{requested}' but this server "
                f"serves '{MODEL_NAME}'",
                file=sys.stderr,
            )
        try:
            text = transcribe_bytes(audio)
        except Exception as err:  # noqa: BLE001 - report, never crash the server
            self._json(500, {"error": f"transcription failed: {err}"})
            return
        self._json(200, {"text": text})

    def _json(self, status: int, payload: dict):
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):  # keep the console quiet
        pass


def main():
    global ENGINE, MODEL_NAME
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", default=MODEL_NAME)
    parser.add_argument("--device", default=None, help="cpu, mps, cuda (default: auto)")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    MODEL_NAME = args.model
    print(f"loading {args.model} ({args.device or 'auto'}) ...", file=sys.stderr)
    ENGINE = load_engine(args.model, args.device)
    print(
        f"ready - http://127.0.0.1:{args.port}/v1/audio/transcriptions"
        + ("" if FFMPEG else " (ffmpeg not found; webm input may be rejected)"),
        file=sys.stderr,
    )
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
