"""Render and verify a local vertical edit from existing animal portrait takes.

Both native and interpolated versions use source-frame cut points. A crop is a
window in the moving footage, never a source for additional frames. No network,
provider, account, publication or workflow state is accessed by this module.
"""
import argparse
from contextlib import ExitStack
from functools import lru_cache
import hashlib
import json
import math
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from . import assemble, coat, coat_review, inbetween, quality, review

require = review.require
FPS = quality.FPS
DURATION = quality.SHOTS*quality.SHOT_SECONDS
SIZE = [720, 1280]
SOURCE_SIZE = [480, 832]
SOURCE_MATRIX = "BT601 limited"
NORMALIZE = ("scale=in_color_matrix=bt601:out_color_matrix=bt709:in_range=tv:out_range=tv,"
             "format=yuv420p,setsar=1," + coat.TAG_709)


def checked_name(value):
    return isinstance(value, str) and bool(re.fullmatch("[A-Z0-9][A-Z0-9_-]{0,47}", value))


def check_spec(item):
    require(isinstance(item, dict) and isinstance(item.get("path"), str)
            and isinstance(item.get("sha256"), str) and re.fullmatch("[a-f0-9]{64}", item["sha256"]),
            "缺少有效的本地文件和 SHA256")


def validate(plan):
    """Validate untrusted edit input before any external tools run."""
    require(isinstance(plan, dict) and plan.get("kind") == "pet-vertical-edit"
            and type(plan.get("version")) is int and plan["version"] == 1 and plan.get("forPublication") is False,
            "本地剪辑计划类型或预览标记不正确")
    require(type(plan.get("fps")) is int and plan["fps"] in (FPS, FPS*2)
            and coat.integers(plan.get("size"), 2) and plan["size"] == SIZE
            and plan.get("sourceMatrix") == SOURCE_MATRIX, "竖版画幅、帧率或源色彩空间不匹配")
    require(plan.get("detail") in ("natural", "fine"), "未指定已知的细节模式")
    check_spec(plan.get("score"))
    cuts, takes = plan.get("cuts"), plan.get("takes")
    require(isinstance(takes, list) and 1 <= len(takes) <= 16 and isinstance(cuts, list)
            and 1 <= len(cuts) <= 40, "请核对镜头或剪辑段数")
    lookup, digests = {}, set()
    for item in takes:
        require(isinstance(item, dict) and checked_name(item.get("id")) and item["id"] not in lookup
                and type(item.get("offset")) is int and 0 <= item["offset"] < 15*FPS, "原片标识重复或偏移错误")
        for field in ("source", "plan", "report"):
            check_spec(item.get(field))
        if plan["fps"] == FPS*2:
            check_spec(item.get("interpolation"))
        else:
            require("interpolation" not in item, "原帧率剪辑不允许引用补帧")
        digest = item["source"]["sha256"]
        require(digest not in digests, "同一份原片只能登记一次")
        digests.add(digest)
        lookup[item["id"]] = item
    labels, used, seen = set(), set(), set()
    for cut in cuts:
        require(isinstance(cut, dict) and checked_name(cut.get("id")) and cut["id"] not in labels
                and checked_name(cut.get("take")) and cut["take"] in lookup, "剪辑段标识重复或未登记镜头")
        midtones = cut.get("midtones", 0)
        require(type(midtones) is int and -16 <= midtones <= 16, "中间调需为 -16 到 16 之间的整数")
        labels.add(cut["id"])
        key = cut["take"]
        used.add(key)
        start, end = cut.get("inFrame"), cut.get("outFrame")
        require(type(start) is int and type(end) is int
                and lookup[key]["offset"] <= start < end <= 15*FPS, "剪辑点必须在原始镜头的跟踪范围内")
        for i in range(start, end):
            require((key, i) not in seen, f"镜头 {key} 第 {i} 帧重复使用")
            seen.add((key, i))
        path = cut.get("window")
        require(isinstance(path, list) and len(path) in (1, 2), "需要起始取景框和可选结束框")
        for rect in path:
            require(coat.integers(rect, 4), "取景框需为四个整数")
            x, y, w, h = rect
            require(x >= 0 and y >= 0 and w >= 216 and 16*w == 9*h
                    and x+w <= SOURCE_SIZE[0] and y+h <= SOURCE_SIZE[1], "取景框越界、过小或比例不是 9:16")
    require(used == set(lookup) and len(seen) == FPS*DURATION, "需要 20 秒无重复原帧且不能包含未使用镜头")
    return lookup


