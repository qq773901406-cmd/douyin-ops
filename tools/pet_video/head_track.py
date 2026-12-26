"""Guidance for a single visible pet. Coordinates are in the source frame."""
import math

import cv2 as cv
import numpy as np

from . import coat, coat_tracking as tracking, review

require = review.require


def validate_guides(plan, guides):
    require(guides.get("kind") == "pet-head-guides" and guides.get("sourceSha256") == plan["source"]["sha256"],
            "分割引导与原片不匹配")
    items = guides.get("shots")
    require(isinstance(items, list) and len(items) == len(plan["tracks"]), "每段跟踪都需要独立的分割引导")
    for item, track in zip(items, plan["tracks"]):
        require(isinstance(item, dict) and item.keys() <= {"crop", "exclude", "include", "range", "manualPoints"}
                and coat.valid_rect(item.get("crop"), *plan["size"]) and all(n % 2 == 0 for n in item["crop"]),
                "请检查镜头裁切范围，需要偶数边界")
        require(type(item.get("manualPoints", False)) is bool and
                (not item.get("manualPoints") or track["kind"] == "face"), "仅正脸可手工指定全部分割引导")
        first, end = track["anchors"][0][0], track["anchors"][-1][0]+1
        require(coat.integers(item.get("range"), 2) and item["range"] == [first, end], "引导与跟踪镜头起止帧不符")
        left, top, right, bottom = item["crop"]
        for key in ("exclude", "include"):
            paths = item.get(key, [])
            require(isinstance(paths, list) and len(paths) <= 32, "引导点数量异常")
            for path in paths:
                require(isinstance(path, list) and 1 <= len(path) <= end-first, "请提供逐帧或关键帧引导点")
                last = first-1
                for row in path:
                    require(coat.integers(row, 3) and last < row[0] < end and left <= row[1] < right
                            and top <= row[2] < bottom, "引导点越界或未严格递增")
                    last = row[0]
        if item.get("manualPoints"):
            for frame in range(first, end):
                require(all(len({tuple(p) for p in at_frame(item.get(key, []), frame)}) >= 2
                            for key in ("include", "exclude")), "手工分割引导需逐帧覆盖前景和背景")


def at_frame(paths, frame):
    points = []
    for keys in paths:
        if keys[0][0] <= frame <= keys[-1][0]:
            ts, xs, ys = zip(*keys)
            points.append([round(float(np.interp(frame, ts, v))) for v in (xs, ys)])
    return points


def face_geometry(row, depth):
    ax, ay, bx, by, nx, ny = map(float, row[:6])
    x, y, dx, dy = (ax+bx)/2, (ay+by)/2, bx-ax, by-ay
    scale = math.hypot(dx, dy)
    nose = (dx*(ny-y)-dy*(nx-x))/scale**2
    if depth is None:
        depth = min(1.6, max(.6, .38+1.2*nose))
    return x, y, dx, dy, scale, float(depth), min(.67, max(.09, nose))


def face_prompt(row, depth):
    x, y, dx, dy, scale, height, nose = face_geometry(row, depth)

    def point(u, v):
        return x+u*dx-v*dy, y+u*dy+v*dx

    chin = .64 + nose
    box = (x-1.34*scale, min(y-(height+.25)*scale, y-(height+.14)*scale-abs(dy)*.43),
           x+1.34*scale, y+(chin+.14)*scale)
    inside = [point(-.5, 0), point(.5, 0), point(-.27, -.46*height), point(.29, -.54*height),
              tuple(row[4:6]), point(.04, nose+.34)]
    outside = [point(-1.48, -.08), point(1.48, -.08), point(.0, -height-.33), point(.0, chin+.32)]
    return box, inside, outside


