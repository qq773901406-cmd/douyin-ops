"""Prepare an offline 3D animal motion track, render plates, then bind them.

The three stages allow expensive CPU generation to resume without revisiting
unrelated frames. No provider tools, uploads or release manifests are used.
"""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from . import assemble, coat, matte_io, review, segment

require = review.require


def runtime_root():
    return (review.PROJECT / "runtime").resolve(strict=True)


def local_output(root, output):
    path = review.local(root, output.absolute(), exists=False)
    require(not path.exists() and path.suffix.lower() == ".json", "请指定新的本地 JSON 记录路径")
    return path


def save_record(target, value):
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix="portrait-") as tmp:
        record = Path(tmp) / "out.json"
        record.write_text(json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False),
                          encoding="utf8")
        require(record.stat().st_size <= 4*1024*1024, "记录过大，请缩短输入")
        assemble.publish_files([(record, target)])
    print(json.dumps({"file": target.name, "frames": len(value["frames"]),
                      "sha256": assemble.sha256(target)}, ensure_ascii=False), flush=True)


def faces(plan):
    return [t for t in plan["tracks"] if t["kind"] == "face"]


def validate_guide(plan, guide, width, height):
    require(guide.get("version") == 1 and guide.get("kind") == "pet-animal-portrait"
            and guide.get("sourceSha256") == plan["source"]["sha256"]
            and guide.get("referenceSha256") == plan["reference"]["sha256"]
            and guide.get("geometrySha256") == matte_io.geometry_hash(plan),
            "请将动物姿态引导绑定到录屏、参考图和跟踪数据")
    eyes = guide.get("eyes")
    require(coat.integers(eyes, 4) and 0 <= eyes[0] < eyes[2] < width and eyes[2]-eyes[0] >= 12
            and 0 <= eyes[1] < height and 0 <= eyes[3] < height, "参考图的双眼位置不正确")
    shots = guide.get("shots")
    require(isinstance(shots, list) and len(shots) == len(faces(plan)) > 0, "每个正脸镜头需要一条姿态引导")
    for track, shot in zip(faces(plan), shots):
        first, last = track["anchors"][0][0], track["anchors"][-1][0]
        require(isinstance(shot, dict) and shot.keys() == {"start", "neutral", "trusted", "radius", "angleGain",
                                                            "offset", "expressionGain"}, "未知的姿态选项")
        low_high = shot["trusted"]
        require(type(shot["start"]) is int and shot["start"] == first and coat.integers(low_high, 2)
                and first <= low_high[0] <= low_high[1] <= last, "可靠表情范围与镜头不符")
        zero = shot["neutral"]
        require(zero is None or type(zero) is int and low_high[0] <= zero <= low_high[1],
                "中性表情帧必须在可靠区间内")
        require(type(shot["radius"]) is int and 0 <= shot["radius"] <= 8, "平滑半径无效")
        for name, lo, hi in [("angleGain", 0, 1.5), ("offset", -22, 22)]:
            row = shot[name]
            require(isinstance(row, list) and len(row) == 3
                    and all(coat.number(x) and lo <= x <= hi for x in row), "角度参数超出范围")
        require(coat.number(shot["expressionGain"]) and 0 <= shot["expressionGain"] <= 1.5,
                "表情强度应为 0 到 1.5")


def pack(points):
    return base64.b64encode(points.astype("<f4").tobytes()).decode("ascii")


def unpack(value):
    import numpy as np
    require(isinstance(value, str) and len(value) == 336, "三维坐标记录大小不符")
    points = np.frombuffer(base64.b64decode(value, validate=True), dtype="<f4").reshape(21, 3)
    require(np.isfinite(points).all() and np.max(np.abs(points)) <= 5., "三维坐标异常")
    return points


def volume(model_dir, threads, reference, eyes):
    from . import portrait_cpu as cpu
    appearance = cpu.session(model_dir, cpu.APPEARANCE, threads)
    return appearance.run(None, {"img": cpu.tensor(cpu.crop(reference, eyes))})[0]


def rounded(row):
    return [round(float(x), 3) for x in row]


