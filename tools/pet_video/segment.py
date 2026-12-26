"""Build a reproducible local cache of guided head-mask candidates.

Run as python -m tools.pet_video.segment. No platform client, uploads, credits,
downloads, or operations on production manifests or publication queues.
"""
import argparse
from pathlib import Path
import subprocess
import sys
import tempfile
from time import monotonic

from . import assemble, coat, review

require = review.require


def input_set(plan_path, guides_path):
    root = (review.PROJECT / "runtime").resolve(strict=True)
    path = review.local(root, plan_path.absolute())
    guide = review.local(root, guides_path.absolute())
    digest, guide_digest = assemble.sha256(path), assemble.sha256(guide)
    plan = review.read_record(root, path, digest)
    guides = review.read_record(root, guide, guide_digest)
    coat.validate(plan)
    source = review.verified_file(root, plan["source"], {".mp4", ".mov", ".mkv"})
    return root, plan, guides, source, digest, guide_digest


def select_frames(values, first, end):
    if not values:
        return set(range(first, end))
    out = set()
    for value in values.split(","):
        parts = value.split("-")
        require(len(parts) in (1, 2) and all(v.isascii() and v.isdigit() for v in parts), "请指定帧号或闭区间")
        a, b = int(parts[0]), int(parts[-1])
        require(first <= a <= b < end, "选择帧未落在原片区间内")
        out.update(range(a, b+1))
    return out


def candidates(plan, shot, frame, read, cache, compute=None):
    """Shared between the inference pass and offline matte refinement."""
    import numpy as np
    from . import coat_tracking as tracking, head_track, sam_cpu
    track, item, positions, depths = shot
    offset = frame-item["range"][0]
    row, depth, crop = positions[offset], depths[offset], item["crop"]
    rgb = np.rint(tracking.rgb_region(read(frame), crop)).astype(np.uint8)
    prompts = head_track.prompts(rgb, item, frame, row, depth, track["kind"])
    scores, masks, key, reused = None, None, None, False
    if prompts:
        key = sam_cpu.cache_key(plan["source"]["sha256"], frame, crop, prompts, rgb)
        infer = (lambda: compute(rgb, crop, prompts)) if compute is not None else None
        scores, masks, reused = sam_cpu.cached(cache, key, prompts, infer)
    return rgb, prompts, scores, masks, key, reused


def infer(raw, plan, guides, model_dir, cache, chosen, threads, *, readonly=False):
    from . import coat_tracking as tracking, head_track, sam_cpu
    start = monotonic()
    w, h = plan["size"]

    def read(frame):
        return tracking.planes(data(frame), w, h)

    model = None
    def compute(rgb, crop, prompts):
        nonlocal model
        if model is None:
            model = sam_cpu.Segmenter(model_dir, threads)
        return model.infer(rgb, crop, prompts)

    done, hits, empty = 0, 0, 0
    with coat.video_reader(raw, plan) as data:
        for shot in head_track.shots(plan, guides, read):
            for frame in range(*shot[1]["range"]):
                if frame not in chosen:
                    continue
                *_, key, reused = candidates(plan, shot, frame, read, cache, None if readonly else compute)
                hits += int(reused)
                empty += int(key is None)
                done += 1
                if done % 25 == 0 or done <= 2:
                    print(f"原片帧 {frame}，已处理 {done}，缓存命中 {hits}，跳过 {empty}，用时 {monotonic()-start:.1f}s",
                          flush=True)
    print(f"共核对 {done} 帧，缓存命中 {hits}，无可见引导 {empty}，用时 {monotonic()-start:.1f}s", flush=True)
    return {"tracked": done, "reused": hits, "skipped": empty, "inferred": done-hits-empty,
            "onnxruntime": getattr(model, "runtime", None)}


def build(args):
    import cv2 as cv
    from . import head_track
    cv.setNumThreads(2)
    root, plan, guides, source, digest, guide_digest = input_set(args.plan, args.guides)
    head_track.validate_guides(plan, guides)
    cache = review.local(root, args.cache.absolute(), exists=args.cached_only)
    model = review.local(root, args.model_dir.absolute()) if args.model_dir is not None else None
    require(args.cached_only or model is not None, "请提供本机模型目录或使用只读缓存模式")
    chosen = select_frames(args.frames, *plan["range"])
    info = assemble.probe_video(args.ffmpeg, source)
    coat.check_video(info, plan, source=True)
    if not args.cached_only:
        cache.mkdir(parents=True, exist_ok=True)
    require(cache.is_dir(), "分割缓存无效")
    with tempfile.TemporaryDirectory(dir=cache.parent, prefix="masks-") as folder:
        original = Path(folder) / "input.yuv"
        coat.decode(args.ffmpeg, source, original, plan)
        infer(original, plan, guides, model, cache, chosen, args.threads, readonly=args.cached_only)
        require(assemble.sha256(source) == plan["source"]["sha256"] and assemble.sha256(args.plan) == digest
                and assemble.sha256(args.guides) == guide_digest, "分割期间原片或提示文件发生了变化")


def main():
    parser = argparse.ArgumentParser(description="按原片帧号生成本地分割缓存")
    parser.add_argument("--plan", type=Path, required=True)
    parser.add_argument("--guides", type=Path, required=True)
    parser.add_argument("--model-dir", type=Path)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--ffmpeg", type=Path, required=True)
    parser.add_argument("--threads", type=int, default=3)
    parser.add_argument("--frames", help="原片零起始帧号或闭区间，可用逗号分隔")
    parser.add_argument("--cached-only", action="store_true", help="不加载模型，只核对已有缓存")
    args = parser.parse_args()
    try:
        build(args)
    except (ValueError, OSError, ImportError, RuntimeError, KeyError, TypeError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
