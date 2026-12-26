"""Select plausible head regions, protect occluders and stabilize only the matte.

No part of the recorded picture is warped. Flow is used to compare confidence
across frames in the same take. A missing prediction is never carried forward.
"""
import math

import cv2 as cv
import numpy as np

from .coat_tracking import smooth, temple_turn
from .head_track import face_geometry


def connected(binary, points):
    """Discard islands containing no positive guide, even if visually large."""
    count, labels = cv.connectedComponents(binary.astype(np.uint8))
    keep = np.zeros(count, bool)
    for x, y in points:
        if 0 <= x < labels.shape[1] and 0 <= y < labels.shape[0]:
            keep[labels[y, x]] = True
    keep[0] = False
    return keep[labels]


def angular_regions(crop, kind, row, depth):
    left, top, right, bottom = crop
    yy, xx = np.ogrid[top:bottom, left:right]
    if kind == "face":
        x, y, dx, dy, extent, height, nose = face_geometry(row, depth)
        u = ((xx-x)*np.float32(dx)+(yy-y)*np.float32(dy)).astype(np.float32)/extent**2
        v = ((yy-y)*np.float32(dx)-(xx-x)*np.float32(dy)).astype(np.float32)/extent**2
        up = np.maximum(0, -v)/(height+.12)
        down = np.maximum(0, v)/(.73+nose)
        radius = np.hypot(u*.91, up+down)
        core = 1-smooth(.63, .94, radius)
        # Pull the field down with the muzzle, without extending onto the
        # chest when the kitten is looking upward.
        core = np.maximum(core, 1-smooth(.6, 1., np.hypot(u/.70, (v-nose-.13)/.61)))
        outer = 1-smooth(1.08, 1.31, radius)
        turn = temple_turn(row, depth)
        if turn:
            # The eye baseline contracts on a turn. Keep the near temple
            # eligible only above the eye, within the predicted head mask.
            back = up*smooth(.12, .66, up)
            field = np.hypot(.77*(u+.55*turn*back), .88*up+down)
            extra = smooth(.18, .52, up)*smooth(.27, .78, -u*turn)
            outer = np.maximum(outer, (1.-smooth(1.10, 1.36, field))*extra)
    else:
        x, y, rx, ry = map(float, row[:4])
        extent = min(rx, ry)
        radius = np.hypot((xx-x)/rx, (yy-y)/ry).astype(np.float32)
        core = 1-smooth(.45, .96, radius)
        outer = 1-smooth(.92, 1.14, radius)
    return core, outer, extent


def guided(guide, mask, radius, noise=16.):
    """Local linear matte refinement near edges of the real measured luma."""
    kernel = (2*radius+1, 2*radius+1)

    def mean(field):
        return cv.boxFilter(field, cv.CV_32F, kernel)

    light = guide.astype(np.float32)
    m = mean(light)
    base = mean(mask)
    variance = np.maximum(0, mean(light*light)-m*m)
    slope = (mean(light*mask)-m*base)/(variance+noise**2)
    return (mean(slope)*light+mean(base-slope*m)).clip(0, 1)


def choose_mask(crop, kind, row, depth, rgb, prompts, scores, masks):
    """Use a broad outline where consistent, a tight one near negative hints."""
    w, h = rgb.shape[1], rgb.shape[0]
    if not prompts:
        return np.zeros((h, w), np.float32), {"candidate": None, "reason": "no-visible-guide"}
    box, fg, bg = prompts[-1]
    left, top = crop[:2]
    sy, sx = masks.shape[1]/h, masks.shape[2]/w

    def relative(points):
        return [(min(int((x-left)*sx), masks.shape[2]-1), min(int((y-top)*sy), masks.shape[1]-1))
                for x, y in points]

    inside, outside = relative(fg), relative(bg)
    core, outer, extent = angular_regions(crop, kind, row, depth)
    core_low = cv.resize(core, masks.shape[1:][::-1], interpolation=cv.INTER_AREA)
    outer_low = cv.resize(outer, masks.shape[1:][::-1], interpolation=cv.INTER_AREA)
    expected_area = max(1., (box[2]-box[0])*(box[3]-box[1])*sx*sy)
    core_size = max(1., float(core_low.sum()))
    proposals = []
    for i, (likelihood, logits) in enumerate(zip(scores, masks)):
        raw = cv.GaussianBlur(logits, (0, 0), 1.65)
        positive = raw > 0
        missed = sum(not positive[y, x] for x, y in inside)
        leaks = sum(bool(positive[y, x]) for x, y in outside)
        select = connected(positive, inside)
        area = int(select.sum())
        if area < .025*expected_area:
            continue
        footprint = area/expected_area
        partial = float(core_low[select].sum())/core_size
        spill = 1-float(outer_low[select].sum())/area
        # Predicted IoU is a prior, not an overriding reason to include a paw.
        grade = (.5*float(likelihood) + .36*partial - .17*min(4, missed)
                 - .21*min(4, leaks) - .74*spill - .38*max(0., footprint-.70))
        if kind == "cap":
            grade -= .19*max(0., footprint-.48)
        confidence = smooth(-.93, .93, raw)
        reach = cv.dilate(select.astype(np.uint8), np.ones((5, 5), np.uint8))
        confidence *= reach
        proposals.append((grade, i, confidence, missed, leaks))
    if not proposals:
        return np.zeros((h, w), np.float32), {"candidate": None, "reason": "no-positive-component"}
    proposals.sort(key=lambda item: -item[0])
    grade, idx, _, missed, leaks = proposals[0]

    def blend(options):
        total = sum(math.exp(7*(q-grade)) for q, *_ in options)
        return sum(math.exp(7*(q-grade))*values for q, _, values, *_ in options)/total

    primary = blend(proposals)
    if kind == "face":
        wide = [p for p in proposals if p[1] % 3 == 0]
        tight = [p for p in proposals if p[1] % 3 == 2]
        if wide and tight:
            broad = blend(wide)
            narrow = blend(tight)
            # Require evidence on the broad mask to keep the central white
            # muzzle together. Do not close over external skin or background.
            primary = np.maximum(primary, broad*core_low)
            if outside:
                negative = np.ones(primary.shape, np.uint8)
                for x, y in outside:
                    negative[y, x] = 0
                distance = cv.distanceTransform(negative, cv.DIST_L2, cv.DIST_MASK_PRECISE)
                near = 1-smooth(.09, .49, distance/(extent*min(sx, sy)))
                primary *= 1-near*(1-narrow)*(1-core_low)
    radius = max(1, min(7, round(extent*.043)))
    matte = cv.resize(primary, (w, h), interpolation=cv.INTER_LINEAR)
    light = cv.cvtColor(rgb, cv.COLOR_RGB2GRAY)
    matte = guided(light, matte, radius)
    matte = np.clip((matte-.10)*1.25, 0, 1) * outer
    metrics = {"candidate": int(idx), "rank": round(float(grade), 5),
               "score": round(float(scores[idx]), 5), "missed": int(missed), "leaks": int(leaks)}
    return matte.astype(np.float32), metrics