def analyze(plan, guide, reference, decoded, model_dir, threads):
    with coat.video_reader(decoded, plan) as data:
        return analyze_frames(plan, guide, reference, data, model_dir, threads)


def analyze_frames(plan, guide, reference, data, model_dir, threads):
    import cv2 as cv
    import numpy as np
    import onnxruntime as ort
    from . import coat_tracking as tracking, portrait_cpu as cpu
    width, height = plan["size"]
    model = cpu.session(model_dir, cpu.MOTION, threads)
    identity = cpu.motion(model, cpu.crop(reference, guide["eyes"]))
    source_points = cpu.identity_points(identity)
    output = []
    for take, rule in zip(faces(plan), guide["shots"]):
        start = rule["start"]
        path = tracking.positions(take, lambda n: data(n)[:height])
        landmarks = [rounded(row) for row in path]
        poses = []
        for i, row in enumerate(landmarks):
            planes = tracking.planes(data(start+i), width, height)
            rgb = tracking.rgb_region(planes, (0, 0, width, height))
            poses.append(cpu.motion(model, cpu.crop(rgb, row)))
        targets = cpu.drive(identity, np.stack(poses), rule, start)
        output.extend({"frame": start+i, "start": start, "tracking": row, "target": pack(targets[i])}
                      for i, row in enumerate(landmarks))
        print(f"已提取第 {start} 帧开始的 {len(landmarks)} 个正脸姿态", flush=True)
    del model
    features = volume(model_dir, threads, reference, guide["eyes"])
    prefix = cpu.fingerprint(features, source_points, ort.__version__)
    for item in output:
        item["key"] = cpu.cache_key(prefix, unpack(item["target"]))
    return {"kind": "pet-portrait-motion", "version": 1, "forPublication": False,
            "model": cpu.REVISION, "decoder": cpu.WEIGHTS[cpu.DECODER], "runtime": ort.__version__,
            "opencv": cv.__version__, "geometrySha256": matte_io.geometry_hash(plan),
            "sourceSha256": plan["source"]["sha256"], "referenceSha256": plan["reference"]["sha256"],
            "range": plan["range"], "eyes": guide["eyes"], "prefix": prefix.hex(),
            "sourcePoints": pack(source_points), "frames": output}


def prepare(args):
    root, plan, guide, source, plan_hash, guide_hash = segment.input_set(args.plan, args.guide)
    require("matte" in plan, "生成动物肖像前需要已绑定的头部蒙版")
    reference = review.verified_file(root, plan["reference"], {".jpg", ".png", ".jpeg", ".webp"})
    target = local_output(root, args.out)
    model_dir = review.local(root, args.model_dir.absolute())
    image = coat.reference_pixels(reference)
    validate_guide(plan, guide, image.shape[1], image.shape[0])
    coat.check_video(assemble.probe_video(args.ffmpeg, source), plan, source=True)
    target.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix="poses-") as work:
        raw = Path(work)/"source.yuv"
        coat.decode(args.ffmpeg, source, raw, plan)
        motion = analyze(plan, guide, image, raw, model_dir, args.threads)
    require(assemble.sha256(args.plan) == plan_hash and assemble.sha256(args.guide) == guide_hash
            and assemble.sha256(source) == plan["source"]["sha256"]
            and assemble.sha256(reference) == plan["reference"]["sha256"], "姿态计算期间输入发生变化")
    save_record(target, {**motion, "guideSha256": guide_hash, "planSha256": plan_hash})


def digest(value):
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value) is not None


