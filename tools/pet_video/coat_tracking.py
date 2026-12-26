"""Motion-guided colour edits and optional local animal portraits on SDR video.

The source video is never geometrically resampled. Positions are in original,
zero-based source frames and pixels throughout.
"""
from functools import lru_cache
import math

import cv2 as cv
import numpy as np


def smooth(low, high, values):
    x = np.clip((values - low) / (high - low), 0, 1)
    return x * x * (3 - 2 * x)


def mix(a, b, amount):
    return a + amount[..., None] * (b - a)


def palette(reference, swatches):
    colors = {}
    for name, points in swatches.items():
        tiles = []
        for x, y in points:
            if not 0 <= x < reference.shape[1] or not 0 <= y < reference.shape[0]:
                raise ValueError("采样点超出了参考图")
            tiles.append(reference[max(0, y-6):y+7, max(0, x-6):x+7].reshape(-1, 3))
        colors[name] = np.median(np.concatenate(tiles), axis=0).astype(np.float32)
    return colors


def positions(track, luma):
    """Track from both ends of each interval. Never run flow across a cut."""
    keys = np.array(track["anchors"], np.float32)
    numbers = keys[:, 0].astype(int)
    start = numbers[0]
    frames = np.arange(start, numbers[-1] + 1)
    rows = np.stack([np.interp(frames, numbers, v) for v in keys.T[1:]], axis=1).astype(np.float32)
    if track["kind"] != "face":
        return rows
    predictions = rows[:, :6].reshape(-1, 3, 2).copy()

    def follow(a, b, step):
        prev = luma(a)
        points = predictions[a-start].copy()
        size = np.array(prev.shape[::-1]) - 1
        estimates = {}
        for i in range(a + step, b, step):
            frame = luma(i)
            expected = predictions[i-start]
            moved, found, error = cv.calcOpticalFlowPyrLK(
                prev, frame, points, None, winSize=(35, 35), maxLevel=2,
                criteria=(cv.TERM_CRITERIA_COUNT | cv.TERM_CRITERIA_EPS, 20, .02))
            inside = ((points >= 0) & (points < size) & (expected >= 0) & (expected < size)).all(axis=1)
            # Respect entries/exits and fall back to the hand-keyed path if
            # motion disagrees with it or a paw passes in front of an eye.
            tolerance = min(12, .12 * np.linalg.norm(expected[1] - expected[0]))
            good = inside & found.ravel().astype(bool) & (error.ravel() < 13)
            good &= np.linalg.norm(moved - expected, axis=1) < tolerance
            points = np.where(good[:, None], moved, expected)
            estimates[i] = points
            prev = frame
        return estimates

    for a, b in zip(numbers, numbers[1:]):
        if b == a + 1:
            continue
        left, right = follow(a, b, 1), follow(b, a, -1)
        for i in range(a+1, b):
            t = float(i-a) / float(b-a)
            estimate = (1-t) * left[i] + t * right[i]
            rows[i-start, :6] = .30 * rows[i-start, :6] + .70 * estimate.ravel()
    return rows


