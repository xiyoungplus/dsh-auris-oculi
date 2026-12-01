# Auris Oculi

A DSH plugin that puts a set of **fully local** audio/video tools behind one sidebar entry.
The analysis itself (prosody, OCR, transcription) runs on this machine and is not uploaded.
The only network traffic is downloading a model file once, if you choose Whisper.

## What it does

A person hearing a clip can say a lot: **what was said**, the tone, whether the voice trembles,
whether there is background noise. But those *feelings* cannot be quantified, so they cannot be
compared or checked.

This plugin turns both into checkable output:

- **Semantics**: what each sentence says and the language features it carries (fillers,
  postposed adverbials, emphasis words, mis-starts…), **each backed by the original text** —
  the emotion is left to the reader;
- **Acoustics**: objective numbers (pitch, range, jitter, loudness, speech rate), each
  reproducible and comparable.

| Median F0 152 Hz | Range 11.3 semitones | Jitter 0.38 |
|---|---|---|
| Loudness swing 3.2 dB | 3.3 chars/sec | HNR 4.9 |

27 acoustic numbers, every one reproducible, comparable, and verifiable by others.

**It does not judge emotion**: 7-class classification on real speech reaches only **34.3%**
against a 14.3% chance baseline. That road has already been walked. The plugin reports "what was
said" and "how the voice is produced"; the judgement is left to you.

## Three things to know up front

**1. Semantics gives language features, not emotion verdicts.**

`prosody_analyze({ semantic: true })` uses a text model to tag each sentence with **checkable
language features** (questions, interjections, repetition, mis-starts, emphasis words…), each
backed by the original text. It does not judge emotion, and does not discuss confidence granularity
— the real difficulty is model output stability.

**2. Speaker diarization is unreliable; read `caveats`.**

`speaker_diarize` rests on Resemblyzer embeddings, which lack discrimination on short clips:
same-speaker 0.79 vs different-speaker 0.75 — a gap of 0.04.
`speakerCount: 1` may mean "one person" or "I cannot tell".

**3. Voiceprint compare is reliable, within limits.**

`speaker_compare` is the one dependable tool in this group, provided you give it
**at least 4 seconds** (8 seconds is where it stabilises) and read the
**relative rank** rather than an absolute threshold.

---

## Install

### From npm (recommended)

```bash
npm install -g dsh-auris-oculi
```