def validate_header(record, plan, kind):
    from . import portrait_cpu as cpu
    require(record.get("kind") == kind and record.get("version") == 1 and record.get("forPublication") is False
            and record.get("sourceSha256") == plan["source"]["sha256"]
            and record.get("referenceSha256") == plan["reference"]["sha256"]
            and record.get("geometrySha256") == matte_io.geometry_hash(plan) and record.get("range") == plan["range"]
            and record.get("model") == cpu.REVISION and record.get("decoder") == cpu.WEIGHTS[cpu.DECODER]
            and digest(record.get("guideSha256")) and isinstance(record.get("frames"), list),
            "姿态或画面记录与目标视频、身份、模型或跟踪不符")
    expected = [(t["anchors"][0][0], n) for t in faces(plan)
                for n in range(t["anchors"][0][0], t["anchors"][-1][0]+1)]
    require(expected and len(expected) == len(record["frames"]), "三维姿态帧数不符")
    for item, (start, n) in zip(record["frames"], expected):
        require(isinstance(item, dict) and type(item.get("start")) is int and type(item.get("frame")) is int
                and item["start"] == start and item["frame"] == n and digest(item.get("key"))
                and isinstance(item.get("tracking"), list) and len(item["tracking"]) == 10
                and all(coat.number(v) for v in item["tracking"]), "帧序或眼位数据不完整")


def read_motion(args):
    from . import portrait_cpu as cpu
    root = runtime_root()
    path = review.local(root, args.plan.absolute())
    plan = review.read_record(root, path)
    coat.validate(plan)
    motion_path = review.local(root, args.motion.absolute())
    sha = assemble.sha256(motion_path)
    motion = review.read_record(root, motion_path, sha)
    validate_header(motion, plan, "pet-portrait-motion")
    require(digest(motion["prefix"]) and coat.integers(motion["eyes"], 4), "缺少身份绑定")
    prefix = bytes.fromhex(motion["prefix"])
    for item in motion["frames"]:
        require(cpu.cache_key(prefix, unpack(item["target"])) == item["key"], "三维驱动坐标校验未通过")
    cache = review.local(root, args.cache.absolute(), exists=False)
    return root, plan, motion, sha, cache


def render(args):
    import onnxruntime as ort
    from . import portrait_cpu as cpu
    root, plan, motion, sha, cache = read_motion(args)
    model_dir = review.local(root, args.model_dir.absolute())
    selected = segment.select_frames(args.frames, *plan["range"])
    frames = [item for item in motion["frames"] if item["frame"] in selected]
    require(frames, "指定区间没有正脸镜头")
    identity = review.verified_file(root, plan["reference"], {".jpg", ".png", ".jpeg", ".webp"})
    source = unpack(motion["sourcePoints"])
    features = volume(model_dir, args.threads, coat.reference_pixels(identity), motion["eyes"])
    require(cpu.fingerprint(features, source, ort.__version__).hex() == motion["prefix"],
            "身份或推理环境变化，请重新提取姿态")
    cache.mkdir(parents=True, exist_ok=True)
    decoder = None
    hits = 0

    def infer():
        nonlocal decoder
        if decoder is None:
            decoder = cpu.session(model_dir, cpu.DECODER, args.threads)
        return cpu.render(decoder, features, source, target)

    for i, item in enumerate(frames, 1):
        target = unpack(item["target"])
        _, hit = cpu.cached(cache, item["key"], infer)
        hits += int(hit)
        if i == 1 or i % 10 == 0 or i == len(frames):
            print(f"{i} / {len(frames)} 帧完成，复用 {hits} 帧", flush=True)
    require(assemble.sha256(args.motion) == sha, "渲染期间姿态文件发生了变化")


def seal(args):
    """Validate all cached plates and solve eye registration, without any ONNX runtime."""
    from . import portrait_blend, portrait_cpu as cpu
    root, plan, motion, sha, cache = read_motion(args)
    out = local_output(root, args.out)
    frames = []
    for track in faces(plan):
        first = track["anchors"][0][0]
        segment_frames = [item for item in motion["frames"] if item["start"] == first]
        paths, hashes = [], []
        for item in segment_frames:
            rgb = cpu.read_plate(cache, item["key"])
            hashes.append(hashlib.sha256(rgb).hexdigest())
            paths.append(portrait_blend.blue_eyes(rgb))
        path = portrait_blend.calibrate(paths)
        for item, eyes, measured, digest_value in zip(segment_frames, path, paths, hashes):
            frames.append({**{name: item[name] for name in ("frame", "start", "key", "tracking")},
                           "rgbSha256": digest_value, "eyes": rounded(eyes), "measured": measured is not None})
    require(assemble.sha256(args.motion) == sha, "合并记录期间姿态文件发生变化")
    fields = ("version", "forPublication", "sourceSha256", "referenceSha256", "geometrySha256",
              "model", "decoder", "runtime", "guideSha256", "range")
    record = {**{key: motion[key] for key in fields}, "kind": "pet-portrait-plates", "motionSha256": sha,
              "cache": str(cache), "frames": frames}
    validate_header(record, plan, record["kind"])
    save_record(out, record)


