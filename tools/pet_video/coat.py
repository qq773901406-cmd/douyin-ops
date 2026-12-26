"""Render and verify a local, motion-matched coat or animal portrait preview.

This tool has no provider, credentials, publishing or project state integration.
It reads a tracked-coat plan and writes into a new local review folder.
"""
import argparse
from contextlib import contextmanager, nullcontext
from functools import lru_cache
import json
import math
from pathlib import Path
import re
import subprocess
import sys
import tempfile

if __package__:
    from . import assemble, review
else:
    import assemble
    import review

require = review.require
COLOR = ["-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"]
TAG_709 = "setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709"
RAW = ["-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo"]
CHECK = ["-v", "error", "-xerror", "-n"]
SAMPLE_RATE = 48000


def number(value):
    return type(value) in (int, float) and math.isfinite(value)


def integers(row, length):
    return isinstance(row, list) and len(row) == length and all(type(x) is int for x in row)


def valid_rect(rect, w, h):
    return integers(rect, 4) and 0 <= rect[0] < rect[2] <= w and 0 <= rect[1] < rect[3] <= h


def check_picks(picks):
    for points in picks.values():
        require(isinstance(points, list) and 0 < len(points) <= 48
                and all(integers(pair, 2) and min(pair) >= 0 for pair in points), "参考取色点无效")


