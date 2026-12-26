"""Combine cached local predictions into an aligned, protected lossless matte."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile

from . import assemble, coat, matte_io, review, segment

require = review.require


def render(raw, out, plan, guides, cache):
    with coat.video_reader(raw, plan) as data:
        return render_frames(data, out, plan, guides, cache)


def render_frames(data, out, plan, guides, cache):
    import cv2 as cv
    import numpy as np
    from . import coat_tracking as tracking, head_matte, head_track
    first, end = plan["range"]
    w, h = plan["size"]
    frames = []
    neutral = bytes([128])*(w*h//2)
    label_bands = plan.get("protect", {}).get("scrollingText", [])

    def read(n):
        return tracking.planes(data(n), w, h)

    protected = tracking.protection(plan, read)

    def samples(shot, pending):
        track, item, rows, depths = shot
        for offset, n in enumerate(range(*item["range"])):
            rgb, prompts, scores, masks, key, _ = segment.candidates(plan, shot, n, read, cache)
            matte, stats = head_matte.choose_mask(item["crop"], track["kind"], rows[offset], depths[offset],
                                                 rgb, prompts, scores, masks)
            light = cv.cvtColor(rgb, cv.COLOR_RGB2GRAY)
            pending[n] = ({"frame": n, **stats, "key": key, "kind": track["kind"],
                           "proposalPixels": int((matte > .5).sum())}, rgb)
            yield n, light, matte

    with out.open("xb") as stream:
        def gap(stop):
            while first+len(frames) < stop:
                frames.append({"frame": first+len(frames), "kind": None, "candidate": None,
                               "reason": "untracked", "editablePixels": 0})
                stream.write(bytes([16])*(w*h))
                stream.write(neutral)

        for shot in head_track.shots(plan, guides, read):
            track, item, positions, _ = shot
            gap(item["range"][0])
            scope = tracking.exclude(protected, track.get("exclusions", []))
            area, half = tracking.block(item["crop"])
            flank = track.get("flank")
            if flank:
                crop = flank["crop"]
                side_rect, _ = tracking.block(crop)
                first_side = flank["anchors"][0][0]
                side_rows = tracking.positions({"kind": "cap", "anchors": flank["anchors"]}, None)
                tracking.require_separate(crop, item["crop"])
            backdrop = None
            if track.get("stationary"):
                backdrop = tracking.background_sample(positions, item["range"][0], lambda n: read(n)[0])
            pending = {}
            for frame, alpha in head_matte.temporal(samples(shot, pending)):
                stats, rgb = pending.pop(frame)
                require(first+len(frames) == frame, "分割帧号不连续")
                r, g, b = cv.split(rgb.astype(np.float32))
                luma = .2126*r + .7152*g + .0722*b
                allowed = tracking.protect_titles(scope[area], luma, item["crop"][1], label_bands)
                # Coarse cap tracks follow only the dark portions of the fur.
                if track["kind"] == "cap":
                    alpha *= (1-tracking.smooth(19, 37, r-g)) * (1-tracking.smooth(67, 134, luma))
                    cx, cy, rx, ry, strength = positions[frame-item["range"][0]]
                    left, top, right, bottom = item["crop"]
                    if backdrop is not None:
                        y, x = np.ogrid[top:bottom, left:right]
                        radius = ((x-cx)/rx)**2 + ((y-cy)/ry)**2
                        guard = tracking.stationary_guard(read(frame)[0][area], backdrop[half], radius)
                        alpha *= guard
                    # A bright paw can cover the entire head. Do not lock
                    # onto distant furniture or dark outlines of subtitles.
                    visible = np.count_nonzero((alpha > .35) & (luma < 73) & (allowed > .5))
                    coverage = visible/(rx*ry)
                    trust = (tracking.smooth(.115, .31, strength)
                             * tracking.smooth(.30, .60, stats.get("score", 0.))
                             * tracking.smooth(.038, .17, coverage))
                    stats["darkSupport"] = round(float(coverage), 4)
                    if trust <= .02:
                        stats.setdefault("reason", "insufficient-visible-fur")
                        alpha[:] = 0
                    else:
                        alpha *= trust
                else:
                    # Preserve intervening warm fingers / toe beans.
                    alpha *= 1-tracking.smooth(26, 49, r-g) * tracking.smooth(75, 137, r)
                constrained = np.minimum(alpha, allowed)
                region = matte_io.luma_bytes(tracking.prevent_bleed(constrained))
                writable = tracking.prevent_bleed((region > 16).astype(np.uint8))
                region[writable == 0] = 16
                require(not np.any((region > 16) & (allowed == 0)), f"第 {frame} 帧蒙版侵入保护区")
                picture = np.full((h, w), 16, np.uint8)
                picture[area] = region
                if flank and first_side <= frame < first_side+len(side_rows):
                    tracking.require_separate(crop, tracking.bounds("cap", positions[frame-item["range"][0]], w, h))
                    side_rgb = tracking.rgb_region(read(frame), crop)
                    mask, light, _ = tracking.flank_mask(side_rgb, crop, side_rows[frame-first_side])
                    limit = tracking.protect_titles(scope[side_rect], light, crop[1], label_bands)
                    zone = matte_io.luma_bytes(tracking.prevent_bleed(np.minimum(limit, mask)))
                    zone[tracking.prevent_bleed((zone > 16).astype(np.uint8)) == 0] = 16
                    require(not np.any((zone > 16) & (limit == 0)), "侧身蒙版侵入保护区")
                    picture[side_rect] = zone
                    stats["flankPixels"] = int(np.count_nonzero(zone > 16))
                stream.write(picture)
                stream.write(neutral)
                frames.append({**stats, "editablePixels": int(np.count_nonzero(picture > 16)),
                               "interiorPixels": int(np.count_nonzero(picture >= 126))})
            require(not pending, "存在没有处理的分割帧")
            print(f"完成原片 {item['range'][0]} 至 {item['range'][1]-1} 帧的选区与遮挡检查", flush=True)
        gap(end)
    require(len(frames) == end-first and any(f["editablePixels"] for f in frames), "逐帧蒙版为空或不完整")
    return frames


def build(ffmpeg, plan_path, guide_path, cache_path, out):
    import cv2 as cv
    from . import head_track, sam_cpu
    cv.setNumThreads(2)
    root, plan, guides, source, phash, ghash = segment.input_set(plan_path, guide_path)
    head_track.validate_guides(plan, guides)
    cache = review.local(root, cache_path.absolute())
    target = review.local(root, out.absolute(), exists=False)
    require(not target.exists(), "请指定新的蒙版输出目录")
    info = assemble.probe_video(ffmpeg, source)
    coat.check_video(info, plan, source=True)
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix="matte-") as folder:
        work = Path(folder)
        raw, masks, video = work/"source.yuv", work/"mask.yuv", work/matte_io.NAME
        coat.decode(ffmpeg, source, raw, plan)
        log = render(raw, masks, plan, guides, cache)
        matte_io.encode(ffmpeg, masks, video, plan)
        decoded_hash = assemble.sha256(masks)
        check = matte_io.verify(ffmpeg, video, work/"decoded.yuv", plan, decoded_hash)
        require(assemble.sha256(source) == plan["source"]["sha256"] and assemble.sha256(plan_path) == phash
                and assemble.sha256(guide_path) == ghash, "蒙版导出期间原片或输入计划发生变化")
        receipt = work/matte_io.RECEIPT
        record = {"kind": "pet-head-matte", "version": 1, "forPublication": False, "protected": True,
                  "file": video.name, "sha256": assemble.sha256(video), "decodedSha256": decoded_hash,
                  "sourceSha256": plan["source"]["sha256"], "geometrySha256": matte_io.geometry_hash(plan),
                  "planSha256": phash, "guidesSha256": ghash, "range": plan["range"], "size": plan["size"],
                  "video": check, "model": {"repository": sam_cpu.REPOSITORY, "revision": sam_cpu.REVISION},
                  "notes": "White marks editable fur and face regions. Review paws, other pets and overlays.",
                  "emptyFrames": [f["frame"] for f in log if not f["editablePixels"]], "frames": log}
        receipt.write_text(json.dumps(record, ensure_ascii=False, allow_nan=False, indent=2), encoding="utf8")
        target.mkdir(exist_ok=False)
        assemble.publish_files([(p, target/p.name) for p in (video, receipt)])
    return record


def main():
    parser = argparse.ArgumentParser(description="本地蒙版和逐帧检查，依赖分割缓存")
    for name in ("plan", "guides", "ffmpeg", "cache", "out"):
        parser.add_argument("--"+name, type=Path, required=True)
    args = parser.parse_args()
    try:
        record = build(args.ffmpeg, args.plan, args.guides, args.cache, args.out)
        print(json.dumps({k: record[k] for k in ("file", "sha256", "video", "emptyFrames")}, ensure_ascii=False))
    except (ValueError, OSError, KeyError, TypeError, ImportError, RuntimeError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