class Plates:
    """A content-bound, read-only track. Decode one RGB array at a time."""

    def __init__(self, root, plan):
        descriptor = plan["portrait"]
        path = review.verified_file(root, descriptor, {".json"})
        record = review.read_record(root, path, descriptor["sha256"])
        validate_header(record, plan, "pet-portrait-plates")
        require(digest(record.get("motionSha256")), "缺少三维姿态来源记录")
        self.directory = review.local(root, record["cache"])
        require(self.directory.is_dir(), "换猫帧缓存不是目录")
        self.frames = {item["frame"]: item for item in record["frames"]}
        for item in self.frames.values():
            eyes = item.get("eyes")
            require(digest(item.get("rgbSha256")) and type(item.get("measured")) is bool
                    and isinstance(eyes, list) and len(eyes) == 4 and all(coat.number(v) for v in eyes)
                    and 140 < eyes[0] < eyes[2] < 380 and 88 <= eyes[2]-eyes[0] <= 150
                    and 170 < min(eyes[1::2]) <= max(eyes[1::2]) < 306 and abs(eyes[1]-eyes[3]) <= 18,
                    "换猫画面不完整或生成眼位异常")
        self.summary = {"reportSha256": descriptor["sha256"], "motionSha256": record["motionSha256"],
                        "model": record["model"], "decoder": record["decoder"], "frames": len(self.frames),
                        "unique": len({item["key"] for item in self.frames.values()}),
                        "measured": sum(int(item["measured"]) for item in self.frames.values())}

    def get(self, n, row):
        import numpy as np
        from . import portrait_cpu as cpu
        item = self.frames[n]
        require(item["tracking"] == rounded(row), f"源帧 {n} 的跟踪位置与姿态提取时不一致")
        rgb = cpu.read_plate(self.directory, item["key"])
        require(hashlib.sha256(rgb).hexdigest() == item["rgbSha256"], f"源帧 {n} 的生成画面校验失败")
        return rgb, np.array(item["eyes"], np.float32)


def convert(args):
    from . import portrait_cpu as cpu
    root = runtime_root()
    result = cpu.convert(review.local(root, args.model_dir.absolute()))
    print(json.dumps({"file": result.name, "sha256": assemble.sha256(result)}))


def main():
    parser = argparse.ArgumentParser(description="本地猫脸三维生成与校验，仅供审片")
    commands = parser.add_subparsers(dest="stage", required=True)
    for routine in (convert, prepare, render, seal):
        command = commands.add_parser(routine.__name__)
        command.set_defaults(run=routine)
        if routine != seal:
            command.add_argument("--model-dir", type=Path, required=True)
        if routine != convert:
            command.add_argument("--plan", type=Path, required=True)
        if routine in (prepare, render):
            command.add_argument("--threads", type=int, default=4)
        if routine in (prepare, seal):
            command.add_argument("--out", type=Path, required=True)
        if routine in (render, seal):
            command.add_argument("--motion", type=Path, required=True)
            command.add_argument("--cache", type=Path, required=True)
        if routine == prepare:
            command.add_argument("--ffmpeg", type=Path, required=True)
            command.add_argument("--guide", type=Path, required=True)
        elif routine == render:
            command.add_argument("--frames", help="原片帧号或闭区间，例如 100,120-140")
    args = parser.parse_args()
    try:
        import cv2 as cv
        cv.setNumThreads(2)
        args.run(args)
    except (OSError, ValueError, TypeError, KeyError, RuntimeError, ImportError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