def flow_pair(a, b):
    """Bidirectional correspondence on the recorded luma, at most 320px."""
    h, w = a.shape
    scale = min(1., 320/max(h, w))
    small = max(1, round(w*scale)), max(1, round(h*scale))

    def reduce(data):
        return cv.resize(data, small, interpolation=cv.INTER_AREA)

    def project(x, y):
        result = cv.calcOpticalFlowFarneback(x, y, None, .5, 4, 17, 3, 7, 1.4, 0)
        result = cv.resize(result, (w, h), interpolation=cv.INTER_LINEAR)
        result *= np.array([w/small[0], h/small[1]], np.float32)
        return result

    low_a, low_b = reduce(a), reduce(b)
    return project(low_a, low_b), project(low_b, low_a)


def neighbor_weight(light, other, forward, backward):
    """Reject large appearance changes, occlusions and inconsistent flow."""
    h, w = light.shape
    yy, xx = np.ogrid[:h, :w]
    x = forward[:, :, 0] + xx.astype(np.float32)
    y = forward[:, :, 1] + yy.astype(np.float32)

    def project(values):
        return cv.remap(values, x, y, cv.INTER_LINEAR, borderMode=cv.BORDER_REPLICATE)

    error = forward + project(backward)
    fb = np.hypot(error[..., 0], error[..., 1])
    change = cv.absdiff(project(other), light).astype(np.float32)
    valid = (x >= 0) & (y >= 0) & (x <= w-1) & (y <= h-1)
    weight = valid * (1-smooth(.6, 3.3, fb)) * (1-smooth(5., 25., change))
    return project, weight


def stabilize(light, matte, neighbors):
    """Blend only adjacent, verified, same-shot masks. No recursive drift."""
    if not neighbors or not np.any(matte):
        return matte
    numerator = matte.copy()
    total = np.ones_like(matte)
    nearby = cv.dilate((matte > .04).astype(np.uint8), np.ones((9, 9), np.uint8))
    for other, mask, forward, backward in neighbors:
        if not np.any(mask):
            continue
        warp, weight = neighbor_weight(light, other, forward, backward)
        weight *= .76
        numerator += weight*warp(mask)
        total += weight
    stable = numerator / total
    # Do not chase a detached patch or create a second silhouette.
    return np.clip(stable * nearby, 0, 1)


def temporal(samples):
    """One-shot generator of (key, stable_alpha). Only keep a three-frame window."""
    previous = current = flow = None
    for following in samples:
        if current is not None:
            key, light, alpha = current
            continuous = key+1 == following[0] and light.shape == following[1].shape
            nxt = flow_pair(light, following[1]) if continuous else None
            neighbors = []
            if flow is not None:
                neighbors.append((previous[1], previous[2], flow[1], flow[0]))
            if nxt is not None:
                neighbors.append((following[1], following[2], nxt[0], nxt[1]))
            yield key, stabilize(light, alpha, neighbors)
            flow = nxt
        previous, current = current, following
    if current is not None:
        neighbors = [] if flow is None else [(previous[1], previous[2], flow[1], flow[0])]
        yield current[0], stabilize(current[1], current[2], neighbors)