def cap_prompt(rgb, crop, row):
    """Pick visible *neutral* dark fur in an annotated oval, away from text."""
    x, y, rx, ry = map(float, row[:4])
    left, top = crop[:2]
    r, g, b = cv.split(rgb.astype(np.float32))
    smooth = cv.GaussianBlur(.2126*r+.7152*g+.0722*b, (0, 0), max(1., ry*.046))
    score = smooth + np.maximum(0, np.abs(r-g)-15)*2 + np.maximum(0, np.abs(b-g)-20)
    yy, xx = np.ogrid[top:top+len(r), left:left+r.shape[1]]
    points = []
    for u, v in ((-.38, -.12), (.29, .15), (.03, -.32)):
        dist = ((xx-x)/rx-u)**2 + ((yy-y)/ry-v)**2
        iy, ix = np.unravel_index((score+dist*225).argmin(), r.shape)
        if score[iy, ix] < 125 and dist[iy, ix] < .24:
            points.append((left+ix, top+iy))
    box = x-1.27*rx, y-1.07*ry, x+1.26*rx, y+1.23*ry
    outside = [(x+u*rx, y+v*ry) for u, v in ((-1.48, .02), (1.47, .07), (0, -1.31), (0, 1.57))]
    return box, points, outside


def prompts(rgb, item, frame, row, depth, kind):
    """One loose and one directed interpretation per crop, sharing the encoder."""
    left, top, right, bottom = item["crop"]
    if kind == "face":
        box, points, outside = face_prompt(row, depth)
    else:
        if row[4] <= 0:
            return []
        box, points, outside = cap_prompt(rgb, item["crop"], row)

    def visible(values):
        result = []
        for a, b in values:
            x, y = int(round(a)), int(round(b))
            if left <= x < right and top <= y < bottom and [x, y] not in result:
                result.append([x, y])
        return result

    box = [max(left, round(box[0])), max(top, round(box[1])),
           min(right, round(box[2])), min(bottom, round(box[3]))]
    add = at_frame(item.get("include", []), frame)
    remove = at_frame(item.get("exclude", []), frame)
    if item.get("manualPoints"):
        # At extreme yaw the estimated position of the far eye may lie on
        # the floor. Explicitly keyed hints supersede *all* synthetic ones.
        require(kind == "face" and len(add) >= 2 and len(remove) >= 2, "手工引导不完整")
        require(not any(p in remove for p in add), "同一坐标不能同时是前景和背景")
        xs, ys = zip(*add)
        margin = round(.57*math.hypot(row[2]-row[0], row[3]-row[1]))
        box = [max(left, min(xs)-margin), max(top, min(ys)-margin),
               min(right, max(xs)+margin), min(bottom, max(ys)+margin)]
        return [[box, visible(add), visible(remove)]]
    if add and kind == "face":
        # On a strong turn a positive ear landmark can fall outside the
        # default eye-based box. Do not issue contradictory prompts to SAM.
        margin = max(3, round(.46*math.hypot(row[2]-row[0], row[3]-row[1])))
        for x, y in add:
            box = [max(left, min(box[0], x-margin)), max(top, min(box[1], y-margin)),
                   min(right, max(box[2], x+margin)), min(bottom, max(box[3], y+margin))]
    require(not any(t in remove for t in add), "同一坐标不能同时是前景和背景")
    fg = [p for p in visible(add+points) if p not in remove]
    bg = [p for p in visible(outside) if p not in fg]
    if not fg or box[0] >= box[2] or box[1] >= box[3]:
        return []
    variants = [[box, fg, bg]]
    if remove:
        variants.append([box, fg, visible(remove+bg)])
    return variants


def shots(plan, guides, read):
    """Reuse the same bidirectional landmark tracking as the local colour pass."""
    for track, item in zip(plan["tracks"], guides["shots"]):
        start, end = item["range"]
        positions = tracking.positions(track, lambda n: read(n)[0])
        heights = track.get("limits")
        depths = np.interp(np.arange(start, end), *zip(*heights)) if heights else [None]*len(positions)
        yield track, item, positions, depths