def camera(windows, source_count, index, mult):
    """Even samples share the exact same framing at either frame rate."""
    require(type(source_count) is int and source_count > 0 and type(mult) is int and mult in (1, 2)
            and type(index) is int and 0 <= index < source_count*mult, "取景时刻超出剪辑段")
    if len(windows) == 1 or source_count == 1:
        return tuple(windows[0])
    t = min(index/((source_count-1)*mult), 1.)
    weight = t*t*(3.-2.*t)
    return tuple(a+(b-a)*weight for a, b in zip(*windows))


def timeline(plan, takes, counts):
    """Relate every cut to its verified time span, excluding unused lookahead."""
    position, ranges = 0, []
    mult = plan["fps"]//FPS
    for cut in plan["cuts"]:
        key = cut["take"]
        item = takes[key]
        first = (cut["inFrame"]-item["offset"])*mult
        stop = (cut["outFrame"]-item["offset"])*mult
        require(0 <= first < stop <= counts[key], f"剪辑段 {cut['id']} 超出核验通过的画面")
        ranges.append({**cut, "inputRange": [first, stop], "outputRange": [position, position+stop-first]})
        position += stop-first
    require(position == plan["fps"]*DURATION, "成片帧数不正确")
    return ranges


def record(root, item):
    return review.read_record(root, item["path"], item["sha256"])


def child(root, entry, receipt, filename):
    require(entry.get("file") == filename, "镜头记录没有指向预期文件")
    parent = review.local(root, receipt["path"]).parent
    return review.verified_file(root, {"path": parent/filename, "sha256": entry["sha256"]}, {".mp4"})


def bind_original(ffmpeg, source, master, tmp, spec, plan, length):
    """Compare normalized native pixels to the plan's input, not just two IDs."""
    at = spec["offset"]
    original = assemble.probe_video(ffmpeg, source)
    coat.check_video(original, {**plan, "range": [at, at+length]}, source=True)
    require(not original["hasAudio"] and original["frames"] <= 15*FPS+1,
            "需要最长 15 秒且无音轨的原始镜头")
    normalized = tmp/"reference.yuv"
    captured = tmp/"captured.yuv"
    vf = f"{NORMALIZE},trim=start_frame={at}:end_frame={at+length}"
    assemble.run(ffmpeg, [*coat.CHECK, *assemble.media_input(source), "-map", "0:v:0",
                          "-an", "-vf", vf, *coat.RAW, normalized])
    coat.decode(ffmpeg, master, captured, plan, check_timing=True)
    digest = assemble.sha256(captured)
    require(assemble.sha256(normalized) == digest, "原片内容或片段起点与已跟踪的镜头不符")
    return digest


def validate_interpolation(result, preview, length):
    require(result.get("kind") == "pet-interpolated-take" and result.get("version") == 1
            and result.get("forPublication") is False and result.get("inputSha256") == preview["sha256"]
            and result.get("model") == inbetween.REPOSITORY and result.get("revision") == inbetween.REVISION
            and result.get("modelSha256") == inbetween.SHA256, "补帧模型或对应的预览不符")
    end = result.get("lookahead")
    pairs = result.get("pairs")
    require(type(end) is int and 1 <= end < length and coat.integers(result.get("sourceRange"), 2)
            and result["sourceRange"] == [0, end] and isinstance(pairs, list) and len(pairs) == end
            and all(isinstance(p, dict) and p.get("source") == n and p.get("inserted") == n*2+1
                    for n, p in enumerate(pairs)), "缺少本镜头内下一帧或补帧记录不全")
    return end


