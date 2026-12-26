"""Assemble four newly generated moving pet shots with original audible music.

Only Python's standard library and an explicitly supplied FFmpeg are used.
Technical checks measure media properties, not semantic or aesthetic quality.
"""
import argparse
import array
import hashlib
import json
import math
import os
from pathlib import Path
import random
import re
import subprocess
import sys
import tempfile
import wave

if __package__:
    from . import quality
elif __name__ == "__main__":
    import quality
else:
    # Also support existing integrations loading assemble.py directly by path.
    import importlib.util
    _spec = importlib.util.spec_from_file_location("pet_quality", Path(__file__).with_name("quality.py"))
    quality = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(quality)

RATE = 48000
DURATION = quality.SHOT_SECONDS * quality.SHOTS
WIDTH, HEIGHT, FPS = 468, 832, quality.FPS


def run(ffmpeg, args, binary=False, timeout=180, *, cwd=None):
    result = subprocess.run([str(ffmpeg), "-hide_banner", "-nostdin", *map(str, args)],
                            capture_output=True, timeout=timeout, cwd=cwd,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if result.returncode:
        raise ValueError("FFmpeg failed: " + result.stderr.decode("utf-8", "replace")[-2000:])
    return result if binary else (result.stdout.decode("utf-8", "replace"), result.stderr.decode("utf-8", "replace"))


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        for data in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(data)
    return digest.hexdigest()


def local_path(path):
    if (not isinstance(path, (str, Path)) or not str(path).strip() or "\0" in str(path)
            or str(path).replace("\\", "/").startswith("//") or re.match(r"^[A-Za-z][\w+.-]+:", str(path))):
        raise ValueError("Expected a local media file")
    return Path(path)


def media_input(path, *, audio=False, still=False):
    """Keep inspection and rendering local even for mislabeled playlists."""
    source = local_path(path).resolve(strict=True)
    if not source.is_file() or str(source).startswith(("//", "\\\\")):
        raise ValueError("Expected a local media file")
    if still:
        codec = {".jpg": "mjpeg", ".jpeg": "mjpeg", ".png": "png", ".webp": "webp"}.get(source.suffix.lower())
        if not codec or audio:
            raise ValueError("Expected a single local reference image")
        # A literal name containing a percent sign must never select a sequence.
        return ["-protocol_whitelist", "file", "-format_whitelist", "image2",
                "-f", "image2", "-pattern_type", "none", "-c:v", codec, "-i", source]
    formats = "wav" if audio else "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm"
    return ["-protocol_whitelist", "file", "-format_whitelist", formats, "-i", source]


def publish_files(pairs):
    """Commit staged files without replacement, writing the receipt last."""
    created = []
    try:
        for src, dest in pairs:
            # On Windows rename refuses an existing destination, even on
            # filesystems without hard links. POSIX rename would overwrite it.
            identity = src.stat()
            if os.name == "nt":
                src.rename(dest)
            else:
                os.link(src, dest)
            created.append((identity, dest))
    except OSError:
        for identity, dest in reversed(created):
            try:
                if not dest.is_symlink() and os.path.samestat(identity, dest.stat()):
                    dest.unlink()
            except FileNotFoundError:
                pass
        raise


def frame_timing(report, count, width, height, fps, selected=(), *, timeline=False):
    """Use actual presentation timestamps, not the container's average fps."""
    bases = re.findall(r"config in time_base: (\d+)/(\d+)", report)
    if len(bases) != 1 or min(map(int, bases[0])) < 1:
        raise ValueError("Cannot verify a constant video time base")
    numerator, denominator = map(int, bases[0])
    pts = []
    for line in report.splitlines():
        if "Parsed_showinfo_" not in line or "pts_time:" not in line:
            continue
        row = re.search(r"\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s", line)
        shape = re.search(r"\bsar:(\d+)/(\d+)\s+s:(\d+)x(\d+)\s+i:(\w)", line)
        if not row or int(row[1]) != len(pts) or not shape:
            raise ValueError("Missing frame timestamps or display geometry")
        if (int(shape[3]), int(shape[4])) != (width, height) or shape[5] != "P":
            raise ValueError("Video must be progressive without display rotation or resizing")
        if int(shape[1]) not in (0, int(shape[2])):
            raise ValueError("Non-square pixels would change the displayed framing")
        pts.append(int(row[2]))
    if not pts or len(pts) != count:
        raise ValueError("Cannot verify all presentation timestamps")
    times = [(value - pts[0]) * numerator / denominator for value in pts]
    if not math.isfinite(fps) or fps <= 0 or any(i < 0 or i >= count for i in selected):
        raise ValueError("Invalid video rate or selected frame outside the video")
    errors = [abs(t - index / fps) for index, t in enumerate(times)]
    worst = max(errors)
    # Millisecond-based containers round 62.5 ms steps to alternating ticks.
    return {"checkedFrames": count, "firstSeconds": round(pts[0] * numerator / denominator, 6),
            **({"selectedSeconds": [round(times[i], 6) for i in selected]} if selected else {}),
            # Use the same precision as prepare.selection for fractional rates.
            **({"timelineSeconds": [round(t, 7) for t in times]} if timeline else {}),
            "maxDriftMs": round(worst * 1000, 4), "worstFrame": errors.index(worst),
            "passed": worst <= .0011 and all(b > a for a, b in zip(times, times[1:]))}


def probe_video(ffmpeg, path, *, selected=(), timeline=False):
    output, report = run(ffmpeg, ["-xerror", "-nostats", *media_input(path), "-map", "0:v:0", "-an",
                                  "-vf", "showinfo=checksum=0", "-fps_mode", "passthrough",
                                  "-progress", "pipe:1", "-f", "null", "-"])
    line = next((line for line in report.splitlines() if "Stream #0:" in line and "Video:" in line), "")
    dimensions = re.search(r"\b(\d{2,5})x(\d{2,5})\b", line)
    rate = re.search(r"config in time_base: \d+/\d+, frame_rate: (\d+)/(\d+)", report)
    # The human-readable stream summary rounds e.g. 24000/1001 to 23.98.
    # That rounding alone would accumulate a false timing error after a cut.
    fps = int(rate[1]) / int(rate[2]) if rate and int(rate[2]) else 0
    if not fps:
        fallback = re.search(r"([\d.]+) fps", line)
        fps = float(fallback[1]) if fallback else 0
    frames = re.findall(r"^frame=(\d+)\s*$", output, re.M)
    duration = re.search(r"Duration: (\d+):(\d+):([\d.]+)", report)
    if not dimensions or not fps or not frames or not duration:
        raise ValueError("Cannot verify video stream and complete frame decode: " + str(path))
    width, height, count = int(dimensions[1]), int(dimensions[2]), int(frames[-1])
    return {"width": width, "height": height, "fps": fps, "frames": count,
            "hasAudio": any("Stream #0:" in row and "Audio:" in row for row in report.splitlines()),
            "timing": frame_timing(report, count, width, height, fps, selected, timeline=timeline),
            "seconds": int(duration[1]) * 3600 + int(duration[2]) * 60 + float(duration[3]), "decoded": True}


def fit_filter(fit):
    if fit == "contain":
        return (f"scale={WIDTH}:{HEIGHT}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
                f"pad={WIDTH}:{HEIGHT}:(ow-iw)/2:(oh-ih)/2")
    if fit == "cover":
        return f"scale={WIDTH}:{HEIGHT}:force_original_aspect_ratio=increase,crop={WIDTH}:{HEIGHT}"
    raise ValueError("Assembly fit must be cover or contain")


def samples(ffmpeg, path, *, fit=None, frames=quality.SHOT_FRAMES, select_frames=None, still=False):
    if still and (frames != 1 or select_frames is not None):
        raise ValueError("Reference images supply exactly one frame")
    if select_frames is not None:
        if (len(select_frames) != frames or any(type(i) is not int or i < 0 for i in select_frames)
                or sorted(set(select_frames)) != select_frames):
            raise ValueError("Expected distinct ordered frame indices")
        select = "select=" + "+".join(f"eq(n\\,{i})" for i in select_frames) + ","
    else:
        select = ""
    resize = fit_filter(fit) + ",setsar=1," if fit else ""
    vf = select + resize + f"scale={quality.SAMPLE_WIDTH}:{quality.SAMPLE_HEIGHT}:flags=area,format=yuv444p"
    data = run(ffmpeg, ["-v", "error", "-xerror", *media_input(path, still=still), "-map", "0:v:0", "-an", "-vf", vf,
                        "-fps_mode", "passthrough", "-frames:v", frames, "-f", "rawvideo", "-"], binary=True).stdout
    size = quality.FRAME_BYTES
    if len(data) != size * frames:
        raise ValueError(f"Expected {frames} decoded frames without padding: {path}")
    return [data[index:index + size] for index in range(0, len(data), size)]


def measure_motion(ffmpeg, path):
    return quality.motion(samples(ffmpeg, path))


def require_shot_video(video, label):
    if (video["seconds"] < quality.SHOT_SECONDS or video["frames"] < quality.SHOT_FRAMES or
            video["width"] < WIDTH or video["height"] < HEIGHT or video["fps"] != FPS):
        raise ValueError(f"{label} must supply five seconds at {FPS} fps and at least {WIDTH}x{HEIGHT}")
    timing = video["timing"]
    if not timing["passed"]:
        raise ValueError(f"{label} has uneven frame timing at frame {timing['worstFrame']} ({timing['maxDriftMs']} ms)")


def check_sources(ffmpeg, clips, fit):
    metadata, shots = [], []
    for index, path in enumerate(clips, start=1):
        video = probe_video(ffmpeg, path)
        require_shot_video(video, f"Shot {index}")
        metadata.append(video)
        shots.append(samples(ffmpeg, path, fit=fit))
    checks = quality.inspect_shots(shots)
    if checks["nearDuplicatePairs"]:
        raise ValueError(f"Repeated visual content in shots {checks['nearDuplicatePairs']}")
    for index, item in enumerate(checks["shots"], start=1):
        if not item["passed"]:
            raise ValueError(f"Shot {index} failed motion verification: {', '.join(item['reasons'])}")
    checks["distinctSourceCount"] = len(shots)
    return metadata, shots, checks


def check_edit(ffmpeg, path, shots):
    video = probe_video(ffmpeg, path)
    if (video["frames"] != DURATION * FPS or abs(video["seconds"] - DURATION) > .1 or
            video["fps"] != FPS or video["width"] != WIDTH or video["height"] != HEIGHT
            or not video["timing"]["passed"] or abs(video["timing"]["firstSeconds"]) > .0011):
        raise ValueError("Output video duration or dimensions did not pass verification: " + json.dumps(video))
    frames = samples(ffmpeg, path, frames=DURATION * FPS)
    edit = quality.compare_edit(shots, frames)
    for row in edit["shots"]:
        if not row["matchesSource"] or not row["motion"]["passed"]:
            raise ValueError(f"Output shot {row['shot']} does not match the source or failed motion verification")
    return video, edit


def compose_music(path, seed):
    rng = random.Random(seed)
    scale = [0, 3, 5, 7, 10, 12]
    melody = [60 + rng.choice(scale) for _ in range(40)]
    values = array.array("f")
    for index in range(RATE * DURATION):
        t = index / RATE
        beat = int(t * 2)
        local = t - beat * 0.5
        note = 440 * 2 ** ((melody[beat] - 69) / 12)
        pluck = (math.sin(2 * math.pi * note * local) + .22 * math.sin(4 * math.pi * note * local)) * math.exp(-local * 9) * min(1, local * 180) * .16
        bass = math.sin(2 * math.pi * (65.406 if beat < 20 else 87.307) * local) * math.exp(-local * 7) * .13
        kick = math.sin(2 * math.pi * (45 * local + 1.4 * (1 - math.exp(-local * 35)))) * math.exp(-local * 24) * .28
        hat_local = t % .25
        hat = rng.uniform(-1, 1) * math.exp(-hat_local * 85) * .018
        fade = min(1, t / .1, (DURATION - t) / .35)
        values.append((pluck + bass + kick + hat) * max(0, fade))
    rms = math.sqrt(sum(value * value for value in values) / len(values))
    gain = min(.1 / max(rms, .000001), .85 / max(max(abs(value) for value in values), .000001))
    samples = array.array("h", (int(max(-1, min(1, value * gain)) * 32767) for value in values))
    if sys.byteorder != "little":
        samples.byteswap()
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(RATE)
        wav.writeframes(samples.tobytes())


def measure_audio(ffmpeg, path):
    result = run(ffmpeg, ["-v", "error", "-xerror", *media_input(path, audio=Path(path).suffix.lower()==".wav"), "-map", "0:a:0", "-vn",
                          "-t", DURATION + 1, "-ac", "1", "-ar", RATE, "-f", "s16le", "-"], binary=True)
    samples = array.array("h")
    samples.frombytes(result.stdout)
    if sys.byteorder != "little":
        samples.byteswap()
    if not samples:
        raise ValueError("No decoded audio samples")
    def db(value):
        return round(20 * math.log10(max(value / 32768, 1e-12)), 3)

    def rms_db(window):
        return db(math.sqrt(sum(sample * sample for sample in window) / max(1, len(window))))

    level = rms_db(samples)
    peak_db = db(max(abs(sample) for sample in samples))
    seconds = len(samples) / RATE
    levels = [rms_db(samples[i * RATE:(i + 1) * RATE]) for i in range(DURATION)]
    silent = [i for i, value in enumerate(levels) if value <= -55]
    clipping = sum(abs(sample) >= 32767 for sample in samples) / len(samples)
    non_silent = level > -45 and peak_db > -25 and abs(seconds - DURATION) <= .15
    return {"decoded": True, "nonSilent": non_silent, "rmsDb": level, "peakDb": peak_db,
            "seconds": round(seconds, 5), "sampleRate": RATE, "channels": 1, "rmsDbBySecond": levels,
            "silentSeconds": silent, "clippedFraction": round(clipping, 7),
            "passed": non_silent and not silent and clipping <= .001}


def verify_media(ffmpeg, clips, output, fit="contain"):
    """Independent recheck for a saved edit. Never renders, publishes or writes."""
    metadata, shots, checks = check_sources(ffmpeg, clips, fit)
    video, edit = check_edit(ffmpeg, output, shots)
    return {"video": video, "audio": measure_audio(ffmpeg, output), "edit": edit,
            "sources": [{"video": v, "motion": m} for v, m in zip(metadata, checks["shots"])]}


def render(ffmpeg, clips, output, music, fit):
    resize = fit_filter(fit)
    # Present each of the selected frames once. Do not let an incoming offset
    # or a muxer's CFR duplication policy fill a gap in a short shot.
    filters = [f"[{index}:v:0]trim=end_frame={quality.SHOT_FRAMES},setpts=PTS-STARTPTS,{resize},setsar=1[v{index}]"
               for index in range(quality.SHOTS)]
    filters.append(f"[v0][v1][v2][v3]concat=n=4:v=1:a=0,settb=1/{FPS},setpts=N[outv]")
    args = ["-v", "error", "-xerror", "-n"]
    for path in clips:
        args += media_input(path)
    args += [*media_input(music, audio=True), "-filter_complex", ";".join(filters), "-map", "[outv]", "-map", "4:a:0", "-c:v", "libx264",
             "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-r", FPS, "-fps_mode", "cfr",
             "-c:a", "aac", "-b:a", "128k", "-ar", RATE, "-movflags", "+faststart", output]
    run(ffmpeg, args)


def assemble(config, ffmpeg):
    if not isinstance(config, dict) or set(config) - {"clips", "output", "duration", "seed", "fit"} or config.get("duration") != DURATION:
        raise ValueError("Assembly requires the fixed 20-second configuration")
    fit = config.get("fit", "cover")
    if fit not in ("cover", "contain"):
        raise ValueError("Assembly fit must be cover or contain")
    if not isinstance(config.get("clips"), list) or len(config["clips"]) != 4:
        raise ValueError("Exactly four newly generated clips are required")
    if type(config.get("seed", 0)) is not int:
        raise ValueError("The music seed must be an integer")
    output = local_path(config.get("output")).absolute()
    clips = [local_path(path).resolve(strict=True) for path in config["clips"]]
    if not all(path.is_file() for path in clips):
        raise ValueError("Expected four source files")
    if output.suffix.lower() != ".mp4":
        raise ValueError("Output must be an MP4 video")
    if output.exists() or output.is_symlink() or output in clips:
        raise ValueError("Refusing to overwrite output or source video")
    if not output.parent.is_dir():
        raise ValueError("Output directory must already exist")
    hashes = [sha256(path) for path in clips]
    if len(set(hashes)) != 4:
        raise ValueError("Repeated clips cannot stand in for four new shots")
    music = output.parent / "original-music.wav"
    report = output.parent / "assembly-verification.json"
    if any(p.exists() or p.is_symlink() for p in (music, report)):
        raise ValueError("Refusing to overwrite music or an existing assembly report")
    metadata, shots, checks = check_sources(ffmpeg, clips, fit)
    # Private staging on the same volume. Publish only fully verified files,
    # placing the receipt last as a completion marker without replacing files.
    with tempfile.TemporaryDirectory(prefix=".pet-assembly-", dir=output.parent) as temp:
        staged = Path(temp) / output.name
        wav = Path(temp) / music.name
        compose_music(wav, int(config.get("seed", 0)))
        render(ffmpeg, clips, staged, wav, fit)
        video, edit = check_edit(ffmpeg, staged, shots)
        audio = measure_audio(ffmpeg, staged)
        if not audio["passed"]:
            raise ValueError("Output audio is missing, too quiet, interrupted or clipped")
        if hashes != [sha256(path) for path in clips]:
            raise ValueError("Source changed during assembly")
        audio["source"] = "Original code-composed melody, bass and percussion"
        receipt = {"status": "completed", "asset": str(output), "seconds": video["seconds"], "sha256": sha256(staged),
                   "video": video, "fit": fit, "audioVerification": audio, "motionVerification": checks,
                   "editVerification": edit, "sourceHashes": hashes, "sourceVideos": metadata,
                   "visualAndListeningReview": "Technical verification only; visual and listening review required"}
        staged_report = Path(temp) / report.name
        staged_report.write_text(json.dumps(receipt, ensure_ascii=False, indent=2), encoding="utf-8")
        publish_files([(wav, music), (staged, output), (staged_report, report)])
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--ffmpeg", required=True, type=Path)
    args = parser.parse_args()
    if not args.ffmpeg.is_file():
        parser.error("FFmpeg executable does not exist")
    config = json.loads(args.config.read_text(encoding="utf-8-sig"))
    print(json.dumps(assemble(config, args.ffmpeg), ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.TimeoutExpired) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
