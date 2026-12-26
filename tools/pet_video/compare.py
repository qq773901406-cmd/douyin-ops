"""Render an explicitly labelled, silent comparison for local visual review.

Action mode aligns a verified take to a gesture in a screen recording.
Timeline mode keeps an existing twenty-second edit intact and compares it
with a continuous interval. Neither mode assembles a release or loops inputs.
"""
import argparse
import json
import math
from pathlib import Path
import re
from statistics import median
import subprocess
import sys
import tempfile

if __package__:
    from . import assemble, quality, review
else:
    import assemble
    import quality
    import review


RATE = quality.FPS * 2
WIDTH, HEIGHT = 1024, 1096
SECONDS = quality.SHOT_SECONDS


def annotation(value, limit):
    # ASS override tags, line breaks and control codes cannot come from notes.
    review.require(isinstance(value, str) and 0 < len(value.strip()) <= limit
                   and not re.search(r"[\\{}\x00-\x1f\x7f\u2028\u2029]", value), "请使用单行、无格式的简短对照说明")
    return value.strip()


def subtitles(pairs, *, continuous=False):
    header = """[Script Info]
ScriptType: v4.00+
PlayResX: 1024
PlayResY: 1096
WrapStyle: 2
ScaledBorderAndShadow: yes
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Main,Microsoft YaHei,32,&H00F4F7F4,&H00000000,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    output = [header]
    for i, pair in enumerate(pairs):
        begin, end = i * SECONDS, (i + 1) * SECONDS

        def label(x, y, text, *, size=28, color="F4F7F4", align=5, bold=1):
            style = rf"{{\an{align}\pos({x},{y})\fs{size}\1c&H{color}&\b{bold}}}"
            output.append(f"Dialogue: 0,0:00:{begin:02d}.00,0:00:{end:02d}.00,Main,,0,0,0,,{style}{text}\n")

        unit = "区间" if continuous else "镜头"
        label(27, 40, f"{unit} {pair['shot']:02d}   /   " + pair["label"], size=33, align=4)
        mode = "原速对照" if continuous else "动作对照"
        label(997, 40, mode + "   ·   静音审片", size=24, color="8EF5D6", align=6, bold=0)
        label(256, 98, "参考录屏", size=26, color="B9C7BE")
        label(768, 98, "历史成片" if continuous else "本镜原片", size=26, color="8EF5D6")
        start = pair["referenceStartSeconds"]
        label(256, 994, f"录屏  {start:.2f} – {start + SECONDS:.2f}  秒", color="B9C7BE", size=22, bold=0)
        film = f"成片  {begin:.2f} – {end:.2f}" if continuous else f"本镜  0.00 – {SECONDS:.2f}"
        label(768, 994, film + "  秒", color="B9C7BE", size=22, bold=0)
        label(512, 1050, pair["caption"], size=30)
    return "".join(output)


def build_pairs(data, plan):
    pairs = []
    used = set()
    for entry in plan["entries"]:
        if "caption" not in entry:
            continue
        n = entry["shot"]
        review.require(n not in used and entry["clipFrame"] is not None, "每镜只能选择一个已有原片的动作标记")
        row = data["shots"][n - 1]
        match = next(c for c in row["comparisons"] if c["refFrame"] == entry["referenceFrame"]
                     and c["localFrame"] == entry["clipFrame"])
        start = match["refSeconds"] - match["localFrame"] / quality.FPS
        reference = data["reference"]["video"]
        review.require(reference["timing"]["passed"] and start >= 0
                       and start + SECONDS <= reference["frames"] / reference["fps"] + .001,
                       "录屏标记前后不足五秒或采样不均匀，请另选动作标记")
        used.add(n)
        pairs.append({"shot": n, "clipSha256": row["sha256"], "referenceStartSeconds": round(start, 6),
                      "referenceFrame": entry["referenceFrame"], "clipFrame": entry["clipFrame"],
                      "caption": annotation(entry["caption"], 28), "label": annotation(entry["label"], 16)})
    review.require(pairs, "对照计划中需要至少一个有原片和 caption 的动作标记")
    return sorted(pairs, key=lambda pair: pair["shot"])


def render(ffmpeg, folder, pairs, recording, takes, *, reference_range=None):
    continuous = reference_range is not None
    (folder / "labels.ass").write_text(subtitles(pairs, continuous=continuous), encoding="utf-8-sig")
    args = ["-v", "error", "-n", "-xerror"]
    filters = []
    # Both halves of one encoded video need the same YUV matrix. Convert
    # before hstack, respecting explicit source metadata on either side.
    size = ("scale=480:832:force_original_aspect_ratio=decrease:force_divisible_by=2:"
            "flags=lanczos+accurate_rnd+full_chroma_int:out_color_matrix=bt709:out_range=tv,"
            "setsar=1,pad=512:832:(ow-iw)/2:(oh-ih)/2:color=0x0a0e0f,format=yuv420p")
    if continuous:
        # Trim before resampling. A frame from the next playback cycle must
        # never enter the last interval of a screen recording.
        begin, end = reference_range
        args += assemble.media_input(recording) + assemble.media_input(takes[0])
        filters += [f"[0:v:0]trim=start_frame={begin}:end_frame={end},setpts=PTS-STARTPTS,fps={RATE}:round=up,{size}[left]",
                    f"[1:v:0]setpts=PTS-STARTPTS,fps={RATE}:round=up,{size}[right]"]
        joined = "[left][right]hstack=inputs=2:shortest=1,"
    else:
        for i, pair in enumerate(pairs):
            args += assemble.media_input(recording) + assemble.media_input(takes[i])
            offset = pair["referenceStartSeconds"]
            filters += [
                f"[{2*i}:v:0]setpts=PTS-STARTPTS-{offset:.6f}/TB,fps={RATE}:start_time=0,"
                f"trim=end_frame={RATE*SECONDS},setpts=PTS-STARTPTS,{size}[ref{i}]",
                f"[{2*i+1}:v:0]trim=end_frame={quality.SHOT_FRAMES},setpts=PTS-STARTPTS,fps={RATE},{size}[take{i}]",
                f"[ref{i}][take{i}]hstack=inputs=2:shortest=1[pair{i}]"]
        joined = "".join(f"[pair{i}]" for i in range(len(pairs))) + f"concat=n={len(pairs)}:v=1:a=0,"
    filters.append(joined + f"settb=1/{RATE},setpts=N,pad={WIDTH}:{HEIGHT}:0:132:color=0x141b19,"
                   "drawbox=x=16:y=127:w=480:h=3:color=0x83968a:t=fill,"
                   "drawbox=x=528:y=127:w=480:h=3:color=0xd6f58e:t=fill,ass=labels.ass[out]")
    output = folder / ("timeline-comparison.mp4" if continuous else "action-comparison.mp4")
    args += ["-filter_complex", ";".join(filters), "-map", "[out]", "-an", "-sn", "-dn", "-map_metadata", "-1",
             "-map_chapters", "-1", "-r", str(RATE), "-fps_mode", "cfr", "-c:v", "libx264", "-pix_fmt", "yuv420p",
             "-colorspace", "bt709", "-color_range", "tv",
             "-crf", "16", "-preset", "fast", "-movflags", "+faststart", output]
    assemble.run(ffmpeg, args, cwd=folder)
    return output


def commit_comparison(folder, out, result, ffmpeg, details, recheck):
    video = assemble.probe_video(ffmpeg, result)
    duration = len(details["pairs"]) * SECONDS
    review.require(video["frames"] == duration * RATE and abs(video["seconds"] - duration) < .01
                   and video["fps"] == RATE and video["timing"]["passed"] and not video["hasAudio"]
                   and video["width"] == WIDTH and video["height"] == HEIGHT,
                   "对照片段时长、画幅或静音检查失败 " + json.dumps(video))
    review.require(recheck(), "对照期间素材或运行信息已更改")
    report = {**details, "video": video, "sha256": assemble.sha256(result), "forPublication": False, "audioIncluded": False}
    receipt = folder / "comparison.json"
    receipt.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    out.mkdir(exist_ok=False)
    assemble.publish_files([(result, out / result.name), (receipt, out / receipt.name)])
    return report


def create(index, plan_path, ffmpeg, out):
    initial = review.load_run(index)
    root, _, _, manifest = initial
    out = review.local(root, out.absolute(), exists=False)
    review.require(not out.exists(), "对照输出目录已存在，请保留旧审片并使用新目录")
    plan_hash = assemble.sha256(review.local(root, plan_path))
    plan = review.read_record(root, plan_path, plan_hash)
    data = review.report(index, ffmpeg)
    review.attach_comparisons(data, plan_path, root, ffmpeg, index)
    review.require(assemble.sha256(plan_path) == plan_hash, "对照计划已更改")
    pairs = build_pairs(data, plan)
    recording = review.verified_file(root, plan["reference"], {".mp4", ".mov", ".webm"})
    takes = [review.verified_file(root, manifest["sources"][p["shot"] - 1], {".mp4"}) for p in pairs]
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".pet-compare-", dir=out.parent) as temp:
        folder = Path(temp)
        result = render(Path(ffmpeg).resolve(strict=True), folder, pairs, recording, takes)
        details = {"kind": "local-visual-comparison", "runId": data["runId"], "pairs": pairs,
                   "referenceSha256": data["reference"]["sha256"], "planSha256": plan_hash}

        def recheck():
            return (initial == review.load_run(index) and assemble.sha256(recording) == data["reference"]["sha256"]
                    and all(assemble.sha256(path) == pair["clipSha256"] for path, pair in zip(takes, pairs))
                    and assemble.sha256(plan_path) == plan_hash)

        return commit_comparison(folder, out, result, ffmpeg, details, recheck)


def changes(ffmpeg, source, video, first, stop):
    """High frame differences are cues for inspection, never automatic cuts."""
    frames = assemble.samples(ffmpeg, source, frames=stop)[first:]
    deltas = [quality.frame_difference(a, b) for a, b in zip(frames, frames[1:])]
    cues = []
    rate = video["fps"]
    for i in sorted(range(len(deltas)), key=lambda n: -deltas[n]):
        if any(abs(i + 1 - cue["outputOffsetFrames"]) < rate * .25 for cue in cues):
            continue
        cues.append({"sourceFrame": first + i + 1, "outputOffsetFrames": i + 1,
                     "sourceSeconds": round((first + i + 1) / rate, 6), "elapsedSeconds": round((i + 1) / rate, 6),
                     "difference": round(deltas[i], 4)})
        if len(cues) == 8:
            break
    return {"medianDifference": round(median(deltas), 4), "largestChanges": cues}


def timeline(root, plan_path, ffmpeg, out):
    """Compare a finished film independently of any active generation run."""
    root = root.resolve(strict=True)
    out = review.local(root, out.absolute(), exists=False)
    review.require(not out.exists(), "对照输出目录已存在，请使用新目录")
    plan_path = review.local(root, plan_path.absolute())
    digest = assemble.sha256(plan_path)
    plan = review.read_record(root, plan_path, digest)
    review.require(plan["kind"] == "timeline-comparison" and isinstance(plan["intervals"], list)
                   and len(plan["intervals"]) == quality.SHOTS, "请为二十秒历史成片提供四个五秒区间")
    recording = review.verified_file(root, plan["reference"], {".mp4", ".mov", ".webm"})
    film = review.verified_file(root, plan["film"], {".mp4"})
    reference_hash, film_hash = plan["reference"]["sha256"], plan["film"]["sha256"]
    review.require(reference_hash != film_hash, "参考录屏和历史成片需要不同的文件")
    reference = assemble.probe_video(ffmpeg, recording)
    movie = assemble.probe_video(ffmpeg, film)
    review.require(movie["frames"] == quality.SHOT_FRAMES * quality.SHOTS and movie["fps"] == quality.FPS
                   and movie["timing"]["passed"] and abs(movie["seconds"] - assemble.DURATION) <= .1,
                   "请提供完整的二十秒、每秒十六帧的历史成片")
    first = plan["referenceStartFrame"]
    review.require(type(first) is int and first >= 0 and reference["timing"]["passed"]
                   and reference["frames"] <= 10000, "请提供帧率均匀的短录屏及非负起始帧号")
    stop = first + math.ceil(assemble.DURATION * reference["fps"])
    review.require(stop <= reference["frames"], "所选起点之后不足连续二十秒")
    pairs = [{"shot": i + 1, "referenceStartSeconds": round(first / reference["fps"] + i * SECONDS, 6),
              "filmStartSeconds": i * SECONDS, "label": annotation(interval["label"], 16),
              "caption": annotation(interval["caption"], 28)}
             for i, interval in enumerate(plan["intervals"])]
    details = {"kind": "timeline-comparison", "pairs": pairs, "planSha256": digest,
               "referenceSha256": reference_hash, "filmSha256": film_hash,
               "referenceFrameRange": [first, stop], "reference": reference, "film": movie,
               "referenceChanges": changes(ffmpeg, recording, reference, first, stop),
               "filmChanges": changes(ffmpeg, film, movie, 0, movie["frames"])}
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".pet-compare-", dir=out.parent) as temp:
        folder = Path(temp)
        result = render(Path(ffmpeg).resolve(strict=True), folder, pairs, recording, [film], reference_range=(first, stop))

        def recheck():
            return (assemble.sha256(recording) == reference_hash and assemble.sha256(film) == film_hash
                    and assemble.sha256(plan_path) == digest)

        return commit_comparison(folder, out, result, ffmpeg, details, recheck)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--index", type=Path)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--comparison", type=Path)
    source.add_argument("--timeline", type=Path)
    parser.add_argument("--ffmpeg", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.timeline:
        if args.index:
            parser.error("历史成片对照不引用当前生成任务")
        receipt = timeline(review.PROJECT / "runtime", args.timeline, args.ffmpeg, args.out)
        name = "timeline-comparison.mp4"
    else:
        receipt = create(args.index or review.DEFAULT_INDEX, args.comparison.absolute(), args.ffmpeg, args.out)
        name = "action-comparison.mp4"
    print(json.dumps({"comparison": str(args.out / name), "pairs": len(receipt["pairs"]),
                      "seconds": receipt["video"]["seconds"], "forPublication": False}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (KeyError, IndexError, TypeError, ValueError, OSError, subprocess.TimeoutExpired) as error:
        sys.exit(f"Comparison failed: {error}")
