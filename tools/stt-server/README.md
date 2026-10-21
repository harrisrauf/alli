# Local speech endpoint (moondream/parakeet-redux)

A ~150-line stdlib server that exposes `moondream/parakeet-redux` through an
OpenAI-compatible `/v1/audio/transcriptions` endpoint, so Alli's microphone can
transcribe locally. Nothing about the recording leaves this machine.

This is **not required to run Alli**, it is the zero-config local option for
voice input. Any OpenAI-compatible STT endpoint works instead (Settings →
Advanced → Voice input).

## Setup

```powershell
pip install moondream        # the Photon runtime; the model (~178 MB) downloads on first run
python server.py             # auto device: CUDA, then Apple silicon, then CPU
```

Options: `--port 8765` (default), `--device cpu|cuda|mps`, `--model <id>`.

Recommended: install [ffmpeg](https://ffmpeg.org/) and have it on `PATH`. Alli
records WebM/Opus; `server.py` uses ffmpeg to convert to 16 kHz mono WAV in
memory, which is Parakeet's native input. Without ffmpeg the server still tries
the raw bytes and a short-lived temp file, but some formats are rejected.

## Point Alli at it

Settings → Advanced → **Voice input**:

- **Speech endpoint**: `http://127.0.0.1:8765/v1` (default)
- **Speech model**: `moondream/parakeet-redux` (default)
- **Speech API key**: leave empty for the local server

Then click the mic in the composer, speak, click again, the transcript lands
in the input for review, and is never sent automatically.

## Notes

- The model card: <https://huggingface.co/moondream/parakeet-redux> (CC-BY-4.0;
  1.58-bit Parakeet TDT, 113× real-time on eight CPU cores).
- **This folder is development-only**: `tools/` is not bundled with the app and
  the F5 "never spawn processes" boundary check intentionally does not scan it.
- This server binds to `127.0.0.1` only and has no authentication, it is a
  local convenience, not a public service.
- The app sends recordings as memory-only bytes; if the byte path is rejected
  by the runtime, `server.py` writes a short-lived temp file and deletes it
  immediately (the app itself never writes audio to disk).
