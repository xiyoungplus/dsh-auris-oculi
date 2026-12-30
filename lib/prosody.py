#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Auris Oculi 感知工具箱 — 韵律分析（第二层）入口（兼容 facade）。

实现已按职责拆到 lib/auris/ 包；本文件保留原有模块级公开函数、常量与
python lib/prosody.py 的命令行入口，供 speaker_diarize.py 等脚本与测试继续 import。
可变模块状态（如 _BACKEND_USED）通过属性代理读写所属实现模块，语义与拆分前一致。
"""

# ---------------------------------------------------------------------------
# 2026-12-30：--install-deps 快速路径，必须在任何 numpy/auris 重模块 import 之前。
#
# 之前 --install-deps 由 auris.cli.main() 处理，而本文件顶部就 import 了
# numpy 和 auris；auris/__init__.py 还会调 _require_deps()。核心依赖缺失时
# （用户截图「音频分析组件 帮我装」返回 500）安装入口自己先 SystemExit/
# ImportError，pip 根本没机会运行。这里只依赖标准库 + auris.config（它只
# import os），解析 --packages 后执行安装并退出；正常 CLI/facade 不受影响。
# ---------------------------------------------------------------------------
import sys as _sys

if __name__ == "__main__" and "--install-deps" in _sys.argv:
    _pkgs = None
    if "--packages" in _sys.argv:
        try:
            _i = _sys.argv.index("--packages")
            _raw = _sys.argv[_i + 1] if _i + 1 < len(_sys.argv) else ""
            _pkgs = [p.strip() for p in _raw.split(",") if p.strip()] or None
        except Exception:
            _pkgs = None
    from auris.config import install_deps
    _ok, _msg = install_deps(_pkgs)
    print(_msg)
    _sys.exit(0 if _ok else 1)

import argparse
import glob
import json
import math
import os
import shutil
import subprocess
import sys
import unicodedata
import unicodedata as u
import wave

import sys as _sys
import types as _types

from auris import config as _m_config
from auris import transcription as _m_transcription
from auris import speakers as _m_speakers
from auris.features import voice_activity as _m_voice_activity
import numpy as np
from auris.config import (
    _env_num, _env_str, transcript_postprocess_enabled, cfg_num, cfg_str, CORE_DEPS,
    missing_core_deps, install_deps, _require_deps, _scipy_signal, PUNCT_ONLY, PITCH_JUMP_SEMITONE,
    REGISTER_MIN_SEMITONE, REGISTER_MAX_SEMITONE,
)
from auris.audio_io import (
    find_ffmpeg, find_ytdlp, looks_remote, fetch_remote, decode_to_wav, read_wav,
)
from auris.features.pitch import (
    median_smooth, track_pitch, fix_ceiling, fix_global_octave, fix_octaves, extract_formants,
)
from auris.features.loudness import (
    lufs_integrated, lufs_range, _kweight, loudness_envelope, speaking_rate,
)
from auris.features.spectral import (
    spectral_features, mfcc_features, mfcc_distance, batch_mfcc_scale, mfcc_verdict,
)
from auris.features.voice_activity import (
    silero_speech_mask, webrtc_speech_mask, resolve_vad_backend,
)
from auris.transcription import (
    SENSEVOICE_DIRS, find_sensevoice_model, has_meaningful_text, transcript_caveat,
    MAX_SEC_PER_CHAR, MERGE_MAX_GAP_SEC, _shrink_to_chars, rebuild_sentences, whisper_available,
    transcribe_whisper, _TXT_PUNCT, _ZERO_WIDTH, _is_cjk, _join_segments_with_punct,
    _ensure_punctuated, transcribe, _postprocess_punct, _postprocess_text, postprocess_transcript,
    _transcribe_dispatch, transcribe_sensevoice, _is_singing_like, attach_segments,
    finalize_transcript_output, label_speakers_by_f0,
)
from auris.anchors import _anchor_kind, build_anchor_table
from auris.report import (
    HIGHLIGHT_FEATURES, _norm_deviation, _local_pitch_summary, _format_local_pitch,
    pick_highlights, format_highlights, to_jsonable, write_markdown,
)
from auris.analysis import analyze
from auris.speakers import (
    load_speaker_encoder, speaker_backend_choices, resolve_speaker_backend, _campplus_model_path,
    load_campplus_extractor, speaker_embedding_ex, speaker_embedding, cosine_similarity,
    _SPEAKER_THRESHOLDS, speaker_verdict, cluster_speakers,
)
from auris.baseline import (
    _STRENGTH_DIR, percentile_of, zscore_of, build_relative, _FEATURE_CN, _feature_note,
    load_baseline_from_labels, baseline_from_batch,
)
from auris.content_class import (
    _detect_nonverbal, _classify_content, _music_diagnose_from, detect_singing, _music_diagnose,
    detect_non_speech, _text_overlap, segment_speech_background, classify_background,
    classify_background_features, speech_pause_background,
)
from auris.changes import (
    summarize_segments, detect_changes, summarize_changes, _osc_spans, mark_glide_overlap,
    _pitch_glides, segment_summary,
)
from auris.sound_map import (
    _bin_pitch_jitter, build_sound_map, write_sound_map_csv,
    detect_tonal_events, filter_sound_events, detect_quiet_events, detect_sound_events,
)
from auris.cli import main


_STATE_OWNERS = {
    '_BACKEND_USED': _m_transcription,
    '_CJK_RE': _m_transcription,
    '_POSTPROCESS_PUNCT': _m_transcription,
    '_SPEAKER_BACKENDS': _m_speakers,
    '_SPEAKER_ENCODER': _m_speakers,
    '_SPEAKER_ERROR': _m_speakers,
    '_VAD_CACHE': _m_voice_activity,
    '_WHISPER_CACHE': _m_transcription,
    '_XIYOUNG_BACKEND_CACHE': _m_speakers,
    '_sp_signal': _m_config,
    '_sp_signal_tried': _m_config,
}


class _ProsodyFacade(_types.ModuleType):
    """把可变模块状态转发到实际拥有它的 auris 子模块。"""

    def __getattr__(self, name):
        owner = _STATE_OWNERS.get(name)
        if owner is not None:
            return getattr(owner, name)
        raise AttributeError("module %r has no attribute %r" % (self.__name__, name))

    def __setattr__(self, name, value):
        owner = _STATE_OWNERS.get(name)
        if owner is not None:
            setattr(owner, name, value)
        else:
            super().__setattr__(name, value)


_sys.modules[__name__].__class__ = _ProsodyFacade


if __name__ == "__main__":
    main()
