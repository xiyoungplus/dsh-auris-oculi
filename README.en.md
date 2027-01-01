# Auris Oculi

A local audio/video perception layer for DeepSeek Harness agents: verifiable transcripts, time anchors, and bounded measurements for video, audio, and images.

> auris (ear) + oculi (eyes), Latin.

[![npm](https://img.shields.io/npm/v/dsh-auris-oculi)](https://www.npmjs.com/package/dsh-auris-oculi)
[![license](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)

## What it does

- **Transcription** — SenseVoice or Whisper, local, with timestamps and default punctuation/simplified-Chinese postprocessing.
- **Measurements** — pitch, loudness, spectrum, speaking rate, with per-field scope warnings.
- **Full-length sound map** — `soundMap:true` gives a 2-second grid of loudness, voice presence, median pitch, and likely singing, so a two-hour film can be located before detailed listening.
- **Sound events** — `soundEvents` lists stable tones (`tone`) and low-level/silence spans (`quiet`), filterable with `soundEventQuery` by kind, frequency, or time; candidates only, with no sound-source verdict.
- **Anchors** — every text unit points back to seconds in the original audio.
- **Vision** — video contact sheets, local/remote vision descriptions, OCR; audio/transcript cross-check annotations are not verdicts.
- **Speaker comparison** — `speaker_compare` compares two explicit audio clips. `speaker_diarize` is an unreliable experimental grouping tool, not a trusted speaker roster.
- **Experimental diarization hints** — `speaker_diarize` candidates may include overlap spans, anonymous track summaries, and optional same-cluster Q&A conflict hints from aligned lines; still no identity confirmation and the `unverified` / `needs_review` boundary is unchanged.

**Default receipt is a perception summary.** `prosody_analyze` defaults to `detail:"brief"`: `perceptionSummary` (sound kind, transcript usability, changes, a few within-clip descriptors, local pitch-glide hints, limits, and follow-up checks) plus transcript. Pass `detail:"full"` for complete acoustic metrics. `toolbox_analyze` audio also carries `perceptionSummary`.

**Results are reused safely.** Same local file, parameters, script, dependency and model state can reuse a prior analysis; receipts show `reused` / `reuseFromJob`. Pass `reuse:false` to force a fresh run.

## Install

```bash
dsh plugin --profile web add dsh-auris-oculi
```

Enable it in the DSH plugin panel. Settings and diagnostics live under **Settings → Auris Oculi**; run the environment check first. ffmpeg is the minimum media dependency; prosody analysis also needs Python + librosa. See [installation guide](docs/INSTALL.md) (Chinese).

Since 0.40.0 the brand and paths use the new name: the plugin `name` is `dsh-auris-oculi`, HTTP routes live under `/auris-oculi/*`, and the data directory is `~/.dsh/auris-oculi/` (the old `~/.dsh/xiyoungtools/` is migrated automatically on first start). The old `/xiyoungtools/*` route prefix stays as a one-release deprecated alias; `XIYOUNG_*` environment variables are unchanged.

Current version **0.40.0** (release candidate, not yet published to npm; the public npm version is still 0.32.5); see [CHANGELOG.md](CHANGELOG.md).

## Eight tools

| Tool | Purpose | Note |
|---|---|---|
| `toolbox_analyze` | Video/audio/image in one call | audio summary; vision needs a model |
| `media_clip` | Cut a clip | precise/fast modes |
| `prosody_analyze` | Measurements, transcript, anchors | default `detail:"brief"`; full metrics via `detail:"full"` |
| `speaker_compare` | Are two explicit clips the same person? | 4s+; backend-specific thresholds |
| `speaker_diarize` | Experimental grouping | not a trusted speaker list; use `speaker_compare` |
| `toolbox_job` | Job status/results | `detail:"full"` for full prosody result |
| `toolbox_cache_clean` | Clean intermediates/download cache | never touches labels |
| `toolbox_doctor` | Dependencies and disk health | explains missing pieces |

See the [tool manual](docs/TOOLS.md) (Chinese) for parameters and output fields.

## Boundaries

- **No emotion judgments** from acoustic measurements or transcripts.
- **No trusted diarization**: `speaker_diarize` is experimental; `speakerCount:null` means no conclusion, not zero speakers.
- **Measurements have scope**: dB series and pitch oscillation are within-clip only; do not compare them across recordings or to Praat jitter. Use LUFS for loudness across recordings. See [metrics guide](docs/metrics-guide.md).
- **Automatic text can be wrong**: transcript, OCR, and vision descriptions are observations to verify, not original text.
- **Song lyrics are out of scope for guaranteed transcription**: `soundMap.singingLike` / `singingRuns` are rule-based coarse hints, not lyric transcription; SenseVoice's Chinese model is unreliable on English singing, and `forceTranscribe` only bypasses the speech pre-check. For lyrics use Whisper large-v3 or an external lyric source and verify against the original audio; do not claim line-by-line lyrics when there is no subtitle track.
- **Cross-device performance is not yet validated.**
- **Local processing is not always offline**: remote model routes and `semantic:true` send text/frames to the selected model service. See [network destinations](docs/网络去向.md) (Chinese).

## Docs

The full docs index is [docs/README.md](docs/README.md) (Chinese). Main guides: [installation](docs/INSTALL.md), [tools](docs/TOOLS.md), [UI](docs/UI.md), [configuration](docs/CONFIG.md), [metrics guide](docs/metrics-guide.md), [integration](docs/INTEGRATION.md), [testing](docs/TESTING.md), [architecture](docs/architecture.md), [modules](docs/modules/README.md), [contributing](CONTRIBUTING.md). Research and historical reports are listed separately in the index.

Run `npm test` before sending changes; it covers the Host/JS regressions and the client build check. `node scripts/build-client.mjs` regenerates `client.js` from `src/client/`. See [testing](docs/TESTING.md) for the full matrix and known environment limits.

## License

**GPL-3.0-or-later**. This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list the repository and display plugin information; it is not an official plugin. See [LICENSE](LICENSE).

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