def validate(plan):
    require(isinstance(plan, dict) and plan.get("kind") == "tracked-coat", "需要局部调色方案")
    require(all(isinstance(plan.get(k), dict) for k in ("source", "reference", "swatches")),
            "缺少录屏、参考图或取色点")
    require(integers(plan.get("size"), 2) and integers(plan.get("range"), 2), "画幅和帧区间必须为整数")
    w, h = plan["size"]
    first, end = plan["range"]
    fps = plan.get("fps")
    require(type(fps) is int and 1 <= fps <= 60 and 0 <= first < end and end-first <= fps*60,
            "需指定整数帧率和最长 60 秒的连续区间")
    require(all(32 <= x <= 4096 and x % 2 == 0 for x in (w, h)) and w*h*(end-first) <= 2_000_000_000,
            "需要偶数宽高的短片，临时文件过大时请缩短区间")
    require(plan.get("sound") in ("source", "silent"), "请选择保留源声音或静音")
    require(type(plan.get("naturalEyes", False)) is bool, "虹膜明暗跟随选项需要布尔值")
    require(type(plan.get("followEyelids", False)) is bool and
            (not plan.get("followEyelids") or "portrait" in plan), "近景眼睑跟随需要布尔值和三维画面记录")
    require(type(plan.get("matchCap", False)) is bool and (not plan.get("matchCap") or
            "look" in plan and "matte" in plan), "背面毛色匹配需要外观取色参考和蒙版")
    require(type(plan.get("balanceCoat", False)) is bool and (not plan.get("balanceCoat") or "look" in plan),
            "毛色明暗平衡需要外观取色参考")
    if "matte" in plan:
        matte = plan["matte"]
        require(isinstance(matte, dict) and isinstance(matte.get("path"), str)
                and isinstance(matte.get("sha256"), str) and re.fullmatch("[a-f0-9]{64}", matte["sha256"]),
                "请绑定分割蒙版记录和校验值")
    if "portrait" in plan:
        portrait = plan["portrait"]
        require("matte" in plan and isinstance(portrait, dict) and portrait.keys() == {"path", "sha256"}
                and isinstance(portrait["path"], str) and portrait["path"]
                and isinstance(portrait["sha256"], str) and re.fullmatch("[a-f0-9]{64}", portrait["sha256"]),
                "局部换猫需要同时绑定蒙版和三维画面记录")
    swatches = plan["swatches"]
    require({"eye", "mask", "cap"} <= swatches.keys() <= {"eye", "mask", "cap", "cream"}, "取色分区不完整")
    check_picks(swatches)
    if "look" in plan:
        look = plan["look"]
        require(isinstance(look, dict) and isinstance(look.get("swatches"), dict)
                and look["swatches"].keys() == {"brow", "ear", "cheek"}, "外观参考图需标出眉毛上方、耳尖和脸颊")
        check_picks(look["swatches"])
    protect = plan.get("protect", {})
    fields = {"rectangles", "glyphs", "pink", "scrollingText", "circles"}
    require(isinstance(protect, dict) and protect.keys() <= fields, "未知保护区类型")
    for field, rects in protect.items():
        require(isinstance(rects, list) and len(rects) <= 128, "保护区数量异常")
        for rect in rects:
            if field == "circles":
                require(integers(rect, 3) and 0 <= rect[0] < w and 0 <= rect[1] < h and 0 < rect[2] <= max(w, h),
                        "圆形保护区越界")
            elif field == "scrollingText":
                require(integers(rect, 2) and 0 <= rect[0] < rect[1] <= h, "滚动文字区域越界")
            else:
                require(valid_rect(rect, w, h), "矩形区域越界")
                require(field == "rectangles" or (rect[2]-rect[0])*(rect[3]-rect[1]) <= 100_000,
                        "静态文字或图标保护区过大")
    tracks = plan.get("tracks")
    require(isinstance(tracks, list) and 0 < len(tracks) <= end-first, "缺少跟踪区间")
    require("portrait" not in plan or any(isinstance(t, dict) and t.get("kind") == "face" for t in tracks),
            "局部换猫需要至少一个正脸镜头")
    last = first-1
    for track in tracks:
        require(isinstance(track, dict) and track.get("kind") in ("face", "cap"), "未知跟踪类型")
        strength = track.get("strength", 1)
        require(number(strength) and 0 <= strength <= 1, "强度应介于 0 和 1 之间")
        face = track["kind"] == "face"
        texture = track.get("texture", 0)
        require(number(texture) and 0 <= texture <= 1 and (texture == 0 or (face and "look" in plan)),
                "细毛强度应介于 0 和 1 之间，仅支持含外观参考的正脸镜头")
        strands = track.get("strands", 0)
        require(number(strands) and 0 <= strands <= 1 and (not strands or (face and "look" in plan
                and "matte" in plan and "cream" in swatches and max(w, h) <= 2160)),
                "立体毛束仅适用于有奶白取色、外观参考和蒙版的正脸镜头，长边最大 2160")
        keys = track.get("anchors")
        require(isinstance(keys, list) and keys, "缺少关键帧")
        for key in keys:
            require(isinstance(key, list) and len(key) == (11 if face else 6)
                    and all(number(x) for x in key), "关键帧格式不对")
            require(type(key[0]) is int and last < key[0] < end, "关键帧必须严格递增，不能越界或重叠")
            last = key[0]
            # A face can enter and leave the frame. Do not clip its geometry.
            points, radii = (key[1:7], key[7:]) if face else (key[1:3], key[3:5])
            require(all(-dim <= pos <= 2*dim for dim, pos in zip((w, h)*3, points))
                    and all(1 <= x <= max(w, h) for x in radii), "跟踪点或半径异常")
            require(key[3]-key[1] >= 12 if face else 0 <= key[5] <= 1, "左右眼顺序或深色区域强度异常")
        zones = track.get("exclusions", [])
        require(isinstance(zones, list) and len(zones) <= 128
                and all(valid_rect(zone, w, h) for zone in zones), "镜头单独保护区越界")
        limits = track.get("limits", [])
        require(isinstance(limits, list) and (face or not limits) and (not strands or limits),
                "只可为正脸标注额头高度，使用毛束时需要高度")
        previous = keys[0][0]-1
        for point in limits:
            require(isinstance(point, list) and len(point) == 2 and type(point[0]) is int
                    and previous < point[0] <= last and number(point[1]) and .2 <= point[1] <= 1.95, "额头高度标记无效")
            previous = point[0]
        require(type(track.get("stationary", False)) is bool and not (face and track.get("stationary")),
                "固定背景比对只适用于深色毛发区域")
        if "flank" in track:
            flank = track["flank"]
            require(not face and "look" in plan and isinstance(flank, dict)
                    and flank.keys() == {"crop", "anchors"} and valid_rect(flank["crop"], w, h)
                    and all(x % 2 == 0 for x in flank["crop"]) and isinstance(flank["anchors"], list)
                    and flank["anchors"], "侧身标记需附在有取色参考的背面镜头，边界须对齐色度像素")
            left, top, right, bottom = flank["crop"]
            previous = keys[0][0]-1
            for row in flank["anchors"]:
                require(isinstance(row, list) and len(row) == 6 and all(number(x) for x in row)
                        and type(row[0]) is int and previous < row[0] <= last
                        and left <= row[1]-row[3] < row[1]+row[3] <= right
                        and top <= row[2]-row[4] < row[2]+row[4] <= bottom
                        and min(row[3:5]) >= 2 and 0 <= row[5] <= 1, "侧身毛色关键帧无效或越界")
                previous = row[0]