def verified_take(ffmpeg, root, item, tmp):
    tmp.mkdir()
    source = review.verified_file(root, item["source"], {".mp4"})
    plan = record(root, item["plan"])
    coat.validate(plan)
    report = record(root, item["report"])
    coat_review.check_report(plan, item["plan"]["sha256"], report)
    coat_review.check_portrait_track(root, plan, report)
    length = plan["range"][1]-plan["range"][0]
    require("portrait" in plan and plan.get("size") == SOURCE_SIZE and plan["fps"] == FPS
            and plan["sound"] == "silent" and length <= 15*FPS+1, "需要经过验证的静音原速换猫镜头")
    master = review.verified_file(root, plan["source"], {".mp4"})
    preview = child(root, report["preview"], item["report"], "coat-preview.mp4")
    evidence = {"take": item["id"], "referenceSha256": report["referenceSha256"],
                "planSha256": item["plan"]["sha256"], "sourceSha256": item["source"]["sha256"],
                "previewSha256": report["preview"]["sha256"], "offset": item["offset"]}
    # These large raw buffers can be discarded immediately after binding.
    with tempfile.TemporaryDirectory(dir=tmp) as folder:
        evidence["normalizedSourceSha256"] = bind_original(ffmpeg, source, master, Path(folder), item, plan, length)
    native = tmp/"native.yuv"
    actual = assemble.probe_video(ffmpeg, preview)
    coat.check_video(actual, plan)
    require(not actual["hasAudio"], "换猫预览不应有声音")
    if "interpolation" not in item:
        output = {**plan, "range": [0, length]}
        coat.decode(ffmpeg, preview, native, output, check_timing=True)
        evidence["frames"] = length
        return native, output, evidence
    receipt = item["interpolation"]
    result = record(root, receipt)
    end = validate_interpolation(result, report["preview"], length)
    movie = child(root, result, receipt, "double.mp4")
    original = inbetween.validate_input(actual, end)
    coat.decode(ffmpeg, preview, native, original, check_timing=True)
    output = {**original, "range": [0, 2*end], "fps": 2*FPS}
    coat.check_video(assemble.probe_video(ffmpeg, movie), output)
    decoded = tmp/"double.yuv"
    coat.decode(ffmpeg, movie, decoded, output, check_timing=True)
    even = inbetween.check_even(native, decoded, SOURCE_SIZE, end)
    require(even == result.get("evenYuvSha256") and assemble.sha256(decoded) == result.get("decodedSha256"),
            "补帧中间片与原帧逐帧核对不一致")
    evidence.update(frames=end*2, interpolatedSha256=result["sha256"], originalYuvSha256=even)
    return decoded, output, evidence


