"""Production documentary audio mastering for Google Flow Music BGM + VO + Foley SFX.

Upgrades over v1:
- Automatically probes BGM duration via ffprobe and performs seamless acrossfade looping when
  --duration exceeds source BGM length (supports 5–30+ minute episodes without silence drop-outs).
- Supports multi-act BGM beds via --bgm-segments <json> (switch tracks smoothly across acts).
- Supports --bgm-only mode to export a clean notched/looped 48kHz/24-bit music bed for NLE mixing.
- Automatically cleans up intermediate temp WAV files unless --keep-temp is specified.
- Validates FFmpeg exit codes and reports full EBU R128 loudness / LRA / True Peak metrics.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import pathlib
import re
import subprocess
import tempfile
from typing import Any

import numpy as np

_WIN_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0


def run_ffmpeg(args: list[str]) -> None:
    proc = subprocess.run(
        ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=_WIN_NO_WINDOW,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"FFmpeg failed (code {proc.returncode}):\n{proc.stderr}")


def probe_duration(path: pathlib.Path) -> float:
    proc = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(path),
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=_WIN_NO_WINDOW,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        raise RuntimeError(f"ffprobe failed for {path}: {proc.stderr}")
    return float(proc.stdout.strip())


def measure_audio(path: pathlib.Path) -> dict[str, Any]:
    res = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-af", "ebur128=peak=true", "-f", "null", "-"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=_WIN_NO_WINDOW,
    )
    if res.returncode != 0:
        raise RuntimeError(f"ebur128 analysis failed for {path}:\n{res.stderr}")
    i_vals = re.findall(r"I:\s+([-\d.]+)\s+LUFS", res.stderr)
    lra_vals = re.findall(r"LRA:\s+([-\d.]+)\s+LU", res.stderr)
    tp_vals = re.findall(r"Peak:\s+([-\d.]+)\s+dBFS", res.stderr)
    pcm = subprocess.check_output(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(path), "-ac", "1", "-ar", "16000", "-f", "s16le", "-"],
        creationflags=_WIN_NO_WINDOW,
    )
    arr = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
    win = 1600
    nwin = max(1, len(arr) // win)
    if len(arr) >= win:
        rms = np.sqrt(np.mean(arr[: nwin * win].reshape(nwin, win) ** 2, axis=1) + 1e-12)
        db = 20 * np.log10(rms)
        sil_pct = round(float((db < -40.0).mean() * 100.0), 2)
    else:
        sil_pct = 100.0
    return {
        "file": path.name,
        "dur_s": round(len(arr) / 16000.0, 2),
        "I_LUFS": float(i_vals[-1]) if i_vals else None,
        "LRA_LU": float(lra_vals[-1]) if lra_vals else None,
        "TP_dBFS": float(tp_vals[-1]) if tp_vals else None,
        "silence_lt_40dBFS_pct": sil_pct,
    }


def build_single_bgm_bed(
    bgm_path: pathlib.Path,
    out_wav: pathlib.Path,
    target_dur: float,
    start_s: float = 0.0,
    loop_xfade: float = 2.5,
) -> dict[str, Any]:
    """Prepare a 48kHz stereo notched BGM bed, seamlessly crossfade-looping if shorter than target_dur."""
    src_dur = probe_duration(bgm_path)
    usable_dur = max(0.5, src_dur - start_s)
    looped = False
    repeats = 1

    notch = (
        "highpass=f=85,"
        "equalizer=f=1300:t=q:w=1.0:g=-5.5,"
        "equalizer=f=2800:t=q:w=1.2:g=-4.8,"
        f"afade=t=in:st=0:d=0.6,afade=t=out:st={max(0.0, target_dur - 1.4):.2f}:d=1.4"
    )

    if usable_dur >= target_dur - 0.05:
        run_ffmpeg([
            "-ss", f"{start_s:.3f}",
            "-i", str(bgm_path),
            "-af",
            f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,"
            f"atrim=0:{target_dur:.3f},asetpts=PTS-STARTPTS,{notch}",
            "-ar", "48000", "-ac", "2", "-c:a", "pcm_s24le", str(out_wav),
        ])
    else:
        # Seamless crossfade loop chain
        looped = True
        xf = max(0.25, min(loop_xfade, usable_dur * 0.25))
        step = max(0.5, usable_dur - xf)
        repeats = max(2, int(math.ceil((target_dur - xf) / step)) + 1)
        inputs: list[str] = []
        chains: list[str] = []
        for idx in range(repeats):
            inputs.extend(["-ss", f"{start_s:.3f}", "-i", str(bgm_path)])
            chains.append(
                f"[{idx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,"
                f"atrim=0:{usable_dur:.3f},asetpts=PTS-STARTPTS[s{idx}]"
            )
        prev = "s0"
        for idx in range(1, repeats):
            nxt = f"x{idx}"
            chains.append(f"[{prev}][s{idx}]acrossfade=d={xf:.3f}:c1=tri:c2=tri[{nxt}]")
            prev = nxt
        chains.append(f"[{prev}]atrim=0:{target_dur:.3f},asetpts=PTS-STARTPTS,{notch}[bed]")
        run_ffmpeg([
            *inputs,
            "-filter_complex", ";".join(chains),
            "-map", "[bed]",
            "-ar", "48000", "-ac", "2", "-c:a", "pcm_s24le", str(out_wav),
        ])

    return {"src_dur_s": round(src_dur, 2), "looped": looped, "repeats": repeats}


def build_segmented_bgm_bed(
    segments_json: pathlib.Path,
    out_wav: pathlib.Path,
    target_dur: float,
    tmp_dir: pathlib.Path,
) -> dict[str, Any]:
    """Assemble multi-act BGM bed from JSON list: [{file, start, end, gain_db?, fade_s?}]."""
    specs = json.loads(segments_json.read_text(encoding="utf-8"))
    if not isinstance(specs, list) or not specs:
        raise ValueError("bgm-segments JSON must be a non-empty array")

    inputs = ["-f", "lavfi", "-i", f"anullsrc=r=48000:cl=stereo:d={target_dur:.3f}"]
    filters: list[str] = []
    mix_labels = ["[0:a]"]
    meta: list[dict[str, Any]] = []
    ffmpeg_in_idx = 1

    for idx, seg in enumerate(specs, start=1):
        raw_src = pathlib.Path(seg["file"])
        src = raw_src if raw_src.is_absolute() else (segments_json.parent / raw_src)
        t0 = max(0.0, float(seg["start"]))
        t1 = min(target_dur, float(seg["end"]))
        if t1 <= t0:
            continue
        seg_dur = t1 - t0
        gain_db = float(seg.get("gain_db", 0.0))
        fade_s = min(float(seg.get("fade_s", 1.2)), seg_dur * 0.35)
        seg_wav = tmp_dir / f"seg_{idx}.wav"
        info = build_single_bgm_bed(src, seg_wav, seg_dur, start_s=float(seg.get("src_start", 0.0)))
        inputs.extend(["-i", str(seg_wav)])
        in_i = ffmpeg_in_idx
        ffmpeg_in_idx += 1
        delay_ms = int(round(t0 * 1000))
        filters.append(
            f"[{in_i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,"
            f"afade=t=in:st=0:d={fade_s:.2f},afade=t=out:st={max(0.0, seg_dur - fade_s):.2f}:d={fade_s:.2f},"
            f"volume={gain_db:+.1f}dB,adelay={delay_ms}|{delay_ms}[b{in_i}]"
        )
        mix_labels.append(f"[b{in_i}]")
        meta.append({"file": src.name, "start": t0, "end": t1, **info})

    filter_prefix = ";".join(filters) + ";" if filters else ""
    flt = (
        f"{filter_prefix}{''.join(mix_labels)}amix=inputs={len(mix_labels)}:duration=first:normalize=0,"
        f"atrim=0:{target_dur:.3f},asetpts=PTS-STARTPTS[bed]"
    )
    run_ffmpeg([*inputs, "-filter_complex", flt, "-map", "[bed]", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s24le", str(out_wav)])
    return {"segmented": True, "segments": meta}


def main() -> None:
    import sys
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bgm", type=pathlib.Path, help="Downloaded Flow Music .wav/.m4a/.mp3")
    parser.add_argument("--bgm-segments", type=pathlib.Path, help="Optional JSON file defining multi-act BGM segments")
    parser.add_argument("--bgm-start", type=float, default=0.0, help="Start offset inside single BGM file (seconds)")
    parser.add_argument("--loop-xfade", type=float, default=2.5, help="Seamless crossfade loop duration (seconds)")
    parser.add_argument("--vo", type=pathlib.Path, help="Primary narration .wav (omit with --bgm-only)")
    parser.add_argument("--sfx", type=pathlib.Path, help="Optional Foley bus .wav")
    parser.add_argument("--duration", type=float, required=True, help="Target mix duration in seconds")
    parser.add_argument("--out", type=pathlib.Path, required=True, help="Output mastered 48kHz 24-bit WAV")
    parser.add_argument("--bgm-trim-db", type=float, default=-14.0, help="Pre-sidechain BGM gain dB (default -14.0)")
    parser.add_argument("--sfx-trim-db", type=float, default=-4.2, help="SFX bus gain dB (default -4.2)")
    parser.add_argument("--vo-target-lufs", type=float, default=-15.0, help="Target VO loudness LUFS (default -15.0)")
    parser.add_argument("--bgm-only", action="store_true", help="Only export notched/looped BGM bed without VO")
    parser.add_argument("--keep-temp", action="store_true", help="Keep intermediate *_bgm_notched.wav alongside output")
    args = parser.parse_args()

    if not args.bgm and not args.bgm_segments:
        raise SystemExit("Provide either --bgm or --bgm-segments")
    if not args.bgm_only and not args.vo:
        raise SystemExit("Provide --vo (or pass --bgm-only)")

    args.out.parent.mkdir(parents=True, exist_ok=True)
    dur = float(args.duration)

    with tempfile.TemporaryDirectory(prefix="flowmusic_master_") as td:
        tmp_dir = pathlib.Path(td)
        bed_wav = args.out.with_name(f"{args.out.stem}_bgm_notched.wav") if args.keep_temp else (tmp_dir / "bgm_notched.wav")

        if args.bgm_segments:
            bgm_prep = build_segmented_bgm_bed(args.bgm_segments, bed_wav, dur, tmp_dir)
        else:
            bgm_prep = build_single_bgm_bed(args.bgm, bed_wav, dur, start_s=args.bgm_start, loop_xfade=args.loop_xfade)

        bgm_metrics = measure_audio(bed_wav)

        if args.bgm_only:
            run_ffmpeg([
                "-i", str(bed_wav),
                "-af", f"volume={args.bgm_trim_db:+.1f}dB,aresample=192000,alimiter=limit=0.891:level=disabled,aresample=48000",
                "-ar", "48000", "-ac", "2", "-c:a", "pcm_s24le", str(args.out),
            ])
            print(json.dumps({
                "mode": "bgm-only",
                "bgm_prep": bgm_prep,
                "bgm_notched": bgm_metrics,
                "master": measure_audio(args.out),
            }, ensure_ascii=False, indent=2))
            return

        vo_m = measure_audio(args.vo)
        vo_i = vo_m["I_LUFS"] if vo_m["I_LUFS"] is not None else args.vo_target_lufs
        auto_vo_gain = max(-6.0, min(8.0, args.vo_target_lufs - vo_i))
        fade_st = max(0.0, dur - 0.32)

        inputs = ["-i", str(args.vo), "-i", str(bed_wav)]
        mix_inputs = "[vo_main][bgm_duck]"
        sfx_filter = ""
        mix_n = 2
        if args.sfx is not None:
            inputs.extend(["-i", str(args.sfx)])
            sfx_filter = (
                f"[2:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,"
                f"apad=whole_dur={dur:.3f},atrim=0:{dur:.3f},asetpts=PTS-STARTPTS,volume={args.sfx_trim_db:+.1f}dB[sfx_bus];"
            )
            mix_inputs = "[vo_main][bgm_duck][sfx_bus]"
            mix_n = 3

        flt = (
            f"[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,"
            f"apad=whole_dur={dur:.3f},atrim=0:{dur:.3f},asetpts=PTS-STARTPTS,"
            f"equalizer=f=4200:t=q:w=1.4:g=-2.0,equalizer=f=165:t=q:w=1.0:g=+1.2,"
            f"agate=threshold=0.0045:ratio=2.2:range=0.25:attack=12:release=180,"
            f"volume={auto_vo_gain:+.2f}dB,asplit=2[vo_main][vo_sc];"
            f"[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,"
            f"atrim=0:{dur:.3f},asetpts=PTS-STARTPTS,"
            f"volume={args.bgm_trim_db:+.1f}dB[bgm_pre];"
            f"[bgm_pre][vo_sc]sidechaincompress=threshold=0.025:ratio=4.2:attack=15:release=260:makeup=1[bgm_duck];"
            f"{sfx_filter}"
            f"{mix_inputs}amix=inputs={mix_n}:duration=first:normalize=0,"
            f"afade=t=out:st={fade_st:.3f}:d=0.30,"
            f"aresample=192000,alimiter=limit=0.891:level=disabled,aresample=48000[master]"
        )
        run_ffmpeg([
            *inputs,
            "-filter_complex", flt,
            "-map", "[master]",
            "-ar", "48000", "-ac", "2", "-c:a", "pcm_s24le", str(args.out),
        ])

        result = {
            "mode": "full-master",
            "vo_auto_gain_db": round(auto_vo_gain, 2),
            "bgm_prep": bgm_prep,
            "vo": vo_m,
            "bgm_notched": bgm_metrics,
            "master": measure_audio(args.out),
            "kept_temp": str(bed_wav) if args.keep_temp else None,
        }
        print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
