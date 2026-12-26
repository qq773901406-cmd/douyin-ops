"""Double a single, uncut local pet take using RIFE 4.25 Lite on CPU.

Each pair contributes the original YUV frame and one midpoint. The final
source frame supplies real lookahead, never a cross-cut or duplicated tail.
This is a lossless editing intermediate. It does not modify workflow state.
"""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile

from . import assemble, coat, matte_io, review

require = review.require
REPOSITORY = "t9749/rife-4.25-lite-onnx"
REVISION = "8d1488a82e19fd2f2ca5b3ee1d1bfacd6787b9df"
MODEL = "rife_v425lite.onnx"
SHA256 = "702802d0862ab78f2d72133c6bc3768e7e89b81756f7cd51d1055a2fe3d06577"


def model(directory, threads):
    require(type(threads) is int and 1 <= threads <= 16, "线程数应为 1 到 16")
    path = review.verified_file(directory, {"path": directory/MODEL, "sha256": SHA256}, {".onnx"})
    import onnxruntime as ort
    options = ort.SessionOptions()
    options.intra_op_num_threads = threads
    options.inter_op_num_threads = 1
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    session = ort.InferenceSession(str(path), sess_options=options, providers=["CPUExecutionProvider"])
    require({i.name for i in session.get_inputs()} == {"img0", "img1", "timestep"}
            and [o.name for o in session.get_outputs()] == ["frame"], "补帧模型接口不匹配")
    return session


def layout(size):
    require(coat.integers(size, 2) and all(32 <= n <= 1920 and n % 2 == 0 for n in size)
            and size[0]*size[1] <= 1280*720, "补帧需要不超过 720P 的偶数宽高原片")
    w, h = size
    dw, dh = (-w) % 64, (-h) % 64
    return dw//2, dh//2, w+dw, h+dh


def tensor(rgb):
    import cv2 as cv
    import numpy as np
    h, w = rgb.shape[:2]
    x, y, width, height = layout([w, h])
    data = cv.copyMakeBorder(rgb, y, height-h-y, x, width-w-x, cv.BORDER_REPLICATE)
    return np.ascontiguousarray(data.transpose(2, 0, 1)[None], np.float32) / np.float32(255.)


def midpoint(session, left, right):
    import cv2 as cv
    import numpy as np
    require(left.ndim == 3 and left.shape[2] == 3 and right.shape == left.shape
            and left.dtype == right.dtype == np.uint8, "两帧必须是同规格的 RGB24")
    h, w = left.shape[:2]
    x, y, width, height = layout([w, h])
    feed = {"img0": tensor(left), "img1": tensor(right), "timestep": np.full((1, 1, 1, 1), .5, np.float32)}
    prediction = session.run(["frame"], feed)[0]
    require(prediction.shape == (1, 3, height, width) and prediction.dtype == np.float32
            and np.isfinite(prediction).all(), "模型返回的补帧尺寸或数值无效")
    frame = prediction[0, :, y:y+h, x:x+w].transpose(1, 2, 0)
    # Lock flat, stationary areas to their observed colour. A pixel can have
    # matching endpoints even when a fine moving whisker crosses it. Require
    # the whole neighbourhood to be stationary before suppressing the model.
    change = np.max(cv.absdiff(left, right), axis=2)
    motion = cv.dilate(change, np.ones((9, 9), np.uint8))
    confidence = np.clip((motion.astype(np.float32)-1.)/6., 0., 1.)[..., None]
    mean = .5*(left.astype(np.float32)+right)
    return np.rint(mean+confidence*(255.*np.clip(frame, 0., 1.)-mean)).astype(np.uint8)


def rgb(frame, size):
    from . import coat_tracking as tracking
    import numpy as np
    values = tracking.rgb_region(tracking.planes(frame, *size), (0, 0, *size))
    return np.rint(values).astype(np.uint8)


