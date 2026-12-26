"""Export a frame-matched video, comparison and mask window from a local preview."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile

from . import assemble, coat, coat_review, matte_io, review

require = review.require


def validate_window(plan, frames, rect):
    require(coat.integers(frames, 2)
            and plan["range"][0] <= frames[0] < frames[1] <= plan["range"][1],
            "请使用原片帧号，在已渲染范围内选择连续片段")
    require(coat.valid_rect(rect, *plan["size"]) and all(n % 2 == 0 for n in rect)
            and min(rect[2]-rect[0], rect[3]-rect[1]) >= 32, "裁切区域越界或未对齐 4:2:0 像素块")
    return {"range": list(frames), "size": [rect[2]-rect[0], rect[3]-rect[1]],
            "fps": plan["fps"], "sound": plan["sound"]}


def filters(first, end, rect):
    x, y, r, b = rect
    return f"trim=start_frame={first}:end_frame={end},crop={r-x}:{b-y}:{x}:{y},setpts=PTS-STARTPTS,setsar=1"


def render_window(ffmpeg, file, recipe, out, fps, *, original=None, copy_from=None, other=None):
    args = [*coat.CHECK, *assemble.media_input(file)]
    if other:
        args += assemble.media_input(other)
    if copy_from:
        args += assemble.media_input(copy_from)
    # Inputs have already passed the CFR and frame-sequence checks.
    # setpts clears frame durations in some FFmpeg releases. Write each
    # frame's duration explicitly, including the very last silent frame.
    if other:
        # hstack already consumes two synchronized, duration-tagged clips.
        # An additional fps filter would drop the last frame at EOF.
        args += ["-filter_complex", "[0:v:0][1:v:0]hstack=inputs=2,"+coat.TAG_709+"[pair]", "-map", "[pair]"]
    else:
        args += ["-map", "0:v:0", "-vf", recipe+f",fps={fps},"+coat.TAG_709]
    if original:
        args += ["-map", "0:a:0", "-af", coat.audio_window(original)[2], "-c:a", "aac", "-b:a", "160k"]
    elif copy_from:
        args += ["-map", "2:a:0" if other else "1:a:0", "-c:a", "copy"]
    else:
        args += ["-an"]
    assemble.run(ffmpeg, [*args, "-map_metadata", "-1", "-map_chapters", "-1",
                          "-c:v", "libx264", "-preset", "fast", "-crf", "11", "-threads", "3",
                          "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", *coat.COLOR,
                          "-movflags", "+faststart", out], timeout=600)


def build(ffmpeg, plan_path, report_path, frames, crop, out):
    root = (review.PROJECT / "runtime").resolve(strict=True)
    target = review.local(root, out.absolute(), exists=False)
    require(not target.exists(), "请使用新的对照片段目录")
    inputs = [review.local(root, p.absolute()) for p in (plan_path, report_path)]
    hashes = [assemble.sha256(p) for p in inputs]
    plan, report = [review.read_record(root, p, digest) for p, digest in zip(inputs, hashes)]
    coat.validate(plan)
    coat_review.check_report(plan, hashes[0], report)
    coat_review.check_portrait_track(root, plan, report)
    crop = [0, 0, *plan["size"]] if crop is None else crop
    config = validate_window(plan, frames, crop)
    a, b = frames
    start = plan["range"][0]
    w, h = config["size"]
    audio = config["sound"] == "source"
    source = review.verified_file(root, plan["source"], {".mp4", ".mov", ".mkv"})
    edited = review.verified_file(root, {"path": inputs[1].parent/"coat-preview.mp4",
                                        "sha256": report["preview"]["sha256"]}, {".mp4"})
    coat.check_video(assemble.probe_video(ffmpeg, source), plan, source=True)
    coat.check_video(assemble.probe_video(ffmpeg, edited), plan)
    original_filter = filters(a, b, crop)
    local_filter = filters(a-start, b-start, crop)
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix="excerpt-") as folder:
        tmp = Path(folder)
        src, preview, pair = tmp/"recording.mp4", tmp/"preview.mp4", tmp/"comparison.mp4"
        fps = config["fps"]
        render_window(ffmpeg, source, original_filter, src, fps, original=config if audio else None)
        render_window(ffmpeg, edited, local_filter, preview, fps, copy_from=src if audio else None)
        render_window(ffmpeg, src, None, pair, fps, copy_from=src if audio else None, other=preview)
        results = {}
        files = [src, preview, pair]
        for item in files:
            info = assemble.probe_video(ffmpeg, item)
            coat.check_video(info, {**config, "size": [w*2, h]} if item == pair else config)
            coat.inspect_colors(ffmpeg, item, b-a, fps=fps)
            results[item.name] = {"sha256": assemble.sha256(item), "video": info}
        windows = [(src, source, original_filter+",", ""), (preview, edited, local_filter+",", ""),
                   (pair, src, "", f"crop={w}:{h}:0:0,"), (pair, preview, "", f"crop={w}:{h}:{w}:0,")]
        checks = {name: coat_review.check_pixels(ffmpeg, *args)
                  for name, args in zip(("source", "preview", "left", "right"), windows)}
        if audio:
            hashes_audio = [coat_review.audio_digest(ffmpeg, item) for item in files]
            require(len(set(hashes_audio)) == 1, "原片、预览和并排视频的音频数据不同")
            checks["aacSha256"] = hashes_audio[0]
            checks["audio"] = coat.verify_sound(coat.read_sound(ffmpeg, source, config, output=False),
                                                coat.read_sound(ffmpeg, pair, config, output=True))
        if "matte" in plan:
            raw, binding = matte_io.read(ffmpeg, root, plan, tmp)
            require(binding["sha256"] == report["matte"]["sha256"], "蒙版与该预览不一致")
            w0, h0 = plan["size"]
            cut, mask = tmp/"cut.yuv", tmp/matte_io.NAME
            assemble.run(ffmpeg, [*coat.CHECK, "-f", "rawvideo", "-pixel_format", "yuv420p",
                                   "-video_size", f"{w0}x{h0}", "-framerate", plan["fps"], *coat.COLOR, "-i", raw,
                                   "-vf", local_filter, *coat.RAW, cut])
            matte_io.encode(ffmpeg, cut, mask, config)
            sha = assemble.sha256(cut)
            verified = matte_io.verify(ffmpeg, mask, tmp/"mask-check.yuv", config, sha)
            results[mask.name] = {"sha256": assemble.sha256(mask), "decodedSha256": sha, "video": verified}
            files.append(mask)
        require([assemble.sha256(p) for p in inputs] == hashes and assemble.sha256(source) == plan["source"]["sha256"]
                and assemble.sha256(edited) == report["preview"]["sha256"], "导出期间原片或预览发生了变化")
        log = {"kind": "aligned-pet-excerpt", "forPublication": False, "planSha256": hashes[0],
               "reportSha256": hashes[1], "sourceSha256": plan["source"]["sha256"],
               "previewSha256": report["preview"]["sha256"], "range": frames, "crop": crop, "checks": checks,
               "frames": b-a, "fps": config["fps"], "files": results}
        receipt = tmp/"excerpt.json"
        receipt.write_text(json.dumps(log, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf8")
        target.mkdir(exist_ok=False)
        assemble.publish_files([(p, target/p.name) for p in [*files, receipt]])
    return log


def main():
    parser = argparse.ArgumentParser(description="按已验证预览截取同帧、同声的原片和效果对照")
    for name in ("plan", "report", "ffmpeg", "out"):
        parser.add_argument("--"+name, type=Path, required=True)
    parser.add_argument("--frames", type=int, nargs=2, required=True, metavar=("START", "END"))
    parser.add_argument("--crop", type=int, nargs=4, metavar=("LEFT", "TOP", "RIGHT", "BOTTOM"))
    args = parser.parse_args()
    try:
        info = build(args.ffmpeg, args.plan, args.report, args.frames, args.crop, args.out)
        print(json.dumps(info["checks"], ensure_ascii=False))
    except (ValueError, OSError, TypeError, KeyError, ImportError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