def plane_view(plane, window, scale):
    """Map pixel centres on the same grid for luma and 4:2:0 chroma."""
    import cv2 as cv
    import numpy as np
    x, y, w, h = window
    sx, sy = w/SIZE[0], h/SIZE[1]
    # A half-pixel offset matches resize, rather than pivoting on the first
    # sampled pixel. This remains continuous with fractional camera moves.
    affine = np.array([[sx, 0., x/scale+(sx-1.)*.5],
                       [0., sy, y/scale+(sy-1.)*.5]], np.float64)
    interpolation = cv.INTER_LANCZOS4 if scale == 1 else cv.INTER_CUBIC
    return cv.warpAffine(plane, affine, (SIZE[0]//scale, SIZE[1]//scale),
                         flags=interpolation | cv.WARP_INVERSE_MAP, borderMode=cv.BORDER_REPLICATE)


@lru_cache(maxsize=33)
def midtone_curve(amount):
    """One monotone limited-range curve per shot. Protect black and peak white."""
    import numpy as np
    y = np.arange(256, dtype=np.float64)
    t = np.clip((y-16.)/219., 0., 1.)
    curve = np.rint(y+amount*(4.*t*(1.-t))**2).astype(np.uint8)
    curve.flags.writeable = False
    return curve


def picture(frame, window, detail, midtones=0):
    import cv2 as cv
    import numpy as np
    from . import coat_tracking
    y, u, v = coat_tracking.planes(frame, *SOURCE_SIZE)
    view = plane_view(y, window, 1)
    if detail == "fine":
        # Restrained post-resize correction, bounded to four luma steps.
        blur = cv.GaussianBlur(view, (9, 9), 1.4)
        delta = view.astype(np.int16)-blur
        view = view.astype(np.int16)+np.clip(np.rint(delta*.39), -4, 4).astype(np.int16)
    view = np.clip(view, 16, 235).astype(np.uint8)
    if midtones:
        view = cv.LUT(view, midtone_curve(midtones))
    return (view,
            np.clip(plane_view(u, window, 2), 16, 240),
            np.clip(plane_view(v, window, 2), 16, 240))


def write_edit(destination, takes, cuts, plan):
    with ExitStack() as stack, destination.open("xb") as sink:
        readers = {name: stack.enter_context(coat.video_reader(raw, shot)) for name, (raw, shot) in takes.items()}
        mult = plan["fps"]//FPS
        for cut in cuts:
            take = readers[cut["take"]]
            total = cut["outFrame"]-cut["inFrame"]
            digest = hashlib.sha256()
            for i, index in enumerate(range(*cut["inputRange"])):
                box = camera(cut["window"], total, i, mult)
                for plane in picture(take(index), box, plan["detail"], cut.get("midtones", 0)):
                    sink.write(plane)
                    digest.update(plane)
            cut["composedYuvSha256"] = digest.hexdigest()
            print(f"{cut['id']} 已核对并完成 {total*mult} 帧", flush=True)
    require(destination.stat().st_size == math.prod(SIZE)*3//2*DURATION*plan["fps"], "取景后帧数异常")


def soundtrack(ffmpeg, path):
    import numpy as np
    data = assemble.run(ffmpeg, ["-xerror", "-nostats", *assemble.media_input(path, audio=True),
        "-map", "0:a:0", "-vn", "-af", "ashowinfo", "-c:a", "pcm_f32le", "-f", "f32le", "-"], binary=True)
    records = re.findall(r"\bn:(\d+) pts:(-?\d+) .*?channels:(\d+) .*?rate:(\d+) nb_samples:(\d+)",
                         data.stderr.decode("utf8", "replace"))
    require(records, "无法核对原始配乐的采样信息")
    channels, cursor = int(records[0][2]), 0
    for _, pts, count, rate, samples in records:
        require(int(pts) == cursor and int(rate) == coat.SAMPLE_RATE and int(count) == channels in (1, 2),
                "配乐需要从零开始、连续、48kHz、单声道或立体声")
        cursor += int(samples)
    values = np.frombuffer(data.stdout, dtype="<f4")
    require(cursor == DURATION*coat.SAMPLE_RATE and len(values) == cursor*channels and np.isfinite(values).all(),
            "需要和成片等长的 20 秒配乐")
    return values.reshape(-1, channels), 0.


def encode(ffmpeg, raw, score, movie, fps, cuts):
    force = ",".join(str(c["outputRange"][0]/fps) for c in cuts)
    assemble.run(ffmpeg, [*coat.CHECK, "-f", "rawvideo", "-pixel_format", "yuv420p",
        "-video_size", f"{SIZE[0]}x{SIZE[1]}", "-framerate", fps, *coat.COLOR, "-i", raw,
        *assemble.media_input(score, audio=True), "-map", "0:v:0", "-map", "1:a:0",
        "-map_metadata", "-1", "-map_chapters", "-1", "-c:v", "libx264", "-crf", "14",
        "-threads:v", "4", "-preset", "fast", "-pix_fmt", "yuv420p", *coat.COLOR,
        "-fps_mode", "passthrough", "-force_key_frames", force,
        "-c:a", "aac", "-b:a", "192k", "-ar", coat.SAMPLE_RATE, "-movflags", "+faststart", movie],
        timeout=600)


def transition_audit(levels, cuts, fps):
    """Inspect every displayed frame, including inserts that the motion test skips."""
    switches = []
    for cut in cuts[1:]:
        i = cut["outputRange"][0]
        switches.append({"frame": i, "seconds": i/fps, "cut": cut["id"],
                         "meanYStep": round(levels[i][0]-levels[i-1][0], 3)})
    # A bright subject entering a wide shot can change mean luma. Flag only
    # isolated excursions that return immediately, not a sustained cut.
    flashes = []
    for i in range(1, len(levels)-1):
        previous, current, following = (level[0] for level in levels[i-1:i+2])
        if abs(previous-following) <= 5. and min(abs(current-previous), abs(current-following)) >= 20.:
            flashes.append(i)
    flat = [i for i, (mean, deviation) in enumerate(levels)
            if deviation < 2. and (mean <= 20. or mean >= 231.)]
    return {"checkedFrames": len(levels), "sampleFps": fps, "unit": "8-bit Y, limited range",
            "cuts": switches, "nearBlackOrWhiteFrames": flat, "possibleFlashFrames": flashes}


def evaluate(ffmpeg, movie, raw, score, fps, cuts):
    import cv2 as cv
    import numpy as np
    info = assemble.probe_video(ffmpeg, movie)
    layout = {"size": SIZE, "fps": fps, "range": [0, fps*DURATION], "sound": "source"}
    coat.check_video(info, layout)
    sound = coat.verify_sound(score, coat.read_sound(ffmpeg, movie, layout, output=True))
    levels = assemble.measure_audio(ffmpeg, movie)
    require(levels["passed"] and levels["clippedFraction"] == 0., "成片包含静音段、削波或采样长度超差")
    decoded = raw.with_suffix(".decoded")
    coat.decode(ffmpeg, movie, decoded, layout, check_timing=True)
    samples, histogram, worst = [], np.zeros(256, np.int64), (0., 0)
    width, height = SIZE
    luma = []
    with coat.video_reader(raw, layout) as before, coat.video_reader(decoded, layout) as after:
        for n in range(*layout["range"]):
            a, b = before(n), after(n)
            delta = cv.absdiff(a[:height], b[:height])
            histogram += np.bincount(delta.ravel(), minlength=256)
            worst = max(worst, (float(delta.mean()), n))
            mean, deviation = cv.meanStdDev(b[:height])
            luma.append((float(mean[0, 0]), float(deviation[0, 0])))
            if n % (fps//FPS) == 0:
                from . import coat_tracking
                samples.append(b"".join(cv.resize(p, (quality.SAMPLE_WIDTH, quality.SAMPLE_HEIGHT),
                    interpolation=cv.INTER_AREA).tobytes() for p in coat_tracking.planes(b, width, height)))
    motion = quality.inspect_shots([samples[i:i+quality.SHOT_FRAMES]
                                    for i in range(0, len(samples), quality.SHOT_FRAMES)])
    require(motion["passed"], "检出长时间静止、重复画面或局部运动不足")
    require(worst[0] <= 3., "编码后误差超限")
    compression = {"metric": "absolute 8-bit luma error after H.264", "worstFrameMean": round(worst[0], 5),
                   "worstOutputFrame": worst[1], "mean": round(float(histogram@np.arange(256)/histogram.sum()), 5),
                   "p99": int(np.searchsorted(histogram.cumsum(), histogram.sum()*.99))}
    return {"video": info, "audio": sound, "levels": levels, "compression": compression,
            "transitions": transition_audit(luma, cuts, fps),
            "motion": {"windowSeconds": quality.SHOT_SECONDS, "sampleFps": FPS, **motion}}, decoded


def segments(ffmpeg, decoded, cuts, fps, tmp):
    """Export silent, lossless slices of the actual delivery for the edit review."""
    folder = tmp/"分段"
    folder.mkdir()
    outputs = []
    for cut in cuts:
        first, end = cut["outputRange"]
        path = folder/(cut["id"]+".mp4")
        assemble.run(ffmpeg, [*coat.CHECK, "-f", "rawvideo", "-pixel_format", "yuv420p",
            "-video_size", f"{SIZE[0]}x{SIZE[1]}", "-framerate", fps, *coat.COLOR,
            "-ss", first/fps, "-i", decoded, "-map", "0:v:0", "-an", "-frames:v", end-first,
            "-c:v", "libx264", "-qp", 0, "-preset", "veryfast", "-threads", 3, *coat.COLOR, path])
        layout = {"size": SIZE, "fps": fps, "range": [0, end-first], "sound": "silent"}
        coat.check_video(assemble.probe_video(ffmpeg, path), layout)
        cut["segment"] = {"file": "分段/"+path.name, "sha256": assemble.sha256(path)}
        outputs.append(path)
    return outputs


def build(ffmpeg, plan_path, out, *, export_segments=False):
    import cv2 as cv
    cv.setNumThreads(2)
    root = (review.PROJECT/"runtime").resolve(strict=True)
    source = review.local(root, plan_path.absolute())
    digest = assemble.sha256(source)
    plan = review.read_record(root, source, digest)
    table = validate(plan)
    target = review.local(root, out.absolute(), exists=False)
    require(not target.exists(), "输出目录已存在，请保留已完成的版本")
    score = review.verified_file(root, plan["score"], {".wav"})
    require(score.stat().st_size <= 9*1024*1024, "配乐文件过大")
    sound = soundtrack(ffmpeg, score)
    target.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix="vertical-") as folder:
        tmp = Path(folder)
        raw = tmp/"frames.yuv"
        movie, receipt = tmp/"成片.mp4", tmp/"reel-report.json"
        takes, evidence, counts = {}, [], {}
        for n, (key, item) in enumerate(table.items()):
            path, layout, info = verified_take(ffmpeg, root, item, tmp/str(n))
            takes[key], counts[key] = (path, layout), info["frames"]
            evidence.append(info)
            print(f"{key} 原片、跟踪和预览来源一致", flush=True)
        require(len({item["referenceSha256"] for item in evidence}) == 1, "镜头使用了不同的目标猫参考图")
        cuts = timeline(plan, table, counts)
        write_edit(raw, takes, cuts, plan)
        print("正在编码并核对全片画面与声音", flush=True)
        fps = plan["fps"]
        encode(ffmpeg, raw, score, movie, fps, cuts)
        checks, decoded = evaluate(ffmpeg, movie, raw, sound, fps, cuts)
        files = segments(ffmpeg, decoded, cuts, fps, tmp) if export_segments else []
        require(assemble.sha256(source) == digest and assemble.sha256(score) == plan["score"]["sha256"],
                "工作期间剪辑单或音乐发生变化")
        report = {"kind": "pet-vertical-preview", "version": 1, "forPublication": False,
                  "planSha256": digest, "sourceMatrixAssumption": SOURCE_MATRIX,
                  "scoreSha256": plan["score"]["sha256"], "takes": evidence, "cuts": cuts,
                  "detail": plan["detail"], "nativeFrames": FPS*DURATION,
                  "interpolatedFrames": (fps-FPS)*DURATION, "file": movie.name,
                  "sha256": assemble.sha256(movie), **checks}
        receipt.write_text(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf8")
        target.mkdir()
        if files:
            (target/"分段").mkdir()
        assemble.publish_files([(path, target/path.relative_to(tmp)) for path in [movie, *files, receipt]])
    return report


def main():
    parser = argparse.ArgumentParser(description="核对原片和换猫预览，制作 20 秒竖版审片文件")
    for arg in ("plan", "out", "ffmpeg"):
        parser.add_argument("--"+arg, type=Path, required=True)
    parser.add_argument("--segments", action="store_true", help="导出审片用的分段视频")
    args = parser.parse_args()
    try:
        result = build(args.ffmpeg, args.plan, args.out, export_segments=args.segments)
        print(json.dumps({k: result[k] for k in ("video", "compression", "sha256")}, ensure_ascii=False))
    except (ValueError, OSError, KeyError, TypeError, ImportError, RuntimeError, subprocess.SubprocessError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
