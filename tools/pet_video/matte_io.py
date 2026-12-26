"""An 8-bit local pet matte stored as a lossless grayscale video in YUV420p.

Luma 16 means protected, 235 means inside. Neutral chroma and accurate
presentation timestamps are verified after encoding and again before use.
"""
import hashlib
import json
from pathlib import Path

from . import assemble, coat, review

require = review.require
NAME = "head-mask.mp4"
RECEIPT = "head-mask.json"


def geometry_hash(plan):
    """Changing colour or fine detail must not require new inference."""
    binding = {"source": plan["source"]["sha256"], "size": plan["size"], "range": plan["range"],
               "fps": plan["fps"], "protect": plan.get("protect", {}),
               "tracks": [{k: v for k, v in row.items() if k not in {"texture", "strength", "strands"}}
                          for row in plan["tracks"]]}
    return hashlib.sha256(json.dumps(binding, sort_keys=True, allow_nan=False,
                                     separators=(",", ":")).encode("utf-8")).hexdigest()


def luma_bytes(matte):
    import numpy as np
    return np.rint(np.clip(matte, 0., 1.)*219+16).astype(np.uint8)


def encode(ffmpeg, raw, path, plan):
    w, h = plan["size"]
    assemble.run(ffmpeg, [*coat.CHECK, "-f", "rawvideo", "-pixel_format", "yuv420p", "-video_size", f"{w}x{h}",
                         "-framerate", plan["fps"], *coat.COLOR, "-i", raw, "-an", "-map_metadata", "-1",
                         "-c:v", "libx264", "-qp", "0", "-threads", "3", "-preset", "fast", *coat.COLOR,
                         "-pix_fmt", "yuv420p", "-fps_mode", "passthrough", "-movflags", "+faststart", path],
                 timeout=600)


def verify(ffmpeg, video, decoded, plan, digest):
    import numpy as np
    w, h = plan["size"]
    first, end = plan["range"]
    info = assemble.probe_video(ffmpeg, video)
    coat.check_video(info, {**plan, "sound": "silent"})
    coat.decode(ffmpeg, video, decoded, {**plan, "range": [0, end-first]}, check_timing=True)
    require(assemble.sha256(decoded) == digest, "分割蒙版逐像素校验不通过")
    with decoded.open("rb") as stream:
        for frame in range(first, end):
            y = np.frombuffer(stream.read(w*h), dtype=np.uint8)
            uv = np.frombuffer(stream.read(w*h//2), dtype=np.uint8)
            require(len(y) == w*h and y.min() >= 16 and y.max() <= 235
                    and len(uv) == w*h//2 and np.all(uv == 128), f"原片帧 {frame} 的蒙版颜色不合规")
    return info


def read(ffmpeg, root, plan, tmp):
    """Validate geometry, encoded file and raw pixels before trusting the mask."""
    path = review.verified_file(root, plan["matte"], {".json"})
    report = review.read_record(root, path, plan["matte"]["sha256"])
    require(report.get("kind") == "pet-head-matte" and report.get("version") == 1
            and report.get("forPublication") is False and report.get("sourceSha256") == plan["source"]["sha256"]
            and report.get("geometrySha256") == geometry_hash(plan)
            and report.get("range") == plan["range"] and report.get("size") == plan["size"]
            and report.get("protected") is True and report.get("file") == NAME, "蒙版与当前录屏、帧序或保护区不符")
    video = review.verified_file(root, {"path": path.parent/NAME, "sha256": report["sha256"]}, {".mp4"})
    decoded = Path(tmp) / "matte.yuv"
    verify(ffmpeg, video, decoded, plan, report["decodedSha256"])
    return decoded, {"sha256": report["sha256"], "reportSha256": plan["matte"]["sha256"],
                     "geometrySha256": report["geometrySha256"], "method": "SAM 2.1 Tiny + bidirectional flow"}