def planes(raw, width, height):
    y, u, v = np.split(raw.reshape(-1), [width * height, width * height * 5 // 4])
    return y.reshape(height, width), u.reshape(height//2, width//2), v.reshape(height//2, width//2)


def block(rect):
    x, y, right, bottom = rect
    return (slice(y, bottom), slice(x, right)), (slice(y//2, bottom//2), slice(x//2, right//2))


def rgb_region(planes_in, rect):
    """Decode a 2x2-aligned BT.709 TV-range region for calculating the change only."""
    y, u, v = planes_in
    area, half = block(rect)
    light = (y[area].astype(np.float32) - 16) * (255/219)

    def chroma(plane):
        values = (plane[half].astype(np.float32) - 128) * (255/224)
        return cv.resize(values, light.shape[::-1], interpolation=cv.INTER_LINEAR)

    cb, cr = chroma(u), chroma(v)
    rgb = cv.merge((light + 1.5748 * cr, light - .187324 * cb - .468124 * cr, light + 1.8556 * cb))
    return np.clip(rgb, 0, 255)


def prevent_bleed(allowed):
    # Protected luma samples must not share a changed 4:2:0 chroma sample.
    # Compare the four corners as strided views. A generic reduction over
    # two non-adjacent axes is costly on every frame of an HD clip.
    valid = (allowed[::2, ::2] > 0) & (allowed[::2, 1::2] > 0)
    valid &= (allowed[1::2, ::2] > 0) & (allowed[1::2, 1::2] > 0)
    return allowed * cv.resize(valid.astype(np.uint8), allowed.shape[::-1], interpolation=cv.INTER_NEAREST)


def exclude(protected, rectangles):
    if not rectangles:
        return protected
    alpha = np.ones(protected.shape, np.uint8)
    for x, y, right, bottom in rectangles:
        alpha[y:bottom, x:right] = 0
    return prevent_bleed(protected * smooth(0, 9, cv.distanceTransform(alpha, cv.DIST_L2, 3)))


def background_sample(rows, first, luma):
    """Estimate the visible backdrop only where the subject moves away.

    Sample outside each keyed oval. A pixel obscured throughout the take
    is unknown. Downsample for storage, leaving the original frames intact.
    """
    h, w = luma(first).shape
    left, top = np.min(rows[:, :2] - rows[:, 2:4], axis=0)
    right, bottom = np.max(rows[:, :2] + rows[:, 2:4], axis=0)
    x, y, x2, y2 = align(left-6, top-6, right+6, bottom+6, w, h)
    if x >= x2 or y >= y2:
        return None
    yy, xx = np.ogrid[y:y2:2, x:x2:2]
    sample_size = yy.size * xx.size
    count = max(1, min(36, 6_000_000 // sample_size))
    stack = []
    for k in range(0, len(rows), math.ceil(len(rows) / count)):
        cx, cy, rx, ry = rows[k, :4]
        outside = ((xx-cx)/rx)**2 + ((yy-cy)/ry)**2 > 1.4
        tile = luma(first+k)[y:y2, x:x2]
        data = cv.resize(tile, (xx.size, yy.size), interpolation=cv.INTER_AREA)
        stack.append(np.where(outside, data.astype(np.uint16), 256))
    values = np.sort(stack, axis=0)
    visible = np.count_nonzero(values < 256, axis=0)
    median = np.take_along_axis(values, (visible//2)[None, ...], axis=0)[0].astype(np.float32)
    median[visible < 3] = -1000
    result = np.full((h//2, w//2), -1000, np.float32)
    result[y//2:y2//2, x//2:x2//2] = median
    return result


def stationary_guard(raw_luma, backdrop, radius):
    """Reduce spill onto a static set without treating unseen pixels as black."""
    small = cv.resize(raw_luma, backdrop.shape[::-1], interpolation=cv.INTER_AREA)
    error = np.abs(small - backdrop)
    stable = (1 - smooth(3, 15, error)) * (1 - smooth(5, 17, cv.blur(error.clip(max=35), (3, 3))))
    # Never punch holes in dark moving fur when the decor behind has a
    # similar luminance. Use the backdrop only at the feathered perimeter.
    stable = cv.GaussianBlur(stable, (0, 0), 2.25)
    weight = smooth(.1, .76, stable)
    perimeter = smooth(.26, .69, radius)
    return 1 - perimeter * cv.resize(weight, raw_luma.shape[::-1], interpolation=cv.INTER_LINEAR)


def write_delta(planes_out, rect, delta):
    """Leave untouched pixels byte-identical until final delivery encoding."""
    y, u, v = planes_out
    area, half = block(rect)
    dr, dg, db = cv.split(delta)
    dy = .2126*dr + .7152*dg + .0722*db

    def add(plane, change):
        plane[:] = np.clip(np.rint(plane + change), 0, 255).astype(np.uint8)

    add(y[area], dy * (219/255))
    for plane, value, scale in ((u, db, 1.8556), (v, dr, 1.5748)):
        diff = cv.resize(value-dy, plane[half].shape[::-1], interpolation=cv.INTER_AREA)
        add(plane[half], diff * (224/255/scale))


def align(x, y, right, bottom, width, height):
    return (max(0, math.floor(x/2)*2), max(0, math.floor(y/2)*2),
            min(width, math.ceil(right/2)*2), min(height, math.ceil(bottom/2)*2))


def protection(plan, get_frame):
    """Feather around exclusions. Detect static bright labels on multiple backgrounds."""
    w, h = plan["size"]
    protect = plan.get("protect", {})
    alpha = np.ones((h, w), np.uint8)
    for x, y, x2, y2 in protect.get("rectangles", []):
        alpha[y:y2, x:x2] = 0
    for x, y, radius in protect.get("circles", []):
        cv.circle(alpha, (x, y), radius, 0, thickness=-1)
    alpha = smooth(0, 6, cv.distanceTransform(alpha, cv.DIST_L2, 3))
    overlay = np.zeros((h, w), np.uint8)
    first, end = plan["range"]
    for field in ("glyphs", "pink"):
        for rect in protect.get(field, []):
            x, y, x2, y2 = rect
            left, top, right, bottom = align(*rect, w, h)
            samples = []
            for i in range(first, end, math.ceil((end-first)/40)):
                p = rgb_region(get_frame(i), (left, top, right, bottom))
                samples.append(p[y-top:y2-top, x-left:x2-left].astype(np.uint8))
            if field == "glyphs":
                low, mid = np.percentile(np.min(samples, axis=-1), (5, 70), axis=0)
                flag = (mid > 162) & (low > 73)
            else:
                red, green, blue = cv.split(np.median(samples, axis=0).astype(np.float32))
                flag = (red > 155) & (red-green > 85) & (blue-green > 22)
            overlay[y:y2, x:x2] |= flag
    alpha *= smooth(.20, 2.45, cv.distanceTransform(1-overlay, cv.DIST_L2, 3))
    return prevent_bleed(alpha)


def protect_titles(alpha, light, top, bands):
    if not bands:
        return alpha
    # Keep bright strokes and their thin dark borders. Limit detection to
    # manually indicated lines so ordinary pale fur stays editable.
    mask = np.zeros(light.shape, np.uint8)
    for y, y2 in bands:
        start, stop = max(0, y-top), min(len(light), y2-top)
        if start >= stop:
            continue
        strip = light[start:stop]
        contrast = strip - cv.erode(strip, np.ones((5, 5), np.uint8))
        mask[start:stop] = (strip > 154) & (contrast > 47)
    if not mask.any():
        return alpha
    distance = cv.distanceTransform(1-mask, cv.DIST_L2, 3)
    return prevent_bleed(alpha * smooth(1.8, 5.3, distance))


def temple_turn(row, depth):
    """Signed yaw cue from the measured nose and foreshortened forehead."""
    if depth is None or depth <= 1.28:
        return 0.
    ax, ay, bx, by, nx, ny = map(float, row[:6])
    dx, dy = bx-ax, by-ay
    u = ((nx-(ax+bx)*.5)*dx+(ny-(ay+by)*.5)*dy)/(dx*dx+dy*dy)
    return math.copysign(float(smooth(.045, .14, abs(u))*smooth(1.28, 1.75, depth)), u)


def bounds(kind, row, width, height, depth=None):
    if kind == "cap":
        x, y, rx, ry = row[:4]
        return align(x-rx-4, y-ry-4, x+rx+4, y+ry+4, width, height)
    ax, ay, bx, by = row[:4]
    d = math.hypot(bx-ax, by-ay)
    turn = temple_turn(row, depth)
    return align(ax-(1.3+.88*max(0., turn))*d, min(ay, by)-2.22*d,
                 bx+(1.3+.88*max(0., -turn))*d, max(ay, by)+.82*d, width, height)


def require_separate(rect, other):
    """The flank and head must not share an editable 4:2:0 block."""
    if (rect[0] < other[2] and rect[2] > other[0]
            and rect[1] < other[3] and rect[3] > other[1]):
        raise ValueError("侧身选区与头部选区重叠，请缩小范围")


def flank_mask(rgb, rect, row):
    """Select only dark, neutral fur that intersects a keyed flank ellipse."""
    left, top, right, bottom = rect
    x, y, rx, ry, power = row
    yy, xx = np.ogrid[top:bottom, left:right]
    u, v = ((xx-x)/rx).astype(np.float32), ((yy-y)/ry).astype(np.float32)
    radius = u*u+v*v
    r, g, b = cv.split(rgb)
    light = .2126*r+.7152*g+.0722*b
    safe = (1.-smooth(16., 26., r-g))*(1.-smooth(10., 28., b-g))
    safe *= 1.-smooth(128., 151., light)
    edge = 1.-smooth(.58, 1.16, radius)
    visible = (safe*edge > .25) & (light < 105.)
    count, labels = cv.connectedComponents(visible.astype(np.uint8))
    evidence = edge*safe*(light < 96.)*(radius < .83)
    areas = np.bincount(labels.ravel(), weights=evidence.ravel(), minlength=count)
    good = (areas > max(6., .008*rx*ry)).astype(np.uint8)
    good[0] = 0
    reach = cv.dilate(good[labels], np.ones((9, 9), np.uint8))
    reach = cv.GaussianBlur(reach.astype(np.float32), (0, 0), 1.65)
    mask = power*smooth(0., .4, power)*edge*safe*reach
    return mask, light, radius


def paint_flank(planes_out, rect, row, colors, protected, bands, strength):
    """Match a filmed side marking without adding eyes or synthetic sharpness."""
    area, _ = block(rect)
    rgb = rgb_region(planes_out, rect)
    mask, light, radius = flank_mask(rgb, rect, row)
    allowed = protect_titles(protected[area], light, rect[1], bands)
    amount = prevent_bleed(np.minimum(mask, allowed))*strength
    tone = .54*colors["cheek"]+.46*colors["brow"]
    tone = .78*tone/max(1., tone[1])+.22
    detail = light-cv.GaussianBlur(light, (0, 0), 2)
    albedo = (98.+.315*light+1.6*np.tanh(detail/9.))*(1.-.035*smooth(.09, .95, radius))
    target = np.maximum(rgb, (albedo[..., None]*tone).clip(0., 255.))
    delta = (target-rgb)*amount[..., None]
    write_delta(planes_out, rect, delta)
    return {"points": [round(float(x), 3) for x in row], "pixels": int(np.count_nonzero(delta.max(axis=2) > 1.))}


def dark_coat(p, colors, grid, row, light, base, background):
    """Back or occluded view, with no inference of facial features."""
    xx, yy = grid
    x, y, rx, ry, strength = row
    r, g, b = cv.split(p)
    radius = ((xx-x) / rx)**2 + ((yy-y) / ry)**2
    dark = 1 - smooth(24, 122, .64*light + .36*base)
    neutral = (1 - smooth(15, 32, r-g)) * (1 - smooth(16, 35, b-g))
    alpha = strength * (1-smooth(.29, 1.0, radius)) * dark * neutral
    if background is not None:
        alpha *= stationary_guard(*background, radius)
    cap = colors["cap"] if "brow" not in colors else .35 * colors["cap"] + .65 * colors["brow"]
    tone = cap * (.43+.006*light)[..., None] + (light-base)[..., None]*.35
    return mix(p, tone, alpha)


@lru_cache(maxsize=1)
def fiber_field():
    """Stable, mean-zero grain with long wisps and wider clumps.

    All frames use one seed. A freshly sampled noise layer would shimmer
    when the subject holds still. The field carries no colour or anatomy.
    """
    rng = np.random.default_rng(817)
    field = np.zeros((992, 1120), np.float32)
    for horizontal, vertical, weight in ((1.34, 6.1, .76), (2.8, 11.2, .46), (5.4, 20., .23)):
        noise = rng.standard_normal(field.shape, dtype=np.float32)
        band = cv.GaussianBlur(noise, (0, 0), horizontal, sigmaY=vertical)
        field += band * (weight / band.std())
    sample = field.clip(-2.4, 2.4)
    sample.flags.writeable = False
    return sample


def fiber_detail(u, v, height, distance):
    """Comb towards the temples, adjusting for head roll and foreshortening."""
    # Interocular distance gives the scale. Project around a rounded brow
    # so that the spacing decreases toward the silhouette.
    depth = max(.62, float(height))
    t = v / depth
    a = np.abs(u) - .18
    b = .075 - t
    radius = np.hypot(a, b)
    theta = np.arctan2(a, b)
    # At the inner eye, wisps run upwards. At the temple they fan out
    # with the existing strands. Use different samples on the two sides.
    x = np.sign(u) * (.30 + .505*theta + .025*np.sin(theta*5+radius*4))
    y = .96*radius - 1.01
    fiber = cv.remap(fiber_field(), (560 + 356*x).astype(np.float32),
                     (690 + 321*y).astype(np.float32), cv.INTER_LINEAR,
                     borderMode=cv.BORDER_REFLECT_101)
    sigma = max(.38, min(1.1, 90/distance))
    return cv.GaussianBlur(fiber, (0, 0), sigma)


def warm_cap(p, colors, grid, row, light, base, background=None):
    """Maintain a seal-brown coat when the pet turns or moves out of focus.

    Only for the tracked, segmented dark region. Do not reconstruct eyes in
    an occlusion. Reduce detail when real edges within the crop are soft.
    """
    xx, yy = grid
    x, y, rx, ry, strength = row
    u, v = (xx-x)/rx, (yy-y)/ry
    radius = u*u+v*v
    red, green, blue = cv.split(p)
    window = 1.-smooth(.50, 1.25, radius)
    neutral = (1-smooth(17., 32., red-green))*(1-smooth(17., 28., blue-green))
    opacity = window*neutral*smooth(.075, .61, strength)
    if background is not None:
        opacity *= stationary_guard(*background, radius)
    far = 1.-smooth(49., 79., rx)
    top = smooth(.94, -.91, v)
    shade = .80+.10*(1.-smooth(0., 1.2, radius))+.17*top+.028*u
    points = (light > 52.) & (light < 143.) & (radius < 1.04) & (red-green < 25.)
    high = cv.GaussianBlur(light, (0, 0), 1)
    sharpness = float(np.percentile(np.abs(high-light)[points], 73)) if points.sum() > 80 else 0.
    focus = float(smooth(1., 5.4, sharpness))*(1.-far)
    grain = np.zeros_like(light)
    if focus > 0:
        f = fiber_detail(.86*u, .75*(v-.72), 1., float(rx)*1.6)
        g = fiber_detail(.46*u, .45*v-.32, 1., float(rx)*.95)
        grain = cv.GaussianBlur(5.2*f+5.7*g, (0, 0), .67+.84*(1.-focus))*focus
    tone = mix(colors["cheek"], colors["brow"], .23+.61*top)
    tint = .82*tone/np.maximum(1., tone[..., 1:2])+.18
    response = (1.-.15*far)*shade
    # Preserve contrast in the dark undercoat. Separate the low frequency
    # lighting from the actual short hairs and keep a soft shoulder so bright
    # edges on the white blaze do not gain a second outline.
    relief = cv.GaussianBlur(light, (0, 0), max(2., min(9., float(rx)*.09)))
    contour = 8.*np.tanh((base-relief)/16.)
    diffuse = 74.+.64*base+12.*np.tanh((light-base)/9.)+contour
    amplified = (diffuse+grain)*response
    target = np.maximum(p, amplified[..., None]*tint)
    return mix(p, target, opacity)


def directional_coat(p, colors, u, v, light, base, tilt, depth, distance, texture, balanced=False):
    """Use sampled colours, never image pixels, from a pose reference.

    Keep the filmed texture and use head pitch to locate the brow in
    foreshortened poses. Bright warm paws and whiskers cross in front.
    """
    height = float(depth) if depth is not None else .38 + 1.2*tilt
    side = np.abs(u)
    brow = smooth(.08, .76, -v / height)
    bridge = .09 + .17 * smooth(-.68, -.03, v / height) + .31 * smooth(.02, .35, v)
    if balanced:
        bridge += .036+.022*smooth(-.7, -.28, v/height)
    crown = height * (1 - .22*side*side)
    area = smooth(-.25, -.01, v+crown) * (1-smooth(.83, 1.14, side))
    area *= 1-smooth(.10+.12*side, .28+.20*side, v)
    r, g, b = cv.split(p)
    area *= (1-smooth(24, 43, r-g)) * (1-smooth(27, 42, g-b))
    # Restore the narrow blaze high on the forehead and the white cheeks.
    sides = smooth(bridge-.11, bridge+.12, side)
    dark = 1-smooth(50, 135, base)
    dark_fur = dark * area
    tone = .33*colors["mask"] + .67*colors["cheek"]
    top = mix(tone, colors["brow"], brow)
    tips = smooth(.50, .84, -v/height) * smooth(.45, .81, side)
    top = mix(top, colors["ear"], tips)
    if "cream" in colors:
        top = mix(colors["cream"], top, sides)
    # Bring back local contrast from the same recorded hair, retaining
    # the shape, illumination and small changes in the direction of fur.
    mid = cv.GaussianBlur(light, (0, 0), 5)
    detail = (light-base)*.94 + (base-mid)*.54
    exposure = .62 + .25*brow + .36*smooth(0, 205, base)
    target = top * exposure[..., None] + detail[..., None]
    if balanced:
        # The forehead is usually lit from above. Preserve that gradient
        # across both source coat colours and the edge of the white blaze.
        light_side = .84+.24*brow + .16*smooth(48., 208., mid)
        dark_side = .63+.25*brow + .16*smooth(12., 174., mid)
        neutral = .76+.26*brow+.11*smooth(36., 178., mid)
        fur = mix(top*light_side[..., None], top*dark_side[..., None], dark)
        fur = mix(fur, top*neutral[..., None], 1-sides)
        # A sharp boundary in the old black patch should not leave a
        # black crease through white fur. Retain finer measured hair.
        signed = (light-base)*.86 + (base-mid)*.29
        signal = 24.*np.tanh(signed/24.)
        target = fur + signal[..., None]
    target += np.maximum(0, light-210)[..., None]*.27
    alpha = (.82*sides*area)*(1-dark) + .95*dark_fur
    if balanced and "cream" in colors and distance > 76:
        # Reconstruct the white centreline from the sampled cream tone and
        # actual illumination. A luminance key alone misses the middle greys
        # in the old black-to-white transition and leaves a travelling seam.
        blaze = (1-sides) * smooth(.07, .24, -v/height) * (1-smooth(.90, 1.08, -v/height))
        fill = smooth(0., 1., blaze)*area
        lit = colors["cream"] * (.93+.17*brow)[..., None]
        lifted = lit + (12.*np.tanh((light-base)/13.))[..., None]
        target = mix(target, lifted, blaze)
        alpha = np.maximum(alpha, fill*(1-.72*smooth(151., 195., base)))
    # Keep light outer whiskers and warm pink pads unpainted.
    alpha *= 1 - .85*smooth(34, 93, light-base)
    if texture > 0 and distance > 76:
        amount = texture * smooth(76, 122, distance)
        fibers = fiber_detail(u, v, height, distance)
        # Balance an originally white temple against a black patch.
        illumination = .082 * dark - .165 * (1-dark)
        if balanced:
            illumination = .046 * dark - .095 * (1-dark)
        eye_shadow = 1 - smooth(.12, .54, np.hypot(side-.48, v))
        illumination -= .13 * eye_shadow * (1-dark)
        target += top * (amount*illumination)[..., None]
        fine = 9*fibers + 1.25*(fibers*fibers-.35)
        confidence = smooth(.11, .32, side) * (1-smooth(.68, 1.05, side))
        confidence *= smooth(-.06, .19, v+crown) * (1-smooth(.00, .25, v))
        # Avoid crossing an already strong wisp, eyelid, or claw.
        texture_in = cv.GaussianBlur(np.abs(light-base), (0, 0), 2.8)
        confidence *= (1-.85*smooth(3, 10, texture_in)) * (1-.84*smooth(10, 39, np.abs(light-base)))
        if balanced:
            confidence *= .86
        target += (amount*fine*confidence)[..., None]
    return mix(p, target, alpha)


def basic_coat(p, colors, u, v, light, base, tilt):
    r, g, _ = cv.split(p)
    side = np.abs(u)
    bridge = .092 + .43 * smooth(-.23, .49, v)
    arc = (.54 + .77*tilt) * (1 - .37*side*side)
    face = smooth(bridge-.10, bridge+.10, side) * (1-smooth(.61, 1.05, side))
    face *= smooth(.025, .26, v+arc) * (1-smooth(.06, .36, v))
    detail = light-base
    tone = colors["mask"]*.68 + colors["cap"]*.32
    shade = tone * (.51 + .72*(light/255))[..., None]
    shade += detail[..., None]*.66 + np.maximum(0, light-207)[..., None]*.31
    out = mix(p, shade, .82 * face * (1-smooth(24, 43, r-g)))
    cap = (1-smooth(69, 135, base)) * (1-smooth(20, 44, r-g))
    cap *= smooth(-.48, -.18, v+arc) * (1-smooth(.10, .31, v)) * (1-smooth(.89, 1.09, side))
    top = colors["cap"] * (.62+.006*light)[..., None] + detail[..., None]*.70
    return mix(out, top, cap*.93)


def reflected_iris(p, color, rx, ry, light, base):
    """Tint iris tissue. Retain the recorded pupil, tear line and glints."""
    radius = np.hypot(rx, ry)
    # Use the existing pupil shadow as well as the tracked ellipse. A round,
    # uniformly bright rim reads as a contact lens when eyelids close.
    pigment = smooth(.29, .635, np.hypot(rx, .84*ry))
    pigment *= (1-smooth(.68, 1.02, radius)) * smooth(1.5, 12., light)
    pigment *= (1-smooth(46., 83., light)) * (1-smooth(7., 19., p[..., 0]-p[..., 1]))
    pigment *= 1-smooth(11., 32., np.abs(light-base))
    # The upper lid shadows a curved cornea. Lift the lighter recorded
    # portion more than the dark portion, without adding a catchlight.
    diffuse = .37 + .58*smooth(-.45, .74, ry)
    exposure = .58 + .42*smooth(4., 39., base)
    grade = color * .74 + color.mean() * .26
    target = grade*(diffuse * exposure)[..., None] + (light*.37+(light-base)*.41)[..., None]
    return mix(p, target, pigment)


def face_color(p, colors, grid, row, light, base, depth, texture=0, natural_eyes=False, balanced=False):
    ax, ay, bx, by, nx, ny, ar, ah, br, bh = row
    xx, yy = grid
    r, g, _ = cv.split(p)
    d = math.hypot(bx-ax, by-ay)
    roll = math.atan2(by-ay, bx-ax)
    xc, yc = (ax+bx)*.5, (ay+by)*.5
    c, s = math.cos(roll), math.sin(roll)
    u = ((xx-xc)*c + (yy-yc)*s)/d
    v = ((yy-yc)*c - (xx-xc)*s)/d
    tilt = np.clip(((nx-xc)*(-s)+(ny-yc)*c)/d, .09, .51)
    if "brow" in colors:
        out = directional_coat(p, colors, u, v, light, base, tilt, depth, d, texture, balanced)
    else:
        out = basic_coat(p, colors, u, v, light, base, tilt)
    detail = light-base
    # Keep the source pupils, corneal highlights and eyelid contours.
    for angle, ex, ey, ew, eh in ((roll-.095, ax, ay, ar, ah), (roll+.165, bx, by, br, bh)):
        dx, dy = xx-ex, yy-ey
        rx = (dx*math.cos(angle) + dy*math.sin(angle))/ew
        ry = (dy*math.cos(angle) - dx*math.sin(angle))/eh
        radius = np.hypot(rx, ry)
        out = mix(out, p, 1-smooth(1.01, 1.62, radius))
        if min(ew, eh) < 4:
            continue
        if natural_eyes:
            patch = radius < 1.02
            if patch.any():
                out[patch] = reflected_iris(p[patch], colors["eye"], rx[patch], ry[patch],
                                             light[patch], base[patch])
            continue
        iris = (1-smooth(54, 94, light))*smooth(1, 11, light)*(1-smooth(.75, 1.04, radius))
        iris *= smooth(.28, .61, np.hypot(rx, ry*.81))
        iris *= (.44+.41*smooth(-.61, .66, ry))*np.clip(.44+light/64, .45, 1)
        iris *= (1-smooth(8, 25, r-g))
        color = colors["eye"] * (.83+.40*np.clip(light/46, .10, 1))[..., None] + .65*detail[..., None]
        out = mix(out, color, iris)
    return out


def edit(planes_out, kind, row, strength, colors, protected, bands, *, depth=None, backdrop=None, texture=0,
         natural_eyes=False, balanced=False, strands=0, portrait=None, match_cap=False, movement=(0., 0.),
         follow_eyelids=False):
    width, height = protected.shape[::-1]
    rect = bounds(kind, row, width, height, depth)
    x, y, right, bottom = rect
    if right <= x or bottom <= y or strength == 0:
        return {"visible": [0., 0.], "pixels": 0, "motionBlur": 0.} if portrait is not None else None
    area, half = block(rect)
    p = rgb_region(planes_out, rect)
    r, g, b = cv.split(p)
    light = .2126*r + .7152*g + .0722*b
    base = cv.GaussianBlur(light, (0, 0), 2)
    yy, xx = np.ogrid[y:bottom, x:right]
    grid = xx.astype(np.float32), yy.astype(np.float32)
    diagnostics = None
    if kind == "face":
        out = face_color(p, colors, grid, row, light, base, depth, texture, natural_eyes, balanced)
        if strands:
            from .strands import paint
            out = paint(out, p, colors, grid, row, light, base, depth, strands)
        if portrait is not None:
            from .portrait_blend import blend, exposure_motion, foreground_support, motion_filter
            undercoat = out if balanced else None
            out, alpha, visible = blend(out, p, grid, row, light, base, *portrait, colors=colors, depth=depth,
                                        follow_eyelids=follow_eyelids)
            distance = math.hypot(row[2]-row[0], row[3]-row[1])
            shutter = exposure_motion(light, grid, row, movement, distance)
            out, blur = motion_filter(out, p, shutter, distance, undercoat=undercoat)
            support = foreground_support(row, grid, light, visible)
            if not np.isscalar(support):
                out = mix(p, out, support)
                alpha *= support
    else:
        background = (planes_out[0][area], backdrop[half]) if backdrop is not None else None
        grade = warm_cap if match_cap else dark_coat
        out = grade(p, colors, grid, row, light, base, background)
    allowed = protect_titles(protected[area], light, y, bands)
    if portrait is not None and kind == "face":
        diagnostics = {"visible": visible, "pixels": int(np.count_nonzero(alpha * allowed * strength > .15)),
                       "motionBlur": round(blur, 4)}
    delta = (np.clip(out, 0, 255) - p) * (allowed * strength)[..., None]
    write_delta(planes_out, rect, delta)
    return diagnostics