Then enable it in DSH (Plugins panel, or add it to the profile's `dsh.profile.bundles`).

### From a local directory (development)

DSH → **Plugins → Add plugin** → pick this directory.

The sidebar entry appears once enabled. There is no build step — edit and refresh.

---

## Requirements

The page footer probes every item on startup and marks what is missing.

### 1. Runtime (required)

| Requirement | Tested | For |
|---|---|---|
| Node.js ≥ 20 | v26.4.0 | DSH runtime, usually bundled |
| ffmpeg / ffprobe | 9.0.2 | frame extraction, clipping, decoding |

**Installing ffmpeg** (any one):

```powershell
winget install Gyan.FFmpeg          # Win10+
choco install ffmpeg                # what this machine uses
# or download from https://www.gyan.dev/ffmpeg/builds/ and add bin/ to PATH
```

Verify: `ffmpeg -version`

> Reopen your terminal after installing so PATH refreshes. The plugin also probes
> `C:\ProgramData\chocolatey\bin` and a few other common locations directly.

### 2. Per feature

#### Python + scientific stack (prosody, all speaker tools)

DSH ships a Python runtime — use that one:

```powershell
$py = "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
& $py -m pip install librosa soundfile scipy numpy
```

~100 MB (pulls in numba, llvmlite, scikit-learn).

Verify: `& $py -c "import librosa, soundfile, scipy, numpy; print('ok')"`

#### Transcription (transcript + the four speech-rate fields)

```powershell
& $py -m pip install sherpa-onnx
```

A **SenseVoice model file** is also needed. Without it transcription is skipped
(`transcriptStatus` becomes `no_model`) and prosody numbers are unaffected.

#### Voiceprint (compare / diarize)

Pick one backend, or install both:

```powershell
# A. Resemblyzer — works once installed, no extra model
& $py -m pip install resemblyzer webrtcvad-wheels

# B. CAM++ — needs sherpa-onnx plus a model file, more accurate
& $py -m pip install sherpa-onnx
```

**⚠️ Install `webrtcvad-wheels`, not `webrtcvad`** — the latter fails to build on Python 3.12+.

**⚠️ Resemblyzer downloads a ~200 MB voice encoder on first run.** It looks stuck; let it finish.

CAM++ model (27 MB) goes into the plugin's `models/` directory:

```text
https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx
```

> `recongition` is the official spelling in that URL, not a typo here.

#### Downloading Bilibili links

```powershell
& $py -m pip install -U yt-dlp
```

`pip` installs it into Python's `Scripts` directory, which is **usually not on PATH**.
The plugin probes `%APPDATA%\Python\Python*\Scripts\` itself, so no PATH edit is needed.

**`yt-dlp` changes often and Bilibili breaks it regularly.** On a download failure,
run `yt-dlp -U` first before suspecting the plugin.

#### Models (semantics + frame-by-frame video watch)

Two routes, pick by machine:

- **DSH model** (`model.provider: "dsh"`): DSH's own model service, works immediately, uses
  account tokens;
- **Local Ollama** (`provider: "ollama"`): free locally, but requires installing Ollama and
  pulling a model (~3 GB).

Any OpenAI-compatible endpoint also works (`provider: "openai"` — LM Studio / vLLM / OneAPI, etc.).

Semantics uses a **text model** and frame understanding a **vision model**; they can be chosen
separately (`dshTextModel` / `dshVisionModel`, falling back to `dshModel` when blank).

### Transcription backend

Two backends, chosen by `audio.transcribeBackend`:

| Backend | Speed | Accuracy | Needs |
|---|---|---|---|
| SenseVoice | fast | occasional homophone slips | sherpa-onnx + model |
| Whisper | ~0.7x realtime on CPU | **clearly better** (names, mixed CN/EN) | openai-whisper + model |

`auto` (default) uses SenseVoice when present, Whisper otherwise.
Set `transcribeBackend: "whisper"` for the most accurate result.
The Whisper model is picked by `audio.whisperModel` (small / medium / large-v3, default medium)
and downloads automatically on first use.

The Whisper model is fetched from the internet the first time (medium is ~1.4 GB), then every
run is offline. To stay fully offline, keep SenseVoice or place the model file yourself.

### 3. Optional

| Requirement | For | Install |
|---|---|---|
| `openpyxl` | reading acoustic parameter spreadsheets | `& $py -m pip install openpyxl` |
| `pyarrow` | reading HuggingFace parquet datasets | `& $py -m pip install pyarrow` |

`Pillow` (used by the frame-sheet builder) normally arrives with librosa.
If you see `No module named PIL`: `& $py -m pip install Pillow`.

### Install everything at once

```powershell
$py = "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
& $py -m pip install librosa soundfile scipy numpy sherpa-onnx resemblyzer webrtcvad-wheels yt-dlp
```

Plus at the system level: `ffmpeg` (required), `Ollama + qwen3.5:4b` (video only).

### What breaks without each

| Missing | Symptom |
|---|---|
| ffmpeg | every audio/video tool errors out |
| librosa | prosody analysis unavailable |
| yt-dlp | local files only; Bilibili links fail |
| model | semantics and video frame watch unavailable |
| SenseVoice model | no `transcript`, speech-rate fields absent |
| speaker backend | the two `speaker_*` tools report "model unavailable" |
| CAM++ model | silently falls back to Resemblyzer |

---

## Session tools

**Eight tools** are registered; any session can call them.

| Tool | Required | Notes |
|---|---|---|
| `toolbox_analyze` | `source` | Frames + sound together (takes Bilibili links directly) |
| `media_clip` | `source` `start` | Cut a segment |
| `prosody_analyze` | `source` | 27 numbers + transcript + change points + semantic features |
| `speaker_compare` | `a` `b` | **Synchronous**; two clips, same person? |
| `speaker_diarize` | `source` | **Unreliable** — read caveats |
| `toolbox_job` | `id` | **Unified job lookup** (one entry for every job kind) |
| `toolbox_cache_clean` | — | Clean intermediates |
| `toolbox_doctor` | — | Environment health check |

Job lookup is unified: `toolbox_job({ id })` infers the job kind from the id,
so you never need to remember which `_status` tool to call.

## Data location

Everything lives under `%USERPROFILE%\.dsh\xiyoungtools\`:

```text
runs/      video analyses (reports, contact sheets)
clips/     clipped segments
prosody/   prosody results
labels/    the label pool (labels.json)
batches/   batch import results
```

---

## Technical notes

### Dual-track pitch tracking

`librosa.pyin` alone has a measured failure mode: on some recordings it returns zero voiced frames while the audio itself is fine. No fmin/fmax combination fixes it, but `librosa.yin` produces sensible results on the same file.

Both are run: pyin first, YIN fills the gaps when coverage drops below 25%.

Measured on the CASIA corpus: 47 of 1200 files had no detectable pitch before the fix, 0 after.

### Three-layer octave correction

1. **Ceiling runaway** — pyin guesses values near fmax on noisy segments; rebuilt from the lower part of the neighbourhood
2. **Whole-utterance octave shift** — when the median exceeds 260 Hz and lowering an octave lands mostly in the plausible human range, shift it back
3. **Isolated octave jumps** — neighbourhood-median consistency check

### Accuracy

Verified against pure tones at 16 kHz:

| Input | Expected | Measured | Error |
|---|---|---|---|
| tone | 220 Hz | 219.7 Hz | −0.1% |
| tone | 120 Hz | 120.5 Hz | +0.4% |
| two-tone | 220→330 Hz | 219.7 / 331.1 Hz | 7.10 semitones (theory 7.02) |

---

## Known limitations

- **OCR may misread characters**: the 4B vision model is imperfect on Chinese screens; keep the raw description and verify key frames by hand
- **One job per kind at a time**: video analysis, clipping and prosody each queue independently
- **No emotion verdicts**: semantics gives language features with evidence, prosody gives numbers; "is this urging or probing" is left to you and needs labelled samples
- **Jitter needs multiple samples**: a single clip's jitter figure may just be noise
- **Speaker tools need long clips**: below 4 seconds, "not the same person" is unreliable; 8 seconds is where it stabilises
- **Not verified across devices**: a different microphone or a noisier environment has not been tested

## License

**GPL-3.0-or-later**

In short:

- **Use**: free for personal, commercial, any purpose
- **Modify**: go ahead, private changes need no disclosure
- **Distribute**: if you ship a modified version (publish, sell, bundle into a product),
  it must also be open-sourced under GPL-3.0

No fee, no need to contact us. Full text in `LICENSE`.

> Why GPL: every number and conclusion in this plugin came from measurement.
> A lot of time went into establishing what works and what does not.
> GPL keeps improvements flowing back instead of being closed off,
> so the next person does not have to rediscover the same limits.
