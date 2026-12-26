"""Pinned, optional SAM 2.1 Tiny inference on a single RGB video crop.

No model code, weights or footage are downloaded. Each prompt returns three
candidate masks. Temporal tracking and protection are separate from inference.
"""
import hashlib
import json
from pathlib import Path
import tempfile
import zlib

import cv2 as cv
import numpy as np

from . import assemble, review

REVISION = "b9034919d2d898944252ac8984061e0efa48ed21"
REPOSITORY = "onnx-community/sam2.1-hiera-tiny-ONNX"
WEIGHTS = {
    "prompt_encoder_mask_decoder.onnx": "874414704c5d686db7d206a35f6e15d26563d50c8c4468fccc6739bd7e491dcf",
    "prompt_encoder_mask_decoder.onnx_data": "e9874d900dd4134ed60eab1e97910327c2419e0b2954485d8fd6e7f1a1470f47",
    "vision_encoder.onnx": "4f30aacd3aaefbca81a0b7fe4c1fc96345570ea0a6f80ced599493d1b3be2e8c",
    "vision_encoder.onnx_data": "e83df9866a5afe68ea7f0f721f18f65137fc3acbf0da1c74e946d363e09c69cc"
}
MASK_SIZE = 256
IMAGE_SIZE = 1024
CANDIDATES = 3
CACHE_VERSION = 1


def verify_weights(directory):
    root = directory.resolve(strict=True)
    for name, checksum in WEIGHTS.items():
        file = review.local(root, root / name)
        review.require(file == root / name and file.is_file() and assemble.sha256(file) == checksum,
                       f"SAM 2.1 Tiny 权重不匹配，请检查版本和文件 {name}")


def prepare(crop):
    """ImageNet normalization used by the pinned feature extractor."""
    rgb = cv.resize(crop, (IMAGE_SIZE, IMAGE_SIZE), interpolation=cv.INTER_LINEAR).astype(np.float32) / 255
    rgb -= np.array([.485, .456, .406], np.float32)
    rgb /= np.array([.229, .224, .225], np.float32)
    return np.ascontiguousarray(rgb.transpose(2, 0, 1)[None, ...])


def prompt_inputs(crop, prompt):
    """Frame-space box and labelled points -> a single object in one batch."""
    left, top, right, bottom = crop
    box, fg, bg = prompt
    offset = np.array([left, top], np.float32)
    size = np.array([right-left, bottom-top], np.float32)
    scale = IMAGE_SIZE / size
    xy = np.array([fg+bg], np.float32) - offset
    bounds = np.array(box, np.float32).reshape(2, 2) - offset
    review.require(fg and np.all(xy >= 0) and np.all(xy < size) and np.all(bounds[0] >= 0)
                   and np.all(bounds[1] <= size) and np.all(bounds[0] < bounds[1]), "猫头提示越出裁切范围")
    return {"input_points": (xy*scale)[None, ...],
            "input_labels": np.array([[[1]*len(fg)+[0]*len(bg)]], np.int64),
            "input_boxes": (bounds*scale).reshape(1, 1, 4)}


class Segmenter:
    def __init__(self, directory, threads=3):
        verify_weights(directory)
        import onnxruntime as ort
        self.runtime = ort.__version__
        review.require(type(threads) is int and 1 <= threads <= 16, "CPU 线程数应在 1 到 16 之间")
        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        options.inter_op_num_threads = 1
        options.enable_cpu_mem_arena = False
        options.enable_mem_pattern = False
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")

        def load(name):
            return ort.InferenceSession(str(directory / name), sess_options=options, providers=["CPUExecutionProvider"])

        self.encoder = load("vision_encoder.onnx")
        self.decoder = load("prompt_encoder_mask_decoder.onnx")

    def infer(self, rgb, crop, prompts):
        features = self.encoder.run(None, {"pixel_values": prepare(rgb)})
        feature_inputs = {f"image_embeddings.{index}": value for index, value in enumerate(features)}
        candidates, scores = [], []
        for prompt in prompts:
            outputs = self.decoder.run(None, {**feature_inputs, **prompt_inputs(crop, prompt)})
            confidence, logits = outputs[0][0, 0], outputs[1][0, 0]
            review.require(logits.shape == (CANDIDATES, MASK_SIZE, MASK_SIZE)
                           and confidence.shape == (CANDIDATES,) and np.isfinite(logits).all()
                           and np.isfinite(confidence).all(), "模型输出无效")
            candidates.extend(logits)
            scores.extend(confidence)
        return np.array(scores, np.float32), np.stack(candidates)


def cache_key(source_hash, frame, crop, prompts, rgb):
    # Reuse across paint variations, never across source pixels, model,
    # frame numbers, crop, or a change to user input / inferred prompts.
    header = json.dumps([CACHE_VERSION, REVISION, source_hash, frame, crop, prompts],
                        ensure_ascii=True, separators=(",", ":"), allow_nan=False)
    digest = hashlib.sha256(header.encode("ascii"))
    digest.update(np.ascontiguousarray(rgb))
    return digest.hexdigest()


def pack(key, scores, masks):
    # 1/16 logit precision at the boundary. Saturation at +/- 8 has no
    # material effect once the logits are mapped to a soft silhouette.
    body = scores.astype("<f4").tobytes() + np.rint(masks*16).clip(-127, 127).astype(np.int8).tobytes()
    signature = hashlib.sha256(bytes.fromhex(key) + body).digest()
    return signature + zlib.compress(body, level=2)


def unpack(key, raw, count):
    size = (MASK_SIZE**2+4)*count
    decoder = zlib.decompressobj()
    try:
        body = decoder.decompress(raw[32:], size+1)
    except zlib.error as error:
        raise ValueError("分割缓存压缩数据损坏") from error
    review.require(len(body) == size and decoder.eof and not decoder.unused_data
                   and hashlib.sha256(bytes.fromhex(key)+body).digest() == raw[:32], "分割缓存与帧或提示不一致")
    scores = np.frombuffer(body, "<f4", count=count)
    review.require(np.isfinite(scores).all(), "缓存分数异常")
    masks = np.frombuffer(body, np.int8, offset=4*count).reshape(count, MASK_SIZE, MASK_SIZE)
    return scores, masks.astype(np.float32)/16


def cached(directory, key, prompts, infer):
    file = directory / (key + ".masks")
    count = CANDIDATES * len(prompts)
    if file.exists():
        review.require(review.local(directory, file) == file and file.is_file()
                       and file.stat().st_size < (MASK_SIZE**2+512)*count, "分割缓存路径或大小异常")
        return (*unpack(key, file.read_bytes(), count), True)
    review.require(infer is not None, "缺少已校验的帧缓存，需先运行推理")
    raw = pack(key, *infer())
    result = unpack(key, raw, count)
    with tempfile.TemporaryDirectory(prefix="sam-", dir=directory) as work:
        staged = Path(work) / "pending"
        staged.write_bytes(raw)
        assemble.publish_files([(staged, file)])
    return (*result, False)