def yuv(image):
    """Inverse of coat_tracking.rgb_region, with BT.709 limited-range chroma."""
    import cv2 as cv
    import numpy as np
    r, g, b = cv.split(image.astype(np.float32))
    light = .2126*r + .7152*g + .0722*b
    half = (image.shape[1]//2, image.shape[0]//2)

    def chroma(channel, scale):
        diff = cv.resize(channel-light, half, interpolation=cv.INTER_AREA)
        return np.rint(128.+diff*(224./255./scale)).clip(16, 240).astype('u1')

    result = np.rint(16.+light*(219./255.)).clip(16, 235).astype('u1')
    return b"".join(channel.tobytes() for channel in (result, chroma(b, 1.8556), chroma(r, 1.5748)))


def changes(left, right):
    import cv2 as cv
    import numpy as np
    error = cv.absdiff(left, right)
    # Reject likely hard edits before the model sees the pair. A scene list
    # is still required upstream. Similar-looking cuts can evade heuristics.
    large = np.count_nonzero(np.max(error, axis=2) > 64)/error.shape[0]/error.shape[1]
    difference = float(error.mean())
    require(difference < 48. and large < .44, "检测到疑似切镜，请按独立镜头分别处理")
    return difference


def interpolate(raw, out, session, plan):
    import cv2 as cv
    import numpy as np
    first, end = plan["range"]
    diagnostics = []
    with coat.video_reader(raw, plan) as data, out.open("xb") as sink:
        left = rgb(data(first), plan["size"])
        for n in range(first, end-1):
            right = rgb(data(n+1), plan["size"])
            delta = changes(left, right)
            predicted = midpoint(session, left, right)
            half = cv.addWeighted(left, .5, right, .5, 0.)
            difference = cv.absdiff(predicted, half)
            # The unmodified samples are copied straight from decoded YUV.
            sink.write(data(n))
            sink.write(yuv(predicted))
            a = float(cv.absdiff(predicted, left).mean())
            b = float(cv.absdiff(predicted, right).mean())
            bias = float(predicted.mean()-half.mean())
            require(abs(bias) < 4. and a+b < 2.4*delta+4., f"第 {n} 帧之间出现异常补帧")
            diagnostics.append({"source": n, "inserted": 2*(n-first)+1, "difference": round(delta, 4),
                                "left": round(a, 4), "right": round(b, 4), "bias": round(bias, 4),
                                "over30": int(np.count_nonzero(difference.mean(axis=2) > 30.))})
            left = right
            if (n-first+1) % 20 == 0:
                print(f"已核对 {n-first+1}/{end-first-1} 对连续帧", flush=True)
    return diagnostics


def validate_input(info, end):
    import math
    size = [info["width"], info["height"]]
    layout(size)
    fps = info["fps"]
    require(type(fps) in (float, int) and math.isfinite(fps) and fps == int(fps) and 1 <= fps <= 30,
            "需要 1 至 30 的整数帧率")
    require(type(end) is int and 1 <= end < info["frames"] and end <= 15*fps
            and info["frames"] <= 15*fps+1, "需要同一镜头内的下一帧作参考，单镜最长 15 秒")
    require(not info["hasAudio"], "请使用静音镜头作为素材，配乐在成片中单独核对")
    plan = {"range": [0, end+1], "size": size, "sound": "silent", "fps": int(fps)}
    coat.check_video(info, plan, source=True)
    return plan


def check_even(original, decoded, size, count):
    length = size[0]*size[1]*3//2
    digest = hashlib.sha256()
    with original.open("rb") as a, decoded.open("rb") as b:
        for n in range(count):
            left, actual = a.read(length), b.read(length)
            require(len(left) == length and left == actual, f"源帧 {n} 未被完整保留")
            digest.update(left)
            require(len(b.read(length)) == length, "缺少两帧之间的画面")
        require(not b.read(1) and len(a.read(length+1)) == length, "末尾帧数不符")
    return digest.hexdigest()


def build(ffmpeg, source, digest, end, model_dir, out, threads):
    import cv2 as cv
    cv.setNumThreads(2)
    root = (review.PROJECT/"runtime").resolve(strict=True)
    path = review.verified_file(root, {"path": source.absolute(), "sha256": digest}, {".mp4"})
    directory = review.local(root, model_dir.absolute())
    target = review.local(root, out.absolute(), exists=False)
    require(not target.exists(), "请指定新目录，保留上次的中间片")
    info = assemble.probe_video(ffmpeg, path)
    plan = validate_input(info, end)
    output = {**plan, "range": [0, 2*end], "fps": 2*plan["fps"]}
    target.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix="between-") as folder:
        tmp = Path(folder)
        original, processed, decoded = tmp/"original.yuv", tmp/"grade.yuv", tmp/"decoded.yuv"
        movie, report = tmp/"double.mp4", tmp/"interpolation.json"
        coat.decode(ffmpeg, path, original, plan, check_timing=True)
        session = model(directory, threads)
        pairs = interpolate(original, processed, session, plan)
        del session
        matte_io.encode(ffmpeg, processed, movie, output)
        stats = assemble.probe_video(ffmpeg, movie)
        coat.check_video(stats, output)
        coat.decode(ffmpeg, movie, decoded, output, check_timing=True)
        even = check_even(original, decoded, plan["size"], end)
        require(assemble.sha256(processed) == assemble.sha256(decoded), "补帧中间片未通过无损复核")
        require(assemble.sha256(path) == digest, "原片在补帧过程中发生变化")
        record = {"version": 1, "kind": "pet-interpolated-take", "forPublication": False,
                  "inputSha256": digest, "original": info, "sourceRange": [0, end], "lookahead": end,
                  "model": REPOSITORY, "revision": REVISION, "modelSha256": SHA256, "pairs": pairs,
                  "evenYuvSha256": even, "decodedSha256": assemble.sha256(decoded),
                  "video": stats, "file": movie.name, "sha256": assemble.sha256(movie)}
        report.write_text(json.dumps(record, indent=2, ensure_ascii=False, allow_nan=False), encoding="utf8")
        target.mkdir()
        assemble.publish_files([(item, target/item.name) for item in (movie, report)])
    return record


def main():
    parser = argparse.ArgumentParser(description="单镜补帧并无损核对原画面，仅用于本机剪辑")
    for name in ("source", "out", "ffmpeg", "model-dir"):
        parser.add_argument("--"+name, type=Path, required=True)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--end", type=int, required=True, help="源片出点，须留出同镜头下一帧")
    parser.add_argument("--threads", type=int, default=4)
    args = parser.parse_args()
    try:
        result = build(args.ffmpeg, args.source, args.sha256, args.end, args.model_dir, args.out, args.threads)
        print(json.dumps({k: result[k] for k in ("video", "sha256", "evenYuvSha256")}))
    except (OSError, ValueError, KeyError, TypeError, ImportError, subprocess.SubprocessError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
