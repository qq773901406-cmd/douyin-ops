"""Make a verified five-second 16 fps edit copy from a higher-rate original.

Only local files are read. No audio from the download is included in the
edit copy. The original, workflow state and publishing manifest are untouched.
"""
import argparse
from bisect import bisect_right
from fractions import Fraction
import json
from pathlib import Path
import subprocess
import sys
import tempfile

if __package__:
    from . import assemble, quality
else:
    import assemble
    import quality


def selection(path, original):
    # Encoded packets can be reordered. Use the input index of the decoded
    # frame presented to the encoder, never the order of muxed H.264 packets.
    rows = path.read_text(encoding="utf-8").splitlines()
    if len(rows) != quality.SHOT_FRAMES:
        raise ValueError("Expected an encoder input record for every frame")
    selected, times = [], []
    for index, line in enumerate(rows):
        number, input_pts, input_base, output_pts, output_base = line.split()
        n = int(number)
        if (n < 0 or n >= original["frames"] or (not index and n != 0)
                or (index and n <= selected[-1])):
            raise ValueError("An output frame was skipped, duplicated or reordered")
        t = Fraction(int(input_pts)) * Fraction(input_base)
        if not index:
            start = t
        t -= start
        target = Fraction(index, quality.FPS)
        if (int(output_pts) * Fraction(output_base) != target or t > target
                or float(target - t) > 1 / original["fps"] + .0011
                or abs(float(t) - n / original["fps"]) > .0011):
            raise ValueError(f"Frame {index} did not come from its original time interval")
        selected.append(n)
        times.append(round(float(t), 7))
    return selected, times


FILTER = f"setpts=PTS-STARTPTS,fps={quality.FPS}:round=up,trim=end_frame={quality.SHOT_FRAMES}"


def require_original(original):
    if original["fps"] <= quality.FPS:
        raise ValueError("Only higher-rate video needs frame reduction. Never duplicate frames for low fps input")
    if not original["timing"]["passed"]:
        raise ValueError("The source has uneven presentation timestamps. Inspect the original")
    if (original["seconds"] < quality.SHOT_SECONDS
            or original["frames"] / original["fps"] < quality.SHOT_SECONDS - .001):
        raise ValueError("Five full seconds of video are required. A longer audio track cannot extend the picture")
    if (original["width"] < assemble.WIDTH or original["height"] < assemble.HEIGHT
            or original["width"] % 2 or original["height"] % 2):
        raise ValueError("Expected even dimensions of at least 468x832. Resizing the original is not allowed")


def require_copy(original, video):
    assemble.require_shot_video(video, "Edit copy")
    if (video["hasAudio"] or video["frames"] != quality.SHOT_FRAMES or abs(video["seconds"] - quality.SHOT_SECONDS) > .01
            or any(video[key] != original[key] for key in ("width", "height"))
            or abs(video["timing"]["firstSeconds"]) > .0011):
        raise ValueError("The edit copy changed the size, framing or duration")


def check_frames(ffmpeg, source, stage, indices):
    reference = assemble.samples(ffmpeg, source, select_frames=indices)
    frames = assemble.samples(ffmpeg, stage)
    match = quality.compare(reference, frames)
    movement = quality.motion(frames)
    if match["meanError"] > 1.5 or match["maxError"] > 4 or not movement["passed"]:
        raise ValueError("Edit copy did not match selected source frames or failed motion checks: "
                         + json.dumps({"comparison": match, "reasons": movement["reasons"]}))
    return match, movement


def source_entry(output, receipt, shot):
    """Return one candidate source entry. Never modify a manifest or progress."""
    report = Path(output).absolute().with_suffix(".conversion.json")
    return {"shot": shot, "path": receipt["asset"], "sha256": receipt["sha256"],
            "download": {"path": receipt["source"], "sha256": receipt["sourceSha256"]},
            "conversionReport": {"path": str(report), "sha256": assemble.sha256(report)}}


