"""Offline 3D animal portrait inference. All three ONNX files are pinned.

Inputs are local video frames plus an approved target identity. No model code
or plugins are loaded. Pixels in a decoded crop are cached by model, volume
and both sets of 3D points, so recompositing doesn't require inference again.
"""
import hashlib
import math
from pathlib import Path
import tempfile

import cv2 as cv
import numpy as np

from . import assemble, review

require = review.require
REPOSITORY = "warmshao/FasterLivePortrait"
REVISION = "eb937f4bec7186598df2d1f68e1ddbb488ae1de5"
SUBDIR = "liveportrait_animal_onnx_v1.1"
MOTION = "motion_extractor-v1.1.onnx"
APPEARANCE = "appearance_feature_extractor-v1.1.onnx"
ORIGINAL = "warping_spade-fix-v1.1.onnx"
DECODER = "cpu-graph.onnx"
WEIGHTS = {
    MOTION: "02d301094e92b451a6c0a2e24d55c53c91e2f77e631be4861ba55829fe0cecd2",
    APPEARANCE: "3a28cd971a05e5f819b48c8e5da7b296367fd247525acb6b564603c7e66a1aa2",
    ORIGINAL: "b6bc68e55272b795e606fea84977676f762f883518a82760804b22b25fe17a0f",
    DECODER: "20053177dc1dc17fc6553bb9992a56eb9ebb77771c672e0bbea6d6c56bafcdf5",
}
SIZE = 512
PLATE_BYTES = SIZE * SIZE * 3


def verified(directory, name):
    root = directory.resolve(strict=True)
    path = review.local(root, root / name)
    require(path == root / name and path.is_file() and name in WEIGHTS
            and assemble.sha256(path) == WEIGHTS[name], f"动物模型文件不匹配 {name}")
    return path


def convert(directory):
    """Replace two custom op names by standard opset 20 volumetric GridSample."""
    root = directory.resolve(strict=True)
    source = verified(root, ORIGINAL)
    target = root / DECODER
    if target.exists():
        return verified(root, DECODER)
    import onnx
    graph = onnx.load(str(source), load_external_data=False)
    require(any(x.domain == "" and x.version >= 20 for x in graph.opset_import), "解码图的算子版本不匹配")
    nodes = [node for node in graph.graph.node if node.op_type == "GridSample3D"]
    require(len(nodes) == 2, "解码图的三维采样节点不匹配")
    for node in nodes:
        attr = {item.name: onnx.helper.get_attribute_value(item) for item in node.attribute}
        require(node.domain == "" and attr == {"align_corners": 0, "mode": b"linear", "padding_mode": b"zeros"},
                "三维采样的坐标系或填充方式不匹配")
        node.op_type = "GridSample"
    with tempfile.TemporaryDirectory(dir=root, prefix="graph-") as tmp:
        staged = Path(tmp) / DECODER
        staged.write_bytes(graph.SerializeToString())
        del graph
        verified(staged.parent, DECODER)
        onnx.checker.check_model(str(staged))
        assemble.publish_files([(staged, target)])
    return target


def session(directory, name, threads=4):
    require(name in (MOTION, APPEARANCE, DECODER), "请选择 CPU 兼容模型")
    require(type(threads) is int and 1 <= threads <= 16, "线程数应为 1 到 16")
    path = verified(directory, name)
    import onnxruntime as ort
    options = ort.SessionOptions()
    options.intra_op_num_threads = threads
    options.inter_op_num_threads = 1
    options.enable_cpu_mem_arena = name != DECODER
    options.enable_mem_pattern = name != DECODER
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    return ort.InferenceSession(str(path), sess_options=options, providers=["CPUExecutionProvider"])


def crop(rgb, points):
    """Undo camera scale, translation and eye-line roll only on the model input."""
    x, y, right, bottom = map(float, points[:4])
    a, b = right-x, bottom-y
    require(math.hypot(a, b) > 4 and np.isfinite([a, b]).all(), "无效的眼位")
    u, v = a*4.15/256, b*4.15/256
    tx = (x+right)/2 - (u-v)*127.5 - b*.12
    ty = (y+bottom)/2 - (u+v)*127.5 + a*.12
    mat = np.array([[u, -v, tx], [v, u, ty]], np.float32)
    return cv.warpAffine(rgb, mat, (256, 256), flags=cv.WARP_INVERSE_MAP | cv.INTER_LINEAR,
                         borderMode=cv.BORDER_REFLECT_101)


def tensor(rgb):
    return np.ascontiguousarray(rgb.transpose(2, 0, 1)[None], np.float32)/255


def degrees(output):
    logits = np.asarray(output, dtype=np.float64).ravel()
    require(logits.shape == (66,) and np.isfinite(logits).all(), "无效的姿态分布")
    return float(3*np.average(np.arange(66), weights=np.exp(logits-logits.max())) - 97.5)


def motion(model, image):
    pitch, yaw, roll, translation, expression, scale, canonical = model.run(None, {"img": tensor(image)})
    translation = translation[0].copy()
    translation[2] = 0
    angles = [degrees(v) for v in (pitch, yaw, roll)]
    row = np.concatenate([angles, translation, expression.ravel(), scale.ravel(), canonical.ravel()]).astype("<f4")
    require(row.shape == (133,) and np.isfinite(row).all() and row[69] > 0, "无效的三维姿态")
    return row


def rotation(angles):
    sx, sy, sz = np.sin(np.radians(angles))
    cx, cy, cz = np.cos(np.radians(angles))
    return np.array([[cz*cy, sz*cy, -sy],
                     [cz*sy*sx-sz*cx, sz*sy*sx+cz*cx, cy*sx],
                     [cz*sy*cx+sz*sx, sz*sy*cx-cz*sx, cy*cx]], np.float32)


