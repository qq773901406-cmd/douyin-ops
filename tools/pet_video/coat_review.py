"""Pair a recorded excerpt with a tracked-coat preview for frame-accurate review.

Both panes come from the same decoded frame. The HTML works offline and the
side-by-side MP4 can be watched separately. Neither output is a release.
"""
import argparse
import hashlib
import json
import math
from pathlib import Path
import re
import subprocess
import sys
import tempfile

if __package__:
    from . import assemble, coat, compare, review
else:
    import assemble
    import coat
    import compare
    import review

require = review.require
TEMPLATE = Path(__file__).with_name("coat_review.html")


def flank_track(tracks):
    """Recompute the plan's linear side markings without loading the video."""
    result = {}
    for track in tracks:
        if "flank" not in track:
            continue
        data = track["flank"]
        keys = data["anchors"]
        for a, b in zip(keys, keys[1:]):
            for n in range(a[0], b[0]):
                fraction = (n-a[0])/(b[0]-a[0])
                expected = [x+(y-x)*fraction for x, y in zip(a[1:], b[1:])]
                result[n] = data["crop"], expected
        result[keys[-1][0]] = data["crop"], keys[-1][1:]
    return result


def check_report(plan, digest, report):
    require(isinstance(report, dict) and isinstance(report.get("preview"), dict)
            and isinstance(report.get("tracking"), dict) and isinstance(report["tracking"].get("frames"), list)
            and report.get("kind") == "tracked-coat-preview" and report.get("forPublication") is False
            and report.get("planSha256") == digest and report.get("sourceSha256") == plan["source"]["sha256"]
            and report.get("referenceSha256") == plan["reference"]["sha256"]
            and report.get("range") == plan["range"] and report["preview"].get("file") == "coat-preview.mp4"
            and isinstance(report["preview"].get("sha256"), str)
            and re.fullmatch("[0-9a-f]{64}", report["preview"]["sha256"]),
            "预览、方案或录屏不属于同一次调色")
    require(report.get("proceduralTexture", False) is any(t.get("texture") for t in plan["tracks"])
            and report.get("lookSha256") == plan.get("look", {}).get("sha256"), "纹理说明或取色参考不符")
    require(all(report.get(name, False) is plan.get(name, False)
                for name in ("balanceCoat", "naturalEyes", "followEyelids", "matchCap")),
            "虹膜、眼睑或额头的处理方式与计划不符")
    require(report.get("projectedStrands", False) is any(t.get("strands") for t in plan["tracks"]),
            "毛束渲染说明与计划不符")
    if "matte" in plan:
        require(isinstance(report.get("matte"), dict)
                and report["matte"].get("reportSha256") == plan["matte"]["sha256"]
                and report["tracking"].get("matteExteriorUnchangedBeforeEncoding") is True,
                "缺少蒙版绑定或蒙版外检查")
    else:
        require(report.get("matte") is None, "预览意外带有蒙版")
    portrait = report.get("portrait")
    if "portrait" in plan:
        count = sum(t["anchors"][-1][0]-t["anchors"][0][0]+1 for t in plan["tracks"] if t["kind"] == "face")
        require(report.get("version") == 5 and isinstance(portrait, dict)
                and portrait.get("reportSha256") == plan["portrait"]["sha256"]
                and all(isinstance(portrait.get(k), str) and re.fullmatch("[a-f0-9]{64}", portrait[k])
                        for k in ("motionSha256", "decoder"))
                and isinstance(portrait.get("model"), str) and re.fullmatch("[a-f0-9]{40}", portrait["model"])
                and portrait.get("frames") == count and type(portrait.get("unique")) is int
                and type(portrait.get("measured")) is int and 1 <= portrait["unique"] <= count
                and 1 <= portrait["measured"] <= count, "三维换猫记录缺失或与预览不符")
    else:
        require(portrait is None, "调色预览意外带有生成画面")
    first, end = plan["range"]
    records = report["tracking"]["frames"]
    schedule = {n: track["kind"] for track in plan["tracks"]
                for n in range(track["anchors"][0][0], track["anchors"][-1][0]+1)}
    flanks = flank_track(plan["tracks"])
    require(not flanks or "matte" in plan, "侧身毛色需要经过校验的蒙版")
    w, h = plan["size"]
    require(len(records) == end-first and report["tracking"]["fixedLumaAndChromaUnchangedBeforeEncoding"] is True,
            "缺少逐帧保护区检查")
    for index, item in enumerate(records):
        require(isinstance(item, dict) and "kind" in item and item["kind"] == schedule.get(first+index)
                and type(item.get("frame")) is int and item["frame"] == first+index
                and isinstance(item.get("points"), list), "帧序或跟踪类型与方案不符")
        expected = {"face": 10, "cap": 5, None: 0}.get(item.get("kind"))
        depth = item.get("depth")
        chroma = item.get("chromaBlocksChanged", 0)
        details = item.get("portrait")
        side = item.get("flank")
        if item["frame"] in flanks:
            (left, top, right, bottom), location = flanks[item["frame"]]
            require(isinstance(side, dict) and type(side.get("pixels")) is int
                    and 0 <= side["pixels"] <= (right-left)*(bottom-top)
                    and isinstance(side.get("points"), list) and len(side["points"]) == 5
                    and all(coat.number(x) and abs(x-y) <= .001 for x, y in zip(side["points"], location))
                    and (location[4] > 0 or side["pixels"] == 0), "侧身毛色统计或跟踪点不正确")
        else:
            require(side is None, "侧身毛色范围与计划不一致")
        if portrait and item.get("kind") == "face":
            require(isinstance(details, dict) and type(details.get("pixels")) is int
                    and 0 <= details["pixels"] <= w*h and isinstance(details.get("visible"), list)
                    and coat.number(details.get("motionBlur", 0)) and 0 <= details.get("motionBlur", 0) <= 1
                    and len(details["visible"]) == 2 and all(coat.number(v) and 0 <= v <= 1 for v in details["visible"]),
                    "缺少正脸帧的遮挡或生成区域资料")
        else:
            require(details is None, "非换猫帧意外带有三维合成数据")
        require(len(item["points"]) == expected
                and all(coat.number(v) for v in item["points"]) and type(item.get("lumaChanged")) is int
                and (depth is None or item.get("kind") == "face" and coat.number(depth) and .2 <= depth <= 1.95)
                and type(chroma) is int and 0 <= chroma <= w*h//4
                and 0 <= item["lumaChanged"] <= w*h, "跟踪点或帧号无效")