def check_video(info, plan, *, source=False):
    require([info["width"], info["height"]] == plan["size"] and info["fps"] == plan["fps"],
            "画幅或帧率与跟踪计划不符")
    require(info["timing"]["passed"] and info["timing"]["firstSeconds"] == 0,
            "需要从零开始的恒定帧率视频")
    first, end = plan["range"]
    count = end-first
    if source:
        require(info["frames"] >= end, "录屏长度不足")
        require(plan["sound"] != "source" or info["hasAudio"], "源文件缺少声音")
    else:
        require(info["frames"] == count and abs(info["seconds"] - count/plan["fps"]) <= .011,
                "交付文件的帧数或时长异常")
        require(info["hasAudio"] == (plan["sound"] == "source"), "声音轨道与计划不符")


def decode(ffmpeg, source, dest, plan, *, check_timing=False):
    first, end = plan["range"]
    _, report = assemble.run(ffmpeg, ["-xerror", "-n", "-nostats", *assemble.media_input(source),
        "-map", "0:v:0", "-an", "-vf", f"trim=start_frame={first}:end_frame={end},showinfo=checksum=0",
        *RAW, dest])
    check_colors(report, end-first)
    if check_timing:
        check_durations(report, end-first, plan["fps"])
    require(dest.stat().st_size == math.prod(plan["size"])*(end-first)*3//2, "解码帧不完整")


def check_colors(report, count):
    formats = re.findall(r"Parsed_showinfo_.*?\bfmt:(\S+)", report)
    colors = re.findall(r"color_range:(\S+) color_space:(\S+) color_primaries:(\S+) color_trc:(\S+)", report)
    require(len(formats) == len(colors) == count and set(formats) == {"yuv420p"}
            and set(colors) == {("tv", "bt709", "bt709", "bt709")},
            "仅支持标有 BT.709 的标准范围、8 位 YUV420P 录屏，避免错误套用颜色矩阵")


def check_durations(report, count, fps):
    bases = re.findall(r"config in time_base: (\d+)/(\d+)", report)
    samples = re.findall(r"Parsed_showinfo_.*?\bduration:\s*(\d+)", report)
    require(len(bases) == 1 and len(samples) == count, "未能取得完整视频的逐帧时长")
    num, den = map(int, bases[0])
    require(num > 0 and den > 0 and all(int(d) > 0 and abs(int(d)*num/den-1/fps) <= .0011 for d in samples),
            "存在时长缺失或与帧率不符的视频帧")


def inspect_colors(ffmpeg, source, count, *, fps=None):
    _, report = assemble.run(ffmpeg, ["-xerror", "-nostats", *assemble.media_input(source),
        "-map", "0:v:0", "-an", "-vf", "showinfo=checksum=0", "-fps_mode", "passthrough", "-f", "null", "-"])
    check_colors(report, count)
    if fps is not None:
        check_durations(report, count, fps)


def reference_pixels(path):
    import numpy as np
    from PIL import Image
    with Image.open(path, formats=("JPEG", "PNG", "WEBP")) as image:
        require(image.width*image.height <= 20_000_000 and getattr(image, "n_frames", 1) == 1,
                "需要单张参考图")
        require(image.getexif().get(274, 1) == 1, "参考图方向未固定，无法确认取色点")
        return np.asarray(image.convert("RGB"))


@contextmanager
def video_reader(path, plan):
    """Read immutable YUV frames by source number with a bounded look-back.

    A NumPy memmap can stay alive through traceback references to slices on an
    error. That prevents temporary file cleanup on Windows and hides the cause.
    Read into owned bytes and close the stream before the caller removes it.
    """
    import numpy as np
    first, end = plan["range"]
    w, h = plan["size"]
    size = w*h*3//2
    with Path(path).open("rb") as stream:
        require(stream.seek(0, 2) == (end-first)*size, "原始 YUV 帧长度不符")

        @lru_cache(maxsize=3)
        def frame(n):
            require(first <= n < end, "源视频帧号越界")
            stream.seek((int(n)-first)*size)
            raw = stream.read(size)
            require(len(raw) == size, "原始帧读取不完整")
            return np.frombuffer(raw, dtype=np.uint8).reshape(h*3//2, w)

        try:
            yield frame
        finally:
            frame.cache_clear()


def render_raw(original, graded, plan, colors, tracking, matte_path=None, portraits=None):
    require(matte_path is not None or not any("flank" in t for t in plan["tracks"]),
            "处理侧身毛色需要同时绑定头部和侧身蒙版")
    require((matte_path is not None) == ("matte" in plan), "蒙版不可静默省略")
    require((portraits is not None) == ("portrait" in plan), "三维换猫画面不可静默省略")
    matte = video_reader(matte_path, plan) if matte_path is not None else nullcontext()
    with video_reader(original, plan) as data, matte as masks:
        return render_frames(data, graded, plan, colors, tracking, masks, portraits)


def render_frames(data, graded, plan, colors, tracking, masks, portraits):
    import numpy as np
    w, h = plan["size"]
    first, end = plan["range"]

    def at(i):
        return tracking.planes(data(i), w, h)

    protected = tracking.protection(plan, at)
    bands = plan.get("protect", {}).get("scrollingText", [])
    tracks, poses, flank_rows = {}, {}, {}
    for index, track in enumerate(plan["tracks"]):
        rows = tracking.positions(track, lambda i: at(i)[0])
        poses[index] = rows
        flank = track.get("flank")
        if flank:
            flank_start = flank["anchors"][0][0]
            side_rows = tracking.positions({"kind": "cap", "anchors": flank["anchors"]}, None)
            flank_rows.update((flank_start+k, pose) for k, pose in enumerate(side_rows))
        start = track["anchors"][0][0]
        limits = track.get("limits")
        depths = np.interp(np.arange(start, start+len(rows)), *zip(*limits)) if limits else [None] * len(rows)
        for offset, row in enumerate(rows):
            tracks[start+offset] = (index, track["kind"], row, track.get("strength", 1), depths[offset])
    log = []
    active = -1
    with graded.open("xb") as stream:
        for i in range(first, end):
            frame = data(i).copy()
            planes = tracking.planes(frame, w, h)
            index, kind, row, strength, depth = tracks.get(i, (None, None, None, 0, None))
            if index != active:
                active = index
                exclusions = plan["tracks"][index].get("exclusions", []) if index is not None else []
                allowed = tracking.exclude(protected, exclusions)
                fixed = allowed == 0
                fixed_chroma = fixed[::2, ::2]
                fixed_count = int(np.count_nonzero(fixed))
                backdrop = None
                if index is not None and plan["tracks"][index].get("stationary"):
                    backdrop = tracking.background_sample(poses[index], i, lambda n: at(n)[0])
            region = allowed
            if masks is not None:
                mask = (masks(i)[:h].astype(np.float32)-16)/219
                region = tracking.prevent_bleed(np.minimum(mask, allowed))
            details = None
            side = None
            if kind:
                portrait = portraits.get(i, row) if portraits is not None and kind == "face" else None
                movement = (0., 0.)
                if portrait is not None:
                    from .portrait_blend import velocity
                    movement = velocity(poses[index], i-plan["tracks"][index]["anchors"][0][0])
                details = tracking.edit(planes, kind, row, strength, colors, region, bands, depth=depth,
                                        backdrop=backdrop, texture=plan["tracks"][index].get("texture", 0),
                                        natural_eyes=plan.get("naturalEyes", False), balanced=plan.get("balanceCoat", False),
                                        strands=plan["tracks"][index].get("strands", 0), portrait=portrait,
                                        match_cap=plan.get("matchCap", False), movement=movement,
                                        follow_eyelids=plan.get("followEyelids", False))
                if i in flank_rows:
                    crop = plan["tracks"][index]["flank"]["crop"]
                    tracking.require_separate(crop, tracking.bounds(kind, row, w, h))
                    side = tracking.paint_flank(planes, crop, flank_rows[i], colors, region, bands, strength)
            y, u, v = at(i)
            dy = np.abs(planes[0].astype(np.int16)-y)
            chroma = (u != planes[1]) | (v != planes[2])
            require(not np.any((dy > 0) & fixed) and not np.any(chroma & fixed_chroma),
                    f"第 {i} 帧的固定保护区发生了变化")
            if masks is not None:
                require(not np.any((dy > 0) & (region == 0)) and not np.any(chroma & (region[::2, ::2] == 0)),
                        f"第 {i} 帧有像素超出蒙版")
            log.append({"frame": i, "kind": kind, "fixedPixels": fixed_count,
                        **({"portrait": details} if details is not None else {}),
                        **({"flank": side} if side is not None else {}),
                        "depth": round(float(depth), 4) if depth is not None else None,
                        "points": [] if row is None else [round(float(x), 3) for x in row],
                        "lumaChanged": int(np.count_nonzero(dy)), "lumaOver10": int(np.count_nonzero(dy > 10)),
                        "maxLumaDelta": int(dy.max()), "chromaBlocksChanged": int(np.count_nonzero(chroma))})
            stream.write(frame)
    require(any(r["lumaChanged"] or r["chromaBlocksChanged"] for r in log), "所有帧均未改动，请检查标记")
    if portraits is not None:
        require(any(r.get("portrait", {}).get("pixels") for r in log), "所有三维换猫画面均被保护区遮住")
    return {"frames": log, "fixedPixelsPerFrame": int(np.count_nonzero(protected == 0)),
            "matteExteriorUnchangedBeforeEncoding": True if masks is not None else None,
            "fixedLumaAndChromaUnchangedBeforeEncoding": True}


def audio_window(plan, *, output=False):
    first, end = plan["range"]
    start = round(SAMPLE_RATE*first/plan["fps"])
    stop = round(SAMPLE_RATE*end/plan["fps"])
    if output:
        start, stop = 0, stop-start
    return start, stop, f"atrim=start_sample={start}:end_sample={stop},asetpts=N/SR/TB"


def read_sound(ffmpeg, path, plan, *, output):
    import numpy as np
    start, stop, trim = audio_window(plan, output=output)
    result = assemble.run(ffmpeg, ["-nostats", "-xerror", *assemble.media_input(path), "-map", "0:a:0",
        "-af", f"ashowinfo,{trim}", "-c:a", "pcm_f32le", "-f", "f32le", "-"], binary=True)
    records = re.findall(r"\bn:(\d+) pts:(-?\d+) .*?channels:(\d+) .*?rate:(\d+) nb_samples:(\d+)",
                         result.stderr.decode("utf8", "replace"))
    require(records and int(records[0][1]) == 0, "音轨没有从零开始")
    channels = int(records[0][2])
    cursor, drift = 0, 0
    for _, pts, count, rate, length in records:
        require(int(rate) == SAMPLE_RATE and int(count) == channels and channels in (1, 2),
                "需要 48kHz 单声道或立体声录音")
        if cursor+int(length) > start and cursor < stop:
            drift = max(drift, abs(int(pts)-cursor))
        cursor += int(length)
    require(drift <= (1 if output else SAMPLE_RATE/plan["fps"]), "时间戳抖动超过一帧，无法保留声音同步")
    values = np.frombuffer(result.stdout, dtype="<f4")
    require(len(values) == (stop-start)*channels and np.isfinite(values).all(), "原片或预览的声音采样数量不完整")
    return values.reshape(-1, channels), round(1000*drift/SAMPLE_RATE, 4)


def verify_sound(source, preview):
    import numpy as np
    a, drift_in = source
    b, drift_out = preview
    require(a.shape == b.shape, "声音长度或声道发生变化")
    checks = []
    for i in range(0, len(a), SAMPLE_RATE):
        x = a[i:i+SAMPLE_RATE].astype(np.float64)
        y = b[i:i+SAMPLE_RATE].astype(np.float64)
        rms = float(np.sqrt(np.mean(x*x)))
        err = float(np.sqrt(np.mean((x-y)**2)))
        corr = float(np.mean(x*y)/max(1e-15, rms*float(np.sqrt(np.mean(y*y)))))
        require((err < .001 and rms < .005) or (corr > .94 and err <= .36*rms),
                f"第 {i//SAMPLE_RATE+1} 秒与源录音差异过大")
        checks.append({"startSample": i, "correlation": round(corr, 6) if rms else None, "rmsError": round(err, 7)})
    return {"channels": a.shape[1], "sampleRate": SAMPLE_RATE, "samplesPerChannel": len(a),
            "sourceTimestampJitterMs": drift_in, "outputTimestampJitterMs": drift_out, "windows": checks}


def encode(ffmpeg, graded, source, video, plan):
    w, h = plan["size"]
    # Raw YUV carries no metadata. Tag the input too, or FFmpeg may silently
    # insert a matrix conversion even with the same input/output pixel format.
    args = [*CHECK, "-f", "rawvideo", "-pixel_format", "yuv420p", "-video_size", f"{w}x{h}",
            "-framerate", plan["fps"], *COLOR, "-i", graded]
    if plan["sound"] == "source":
        args.extend([*assemble.media_input(source), "-map", "0:v:0", "-map", "1:a:0",
                     "-af", audio_window(plan)[2], "-c:a", "aac", "-b:a", "160k"])
    else:
        args.extend(["-map", "0:v:0", "-an"])
    assemble.run(ffmpeg, [*args, "-map_metadata", "-1", "-map_chapters", "-1", "-c:v", "libx264",
        "-crf", "12", "-preset", "fast", "-fps_mode", "passthrough", "-pix_fmt", "yuv420p",
        *COLOR, "-movflags", "+faststart", video], timeout=600)


def compression_error(ffmpeg, original, graded, video, plan):
    """Measure the delivery codec separately from the intended edit."""
    import numpy as np
    w, h = plan["size"]
    first, end = plan["range"]
    frame_bytes = w*h*3//2
    decoded = graded.with_suffix(".decoded")
    _, report = assemble.run(ffmpeg, ["-n", "-xerror", "-nostats", *assemble.media_input(video),
                                    "-map", "0:v:0", "-an", "-vf", "showinfo=checksum=0", *RAW, decoded])
    check_colors(report, end-first)
    check_durations(report, end-first, plan["fps"])
    require(decoded.stat().st_size == graded.stat().st_size == original.stat().st_size, "复核解码长度不符")
    histogram = np.zeros((2, 256), dtype=np.int64)
    worst = (0, first)
    with original.open("rb") as a, graded.open("rb") as b, decoded.open("rb") as c:
        for i in range(first, end):
            y, edited, result = (np.frombuffer(stream.read(frame_bytes), np.uint8)[:w*h] for stream in (a, b, c))
            delta = np.abs(result.astype(np.int16)-edited)
            same = y == edited
            grouped = np.bincount(delta + same*256, minlength=512).reshape(2, 256)
            histogram += grouped
            worst = max(worst, (float(delta.mean()), i))
    def stats(row):
        total = int(row.sum())
        if not total:
            return {"pixels": 0}
        return {"pixels": total, "mean": round(float(row @ np.arange(256))/total, 5),
                "p99": int(np.searchsorted(row.cumsum(), total*.99)),
                "max": int(np.nonzero(row)[0][-1])}
    require(worst[0] <= 3, f"交付压缩误差过大，源帧 {worst[1]} 的亮度平均绝对误差为 {worst[0]:.3f}")
    return {"metric": "absolute 8-bit luma error after H.264", "changed": stats(histogram[0]),
            "unchanged": stats(histogram[1]), "worstFrameMean": round(worst[0], 5), "worstSourceFrame": worst[1]}


def render(ffmpeg, plan_path, out):
    import cv2 as cv
    if __package__:
        from . import coat_tracking as tracking
    else:
        import coat_tracking as tracking

    root = (review.PROJECT / "runtime").resolve(strict=True)
    path = review.local(root, Path(plan_path).absolute())
    target = review.local(root, Path(out).absolute(), exists=False)
    require(not target.exists(), "请指定新的审片目录，保留现有结果")
    digest = assemble.sha256(path)
    plan = review.read_record(root, path, digest)
    validate(plan)
    source = review.verified_file(root, plan["source"], {".mp4", ".mov", ".mkv"})
    reference = review.verified_file(root, plan["reference"], {".jpg", ".jpeg", ".png", ".webp"})
    colors = tracking.palette(reference_pixels(reference), plan["swatches"])
    if "look" in plan:
        look = review.verified_file(root, plan["look"], {".jpg", ".jpeg", ".png", ".webp"})
        colors.update(tracking.palette(reference_pixels(look), plan["look"]["swatches"]))
    info = assemble.probe_video(ffmpeg, source)
    check_video(info, plan, source=True)
    source_audio = read_sound(ffmpeg, source, plan, output=False) if plan["sound"] == "source" else None
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix="grade-") as folder:
        temp = Path(folder)
        original, graded = temp / "input.yuv", temp / "output.yuv"
        matte_path, matte_info = None, None
        if "matte" in plan:
            if not __package__:
                raise ValueError("使用分割蒙版时请运行 python -m tools.pet_video.coat")
            from . import matte_io
            matte_path, matte_info = matte_io.read(ffmpeg, root, plan, temp)
        portraits = None
        if "portrait" in plan:
            from .portrait import Plates
            portraits = Plates(root, plan)
        decode(ffmpeg, source, original, plan)
        print("素材校验完成，正在按源帧合成局部画面", flush=True)
        positions = render_raw(original, graded, plan, colors, tracking, matte_path, portraits)
        video, receipt = temp / "coat-preview.mp4", temp / "coat-report.json"
        print("保护区校验通过，正在编码和复核", flush=True)
        encode(ffmpeg, graded, source, video, plan)
        playback = assemble.probe_video(ffmpeg, video)
        check_video(playback, plan)
        audio = verify_sound(source_audio, read_sound(ffmpeg, video, plan, output=True)) if source_audio else None
        error = compression_error(ffmpeg, original, graded, video, plan)
        if "look" in plan:
            require(assemble.sha256(look) == plan["look"]["sha256"], "外观参考图在制作期间发生变化")
        if portraits is not None:
            review.verified_file(root, plan["portrait"], {".json"})
        require(assemble.sha256(source) == plan["source"]["sha256"] and assemble.sha256(reference) ==
                plan["reference"]["sha256"] and assemble.sha256(path) == digest, "制作期间输入素材或计划发生变化")
        textured = any(t.get("texture") for t in plan["tracks"])
        method = ("Local colour and fine texture adjustment. " if textured else
                  "Local colour transfer only. ") + "Recorded geometry and motion retained."
        if portraits is not None:
            method = ("3D animal portrait, registered at the eyes inside a tracked head matte. "
                      "Recorded muzzle, silhouette, motion and underlying video retained.")
        report = {"kind": "tracked-coat-preview", "version": 5 if portraits else 4,
                  "forPublication": False, "matte": matte_info,
                  **({"portrait": portraits.summary} if portraits is not None else {}),
                  "lookSha256": plan.get("look", {}).get("sha256"),
                  "proceduralTexture": textured, "naturalEyes": plan.get("naturalEyes", False),
                  "balanceCoat": plan.get("balanceCoat", False),
                  "followEyelids": plan.get("followEyelids", False),
                  "matchCap": plan.get("matchCap", False),
                  "projectedStrands": any(t.get("strands") for t in plan["tracks"]),
                  "method": method,
                  "planSha256": digest, "sourceSha256": plan["source"]["sha256"], "source": info,
                  "referenceSha256": plan["reference"]["sha256"], "range": plan["range"],
                  "palette": {k: v.tolist() for k, v in colors.items()}, "opencv": cv.__version__,
                  "tracking": positions, "compression": error, "audio": audio, "video": playback,
                  "preview": {"file": video.name, "sha256": assemble.sha256(video)}}
        receipt.write_text(json.dumps(report, ensure_ascii=False, allow_nan=False, indent=2), encoding="utf8")
        target.mkdir(exist_ok=False)
        assemble.publish_files([(p, target/p.name) for p in (video, receipt)])
    return report


def main():
    parser = argparse.ArgumentParser(description="本地录屏局部调色或三维换猫，输出仅供审片")
    parser.add_argument("--plan", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--ffmpeg", type=Path, required=True)
    args = parser.parse_args()
    try:
        import cv2 as cv
        cv.setNumThreads(2)
        report = render(args.ffmpeg, args.plan, args.out)
        print(json.dumps({key: report[key] for key in ("preview", "video", "compression")}, ensure_ascii=False))
    except (ValueError, OSError, KeyError, TypeError, ImportError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