def identity_points(identity):
    canonical = identity[70:].reshape(21, 3)
    expression = identity[6:69].reshape(21, 3)
    return (identity[69]*(canonical @ rotation(identity[:3])+expression)+identity[3:6]).astype("<f4")


def filter_take(motion_rows, radius=2):
    """Robust non-causal smoothing confined to one uninterrupted shot."""
    if radius == 0:
        return motion_rows.copy()
    n = len(motion_rows)
    index = np.arange(n)[:, None] + np.arange(-radius, radius+1)
    windows = motion_rows[np.clip(index, 0, n-1)]
    median = np.median(windows, axis=1, keepdims=True)
    weights = np.exp(-.5*(np.arange(-radius, radius+1)/(.55*radius))**2)
    # Keep real motion but suppress isolated estimates caused by overlays.
    deviation = np.median(np.abs(windows-median), axis=1, keepdims=True)
    floor = np.full(motion_rows.shape[1], .002, dtype=np.float32)
    floor[:3] = 1.75
    tolerance = np.maximum(floor, 3.5*deviation)
    cleaned = np.clip(windows, median-tolerance, median+tolerance)
    return np.average(cleaned, axis=1, weights=weights).astype("<f4")


def drive(identity, rows, rule, start):
    """Preserve identity geometry. Import relative expression and capped pose."""
    lo, hi = rule["trusted"]
    n = len(rows)
    require(start <= lo <= hi < start+n, "可靠帧范围不在镜头内")
    selected = rows[np.clip(np.arange(n), lo-start, hi-start)]
    filtered = filter_take(selected, rule["radius"])
    zero = rule["neutral"]
    require(zero is None or lo <= zero <= hi, "中性表情帧不在可靠帧范围内")
    neutral = np.median(filtered[lo-start:hi-start+1], axis=0) if zero is None else rows[zero-start]
    base = identity_points(identity)
    canonical = identity[70:].reshape(21, 3)
    gain = np.array(rule["angleGain"], np.float32)
    angles = (filtered[:, :3]-neutral[:3])*gain + np.array(rule["offset"], np.float32)
    angles = np.clip(angles, [-22., -22., -4.], [12., 22., 4.]).astype("<f4")
    differences = (filtered[:, 6:69]-neutral[6:69])*rule["expressionGain"]
    norm = np.linalg.norm(differences, axis=1, keepdims=True)
    differences *= np.minimum(1., .125/np.maximum(1e-6, norm))
    reference = rotation(neutral[:3])
    poses = np.stack([rotation(neutral[:3]+delta)-reference for delta in angles])
    target = base + identity[69]*(canonical @ poses + differences.reshape(n, 21, 3))
    require(target.shape == (n, 21, 3) and np.isfinite(target).all(), "无效的驱动轨迹")
    return target.astype("<f4")


def fingerprint(volume, points, runtime):
    require(volume.shape == (1, 32, 16, 64, 64) and np.isfinite(volume).all(), "外观特征无效")
    require(points.shape == (21, 3) and np.isfinite(points).all(), "身份关键点无效")
    digest = hashlib.sha256(("v1:"+WEIGHTS[DECODER]+":"+runtime).encode("ascii"))
    digest.update(np.ascontiguousarray(volume, "<f4"))
    digest.update(np.ascontiguousarray(points, "<f4"))
    return digest.digest()


def cache_key(prefix, points):
    require(points.shape == (21, 3) and np.isfinite(points).all(), "驱动关键点无效")
    return hashlib.sha256(prefix+np.ascontiguousarray(points, "<f4").tobytes()).hexdigest()


def render(decoder, volume, source, target):
    inputs = {"kp_source": source[None], "kp_driving": target[None], "feature_3d": volume}
    rgb = decoder.run(None, inputs)[0]
    require(rgb.shape == (1, 3, SIZE, SIZE) and np.isfinite(rgb).all(), "解码器返回无效画面")
    return np.ascontiguousarray(np.rint(np.clip(rgb[0], 0, 1)*255).astype(np.uint8).transpose(1, 2, 0))


def read_plate(directory, key):
    file = directory / (key+".rgb")
    require(len(key) == 64 and all(ch in "0123456789abcdef" for ch in key)
            and review.local(directory, file) == file and file.is_file()
            and file.stat().st_size == PLATE_BYTES+32, "换脸帧缓存路径或大小异常")
    raw = file.read_bytes()
    require(hashlib.sha256(bytes.fromhex(key)+raw[32:]).digest() == raw[:32], "换脸帧缓存损坏")
    return np.frombuffer(raw, np.uint8, offset=32).reshape(SIZE, SIZE, 3)


def cached(directory, key, infer):
    require(len(key) == 64 and all(ch in "0123456789abcdef" for ch in key), "无效的帧指纹")
    file = directory / (key+".rgb")
    if file.exists():
        return read_plate(directory, key), True
    require(infer is not None, "缺少已校验的三维渲染帧")
    frame = infer()
    require(frame.dtype == np.uint8 and frame.shape == (SIZE, SIZE, 3), "无效的缓存画面")
    body = frame.tobytes()
    signature = hashlib.sha256(bytes.fromhex(key)+body).digest()
    with tempfile.TemporaryDirectory(dir=directory, prefix="render-") as tmp:
        staged = Path(tmp) / "frame"
        staged.write_bytes(signature+body)
        try:
            assemble.publish_files([(staged, file)])
        except FileExistsError:
            # Another worker finished the same content-addressed frame.
            # Validate its signature and content before sharing the result.
            existing = read_plate(directory, key)
            require(np.array_equal(existing, frame), "并行渲染返回了不同画面")
            return existing, True
    return read_plate(directory, key), False