def check_portrait_track(root, plan, report):
    """Bind the review to the sealed pose record without opening any model or RGB cache."""
    if "portrait" not in plan:
        return
    from . import matte_io, portrait
    spec = plan["portrait"]
    path = review.verified_file(root, spec, {".json"})
    sealed = review.read_record(root, path, spec["sha256"])
    portrait.validate_header(sealed, plan, "pet-portrait-plates")
    require(report["matte"].get("geometrySha256") == matte_io.geometry_hash(plan),
            "换猫选区和跟踪数据没有绑定到同一份方案")
    details = report["portrait"]
    require(sealed.get("kind") == "pet-portrait-plates" and sealed.get("version") == 1
            and sealed.get("forPublication") is False and sealed.get("range") == plan["range"]
            and all(sealed.get(k) == report[k] for k in ("sourceSha256", "referenceSha256"))
            and all(sealed.get(k) == details[k] for k in ("motionSha256", "model", "decoder"))
            and isinstance(sealed.get("frames"), list) and len(sealed["frames"]) == details["frames"],
            "三维换猫资料和合成版本不一致")
    frames = [item for item in report["tracking"]["frames"] if item["kind"] == "face"]
    require(all(isinstance(item, dict) and item.get("frame") == row["frame"]
                and item.get("tracking") == row["points"] and type(item.get("measured")) is bool
                and isinstance(item.get("key"), str) for item, row in zip(sealed["frames"], frames))
            and sum(item["measured"] for item in sealed["frames"]) == details["measured"]
            and len({item["key"] for item in sealed["frames"]}) == details["unique"],
            "三维换猫的跟踪点或眼位统计与合成版本不一致")


def read_marks(plan, data):
    """No titles from user data are passed to FFmpeg, HTML or ASS as markup."""
    marks = data.get("marks")
    require(data.get("sourceSha256") == plan["source"]["sha256"]
            and isinstance(marks, list) and 0 < len(marks) <= 80, "检查点未绑定录屏")
    first, end = plan["range"]
    w, h = plan["size"]
    previous = first-1
    checked = []
    for item in marks:
        n, xy = item["frame"], item["focus"]
        require(type(n) is int and previous < n < end and coat.integers(xy, 2)
                and 0 <= xy[0] < w and 0 <= xy[1] < h, "检查点位置或顺序无效")
        checked.append({"frame": n-first, "focus": xy, "label": compare.annotation(item["label"], 30),
                        "note": compare.annotation(item["note"], 240)})
        previous = n
    return checked