def verify_copy(ffmpeg, entry):
    """Reopen the download and compare every selected frame with the edit copy."""
    if entry.get("shot") not in (3, 4):
        raise ValueError("Only the two remote shots can have a conversion report")
    download, record = entry["download"], entry["conversionReport"]
    original = assemble.local_path(download["path"]).resolve(strict=True)
    edit = assemble.local_path(entry["path"]).resolve(strict=True)
    report = assemble.local_path(record["path"]).resolve(strict=True)
    if (len({original, edit, report}) != 3 or report.stat().st_size > 8 * 1024 * 1024
            or not all(path.is_file() for path in (original, edit, report))):
        raise ValueError("Expected separate local download, edit and conversion report")
    files = ((original, download["sha256"]), (edit, entry["sha256"]), (report, record["sha256"]))
    if any(assemble.sha256(path) != expected for path, expected in files):
        raise ValueError("Conversion files do not match the recorded SHA256")
    data = json.loads(report.read_text(encoding="utf-8-sig"))
    if (data.get("version") != 1 or data.get("audioIncluded") is not False
            or data.get("filter") != FILTER or data.get("sourceSha256") != download["sha256"]
            or data.get("sha256") != entry["sha256"]
            or assemble.local_path(data["source"]).absolute() != original
            or assemble.local_path(data["asset"]).absolute() != edit):
        raise ValueError("The conversion report is for another source or edit")
    source = assemble.probe_video(ffmpeg, original, timeline=True)
    timeline = source["timing"].pop("timelineSeconds")
    require_original(source)
    video = assemble.probe_video(ffmpeg, edit)
    require_copy(source, video)
    if data.get("original") != source or data.get("video") != video:
        raise ValueError("Download or edit timing changed after conversion")
    indices = data.get("sourceFrameIndices")
    selected = [bisect_right(timeline, i / quality.FPS) - 1 for i in range(quality.SHOT_FRAMES)]
    if (indices != selected or any(type(n) is not int for n in indices)
            or len(set(indices)) != quality.SHOT_FRAMES or indices[0] != 0
            or data.get("sourceFrameSeconds") != [timeline[n] for n in selected]):
        raise ValueError("Frame selection does not match the original presentation timestamps")
    match, movement = check_frames(ffmpeg, original, edit, indices)
    if match != data.get("comparison") or movement != data.get("motion"):
        raise ValueError("Frame comparison changed after conversion")
    if any(assemble.sha256(path) != expected for path, expected in files):
        raise ValueError("A conversion file changed during verification")
    return {"shot": entry["shot"], "sourceSha256": download["sha256"], "sha256": entry["sha256"],
            "sourceFps": source["fps"], "comparedFrames": len(indices), "passed": True,
            "sourceFrameIndices": indices, "sourceFrameSeconds": data["sourceFrameSeconds"],
            "meanError": match["meanError"], "maxError": match["maxError"]}


def prepare(ffmpeg, source, output, expected_hash=None):
    source = Path(source).resolve(strict=True)
    output = Path(output).absolute()
    report = output.with_suffix(".conversion.json")
    if not source.is_file() or source.suffix.lower() not in {".mp4", ".mov", ".webm"}:
        raise ValueError("Expected an original MP4, MOV or WebM file")
    if output.suffix.lower() != ".mp4" or not output.parent.is_dir():
        raise ValueError("Choose an MP4 path inside an existing local directory")
    if any(p.exists() or p.is_symlink() for p in (output, report)):
        raise ValueError("Refusing to overwrite an original, edit copy or report")
    digest = assemble.sha256(source)
    if expected_hash is not None and expected_hash.lower() != digest:
        raise ValueError("Original download does not match the recorded SHA256")
    original = assemble.probe_video(ffmpeg, source)
    require_original(original)
    with tempfile.TemporaryDirectory(prefix=".pet-copy-", dir=output.parent) as folder:
        stage = Path(folder) / "edit.mp4"
        mapping = Path(folder) / "frames.txt"
        filters = FILTER
        assemble.run(ffmpeg, ["-v", "error", "-xerror", "-n", *assemble.media_input(source), "-map", "0:v:0", "-map_metadata", "-1",
                              "-map_chapters", "-1", "-an", "-vf", filters, "-fps_mode", "passthrough",
                              "-stats_enc_pre", mapping, "-stats_enc_pre_fmt", "{ni} {ptsi} {tbi} {pts} {tb}",
                              "-c:v", "libx264", "-crf", 14, "-preset", "fast", "-pix_fmt", "yuv420p",
                              "-movflags", "+faststart", stage])
        indices, times = selection(mapping, original)
        video = assemble.probe_video(ffmpeg, stage)
        require_copy(original, video)
        match, movement = check_frames(ffmpeg, source, stage, indices)
        if digest != assemble.sha256(source):
            raise ValueError("Source changed during frame reduction")
        receipt = {"version": 1, "source": str(source), "sourceSha256": digest, "original": original,
                   "asset": str(output), "sha256": assemble.sha256(stage), "video": video,
                   "filter": filters, "audioIncluded": False, "sourceFrameIndices": indices,
                   "sourceFrameSeconds": times, "comparison": match, "motion": movement,
                   "visualReviewPerformed": False}
        staged_report = Path(folder) / "conversion.json"
        staged_report.write_text(json.dumps(receipt, ensure_ascii=False, indent=2), encoding="utf-8")
        assemble.publish_files([(stage, output), (staged_report, report)])
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--sha256", help="Expected original download checksum")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--ffmpeg", type=Path, required=True)
    parser.add_argument("--shot", type=int, choices=(3, 4),
                        help="Print a candidate manifest entry, leaving the workflow unchanged")
    args = parser.parse_args()
    if not args.ffmpeg.is_file():
        parser.error("FFmpeg executable does not exist")
    if args.shot is not None and not args.sha256:
        parser.error("--shot requires the original --sha256")
    receipt = prepare(args.ffmpeg, args.source, args.out, args.sha256)
    print(json.dumps(source_entry(args.out, receipt, args.shot) if args.shot else receipt, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, ZeroDivisionError, subprocess.TimeoutExpired) as error:
        sys.exit(f"Frame reduction failed: {error}")