def layout(plan):
    w, h = plan["size"]
    margin, header = max(4, 2*round(w/144)), max(32, 2*round(w/15))
    return {"width": w, "height": h, "left": margin, "right": w+margin*3, "top": header,
            "canvasWidth": 2*w+4*margin, "canvasHeight": h+2*header}


def labels(plan, box):
    w, h, pad, top = box["width"], box["height"], box["left"], box["top"]
    header = compare.subtitles([]).replace("PlayResX: 1024", f'PlayResX: {box["canvasWidth"]}')
    header = header.replace("PlayResY: 1096", f'PlayResY: {box["canvasHeight"]}')
    first, end = plan["range"]
    frames = end-first
    seconds = frames/plan["fps"]
    duration = math.ceil(seconds)
    finish = f"0:{duration//60:02d}:{duration%60:02d}.00"

    def caption(x, y, text, size, color):
        style = rf"{{\an5\pos({x},{y})\fs{size}\1c&H{color}&}}"
        return f"Dialogue: 0,0:00:00.00,{finish},Main,,0,0,0,,{style}{text}\n"

    size = min(w//9, round(top*.405))
    sound = "保留录屏声音" if plan["sound"] == "source" else "静音"
    method = "调色与细毛" if any(t.get("texture") for t in plan["tracks"]) else "局部调色"
    if "portrait" in plan:
        method = "局部换猫"
    return (header + caption(pad+w//2, top//2, "原录屏", size, "DCE2D8")
            + caption(box["right"]+w//2, top//2, method, size, "9AF6CB")
            + caption(box["canvasWidth"]//2, top+h+top//2, f"{seconds:g} 秒   /   {frames} 帧   ·   {sound}   ·   审片用",
                      min(w//12, round(top*.348)), "DFE5DB"))


def render_pair(ffmpeg, tmp, source, edited, plan, box):
    video = tmp / "color-comparison.mp4"
    (tmp / "labels.ass").write_text(labels(plan, box), encoding="utf-8-sig")
    start, end = plan["range"]
    w, pad, top = box["width"], box["left"], box["top"]
    filters = [
        f"[0:v:0]trim=start_frame={start}:end_frame={end},setpts=PTS-STARTPTS,fps={plan['fps']},setsar=1[l]",
        f"[1:v:0]setpts=PTS-STARTPTS,fps={plan['fps']},setsar=1[r]",
        f"[l]pad=iw+{pad*2}:ih:{pad}:0:color=0x121A19[a]",
        f"[r]pad=iw+{pad*2}:ih:{pad}:0:color=0x121A19[b]",
        f"[a][b]hstack=inputs=2:shortest=1,pad=iw:ih+{top*2}:0:{top}:color=0x121A19,"
        f"drawbox=x={pad}:y={top-4}:w={w}:h=3:c=0x879D93:t=fill,"
        f'drawbox=x={box["right"]}:y={top-4}:w={w}:h=3:c=0xCBF69A:t=fill,ass=labels.ass,{coat.TAG_709}[out]']
    sound = ["-map", "1:a:0", "-c:a", "copy"] if plan["sound"] == "source" else ["-an"]
    assemble.run(ffmpeg, [*coat.CHECK, *assemble.media_input(source), *assemble.media_input(edited),
        "-filter_complex", ";".join(filters), "-map", "[out]", *sound,
        "-map_metadata", "-1", "-map_chapters", "-1", "-c:v", "libx264", "-preset", "fast", "-crf", 14,
        "-pix_fmt", "yuv420p", "-fps_mode", "passthrough", *coat.COLOR, "-movflags", "+faststart", video],
        timeout=600, cwd=tmp)
    return video


def check_pixels(ffmpeg, path, ref, vf, crop):
    """Check all frames, so a mistimed cut or an accidental swapped pane fails."""
    import numpy as np
    def luminance(file, part):
        args = [*coat.CHECK, *assemble.media_input(file), "-map", "0:v:0", "-an", "-vf",
                part+"scale=144:240:flags=area,format=yuv420p,extractplanes=y",
                "-fps_mode", "passthrough", "-f", "rawvideo", "-"]
        raw = assemble.run(ffmpeg, args, binary=True).stdout
        return np.frombuffer(raw, np.uint8).reshape(-1, 144*240)

    expected = luminance(ref, vf)
    result = luminance(path, crop)
    require(expected.shape == result.shape, "对照片段帧数有差异")
    errors = np.abs(expected.astype(np.int16) - result).mean(axis=1)
    require(float(errors.max()) < 2, "对照片段与原画面不一致")
    return {"frames": len(errors), "mean": round(float(errors.mean()), 5), "worst": round(float(errors.max()), 5),
            "worstFrame": int(errors.argmax())}


def audio_digest(ffmpeg, path):
    data = assemble.run(ffmpeg, [*coat.CHECK, *assemble.media_input(path), "-map", "0:a:0",
                        "-c:a", "copy", "-f", "adts", "-"], binary=True).stdout
    require(len(data) > 0, "对照片中没有声音")
    return hashlib.sha256(data).hexdigest()


def stills(ffmpeg, video, marks, box):
    """Real comparison frames stay available when hidden tabs defer loading video."""
    indices = sorted({0, *(item["frame"] for item in marks)})
    expression = "+".join(f"eq(n\\,{i})" for i in indices)
    # Keep the same geometry as the video. Cap the total size for large input.
    width = min(1280, box["canvasWidth"])
    vf = f"select={expression},scale={width}:-2:in_color_matrix=bt709:out_color_matrix=bt601:out_range=full"
    with tempfile.TemporaryDirectory(dir=video.parent, prefix="keyframes-") as folder:
        pattern = Path(folder) / "%03d.jpg"
        assemble.run(ffmpeg, [*coat.CHECK, *assemble.media_input(video), "-map", "0:v:0", "-an",
            "-vf", vf, "-frames:v", len(indices), "-fps_mode", "passthrough", "-q:v", "3",
            "-start_number", "0", pattern])
        images = {n: review.image_url((Path(folder) / f"{i:03d}.jpg").read_bytes()) for i, n in enumerate(indices)}
        require(sum(map(len, images.values())) < 48*1024*1024, "检查点截图过多，请减少数量")
        return images


def mask_paths(luma, limit=1400):
    """Contours for an offline overlay. Encode geometry only, no extra player."""
    import cv2 as cv
    import numpy as np
    # Neutral luma is 16. A minimum visibility of 15% keeps feather noise
    # from obscuring the actual boundary, especially behind subtitles.
    contours, _ = cv.findContours((luma >= 49).astype(np.uint8), cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE)
    paths, total, clipped = [], 0, False
    for contour in sorted(contours, key=cv.contourArea, reverse=True):
        if cv.contourArea(contour) < 5:
            continue
        points = cv.approxPolyDP(contour, .84, True).reshape(-1, 2)
        if len(points) < 3:
            continue
        if total+len(points) > limit:
            clipped = True
            break
        paths.append(points.ravel().tolist())
        total += len(points)
    return paths, clipped


def overlay_tracks(ffmpeg, root, plan, report, temp):
    if "matte" not in plan:
        return None
    import numpy as np
    if __package__:
        from . import matte_io
    else:
        raise ValueError("使用蒙版对照时请运行 python -m tools.pet_video.coat_review")
    decoded, binding = matte_io.read(ffmpeg, root, plan, temp)
    require(binding["sha256"] == report["matte"]["sha256"], "预览不是使用这份蒙版生成的")
    w, h = plan["size"]
    rows = []
    flanks = flank_track(plan["tracks"])
    with decoded.open("rb") as stream:
        for item in report["tracking"]["frames"]:
            mask = np.frombuffer(stream.read(w*h), np.uint8).reshape(h, w)
            stream.seek(w*h//2, 1)
            pixels = int(np.count_nonzero(mask > 16))
            require(item["lumaChanged"] <= pixels, "蒙版区域小于记录中的调色范围")
            if item["frame"] in flanks:
                (left, top, right, bottom), _ = flanks[item["frame"]]
                visible = int(np.count_nonzero(mask[top:bottom, left:right] > 16))
                require(item["flank"]["pixels"] <= visible, "侧身调整范围超出蒙版")
            paths, clipped = mask_paths(mask)
            rows.append({"paths": paths, "pixels": pixels, "clipped": clipped})
    return rows


def write_html(path, report, box, marks, snapshots, outlines=None):
    content = TEMPLATE.read_text(encoding="utf8")
    require(content.count("__COAT_DATA__") == 1, "审片页模板不完整")
    video = report["video"]
    fields = ("frame", "kind", "points", "lumaChanged", "chromaBlocksChanged", "depth", "portrait", "flank")
    data = {"box": box, "marks": marks, "first": report["range"][0], "fps": video["fps"],
            "texture": report.get("proceduralTexture", False), "outlines": outlines,
            "strands": report.get("projectedStrands", False),
            "portrait": bool(report.get("portrait")),
            "masked": bool(report.get("matte")), "naturalEyes": report.get("naturalEyes", False),
            "audio": video["hasAudio"], "hash": report["preview"]["sha256"], "stills": snapshots,
            "frames": [{key: item.get(key) for key in fields} for item in report["tracking"]["frames"]]}
    plain = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")).replace("<", "\\u003c")
    path.write_text(content.replace("__COAT_DATA__", plain), encoding="utf8")


def build(ffmpeg, plan_path, report_path, marks_path, out):
    root = (review.PROJECT / "runtime").resolve(strict=True)
    target = review.local(root, out.absolute(), exists=False)
    require(not target.exists(), "请指定新的对照目录")
    paths = [review.local(root, path.absolute()) for path in (plan_path, report_path, marks_path)]
    hashes = [assemble.sha256(path) for path in paths]
    plan, report, annotations = [review.read_record(root, path, digest) for path, digest in zip(paths, hashes)]
    coat.validate(plan)
    check_report(plan, hashes[0], report)
    check_portrait_track(root, plan, report)
    source = review.verified_file(root, plan["source"], {".mp4", ".mov", ".mkv"})
    preview = review.verified_file(root, {"path": paths[1].with_name("coat-preview.mp4"),
                                        "sha256": report["preview"]["sha256"]}, {".mp4"})
    marks = read_marks(plan, annotations)
    coat.check_video(assemble.probe_video(ffmpeg, source), plan, source=True)
    coat.check_video(assemble.probe_video(ffmpeg, preview), plan)
    box = layout(plan)
    require(box["canvasWidth"] <= 8192 and box["canvasHeight"] <= 4608, "对照画面过大")
    first, stop = plan["range"]
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix="compare-") as folder:
        tmp = Path(folder)
        video = render_pair(ffmpeg, tmp, source, preview, plan, box)
        stats = assemble.probe_video(ffmpeg, video)
        coat.check_video(stats, {**plan, "size": [box["canvasWidth"], box["canvasHeight"]]})
        coat.inspect_colors(ffmpeg, video, stop-first, fps=plan["fps"])
        def crop(side):
            return f'crop={box["width"]}:{box["height"]}:{box[side]}:{box["top"]},'
        checks = {"left": check_pixels(ffmpeg, video, source, f"trim=start_frame={first}:end_frame={stop},", crop("left")),
                  "right": check_pixels(ffmpeg, video, preview, "", crop("right"))}
        if stats["hasAudio"]:
            checks["aacSha256"] = audio_digest(ffmpeg, video)
            require(checks["aacSha256"] == audio_digest(ffmpeg, preview), "对照视频未保留预览的声音")
        require([assemble.sha256(path) for path in paths] == hashes and assemble.sha256(source) == report["sourceSha256"]
                and assemble.sha256(preview) == report["preview"]["sha256"], "制作对照期间输入有变化")
        page, receipt = tmp/"index.html", tmp/"comparison.json"
        outlines = overlay_tracks(ffmpeg, root, plan, report, tmp)
        write_html(page, report, box, marks, stills(ffmpeg, video, marks, box), outlines)
        record = {"kind": "local-coat-comparison", "forPublication": False, "video": stats, "checks": checks,
                  "planSha256": hashes[0], "reportSha256": hashes[1], "marksSha256": hashes[2],
                  "maskOutlineFrames": len(outlines or []),
                  "sourceSha256": report["sourceSha256"], "previewSha256": report["preview"]["sha256"],
                  "sha256": assemble.sha256(video), "pageSha256": assemble.sha256(page), "marks": marks, "box": box}
        receipt.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf8")
        target.mkdir(exist_ok=False)
        assemble.publish_files([(p, target / p.name) for p in (video, page, receipt)])
    return record


def main():
    parser = argparse.ArgumentParser(description="同帧对照局部调色与录屏，生成离线审片页")
    for key in ("ffmpeg", "plan", "report", "marks", "out"):
        parser.add_argument("--" + key, type=Path, required=True)
    args = parser.parse_args()
    try:
        record = build(args.ffmpeg, args.plan, args.report, args.marks, args.out)
        print(json.dumps({key: record[key] for key in ("video", "checks", "sha256")}, ensure_ascii=False))
    except (ValueError, OSError, KeyError, TypeError, ImportError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
