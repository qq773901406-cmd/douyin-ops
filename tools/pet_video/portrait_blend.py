"""Project the individually decoded animal faces into the recorded shot.

The blue-iris calibration is specific to a blue-eyed target. The recorded
muzzle, teeth, jaw, paws, coat outline and the underlying video do not move.
"""
import math

import cv2 as cv
import numpy as np

from .coat_tracking import fiber_detail, smooth, mix, temple_turn
from .review import require


def blue_eyes(rgb):
    """Two visible iris centroids in the *generated* upright 512px face."""
    r, g, b = cv.split(rgb.astype(np.int16))
    iris = (b-r > 13) & (b-g > 6) & (b > 56) & (r < 173) & (g < 193)
    regions = cv.morphologyEx(iris.astype(np.uint8), cv.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    _, _, stats, centers = cv.connectedComponentsWithStats(regions)
    candidates = [(float(x), float(y)) for box, (x, y) in zip(stats[1:], centers[1:])
                  if 220 <= box[-1] <= 3200 and 15 <= box[2] <= 68 and 11 <= box[3] <= 68
                  and 144 < x < 374 and 174 < y < 301]
    if len(candidates) != 2:
        return None
    (x, y), (x2, y2) = sorted(candidates)
    if not (91 <= x2-x <= 147 and abs(y-y2) <= 14):
        return None
    return np.array([x, y, x2, y2], dtype=np.float32)


def calibrate(centroids):
    """Repair short gaps within a shot only. Smooth in decoder coordinates."""
    known = [index for index, value in enumerate(centroids) if value is not None]
    require(known and known[0] <= 2 and len(centroids)-1-known[-1] <= 2
            and all(b-a <= 4 for a, b in zip(known, known[1:])), "连续多帧无法识别蓝色虹膜，请复核身份参考或姿态")
    samples = np.stack([centroids[i] for i in known])
    seq = np.arange(len(centroids))
    path = np.stack([np.interp(seq, known, col) for col in samples.T], axis=1)
    padded = np.pad(path, ((1, 1), (0, 0)), mode="edge")
    median = np.median(np.stack([padded[i:i+len(seq)] for i in range(3)]), axis=0)
    filtered = .70*path + .15*(padded[:-2]+padded[2:])
    return np.clip(filtered, median-1.4, median+1.4).astype(np.float32)


def visibility(row, grid, light):
    """Suppress hallucinated eyes on an occluding paw, even when SAM missed it."""
    xx, yy = grid
    x, y, x2, y2 = row[:4]
    distance = math.hypot(x2-x, y2-y)
    radius2 = (.155*distance)**2
    values = []
    for ex, ey, width, height in ((x, y, *row[6:8]), (x2, y2, *row[8:10])):
        squared = (xx-ex)**2+(yy-ey)**2
        selected = light[squared < radius2]
        # A dark pupil is needed for confident replacement. An eye completely
        # off screen should not suppress the portion of the brow still visible.
        score = 0.
        if selected.size:
            low, dark, middle = np.percentile(selected, (2, 10, 40))
            score = 1.-float(smooth(31., 60., dark))
            # Downsampling raises the darkest pixels of small eyes against
            # sunlit fur. Require a sizeable pupil *and* contrast with the
            # local socket. A plain shadow or a paw is insufficient.
            if score < 1. and distance < 72. and selected.size >= 24:
                ring = light[(squared > (.18*distance)**2) & (squared < (.265*distance)**2)]
                if ring.size >= 18:
                    contrast = np.percentile(ring, 60)-middle
                    local = (smooth(67., 122., contrast)*(1.-smooth(48., 78., dark))
                             * (1.-smooth(88., 127., middle))*smooth(72., 50., distance))
                    score = max(score, float(local))
                    # The far iris can be foreshortened against a bright
                    # cheek. A small dark core needs a bright local rim,
                    # not just a single near-black pixel.
                    rim = np.percentile(ring, 85)
                    lit = (smooth(63., 125., rim-middle) * (1.-smooth(54., 75., low))
                           * (1.-smooth(69., 91., dark)) * (1.-smooth(101., 145., middle))
                           * smooth(56., 40., distance))
                    score = max(score, float(lit))
        # A dark line on a closed eyelid also passes the pupil test. The
        # measured lid aperture is independent for each eye during a wink.
        # Use the baseline as a floor when the far eye turns out of sight.
        aperture = height / max(.14*distance, width)
        score *= float(smooth(.245, .50, aperture))
        values.append(round(score, 4))
    return values


def foreground_support(row, grid, light, visible):
    """Keep a bright foreground paw intact, even below the generated layer.

    A slit-shaped protection ellipse is appropriate for an eyelid but leaves
    a line through a white paw if the original eye is completely hidden.
    Infer this only when neither an open eye nor a dark lid is detected.
    """
    xx, yy = grid
    distance = math.hypot(row[2]-row[0], row[3]-row[1])
    support = 1.
    for (x, y, width, height), score in zip(((row[0], row[1], *row[6:8]),
                                           (row[2], row[3], *row[8:10])), visible):
        if score > .05 or height >= .34*max(width, .14*distance):
            continue
        radial = np.hypot(xx-x, yy-y)/distance
        patch = light[radial < .15]
        if patch.size < 12 or np.percentile(patch, 10) < 125.:
            continue
        amount = (1.-smooth(.31, .66, radial))*smooth(114., 171., light)
        support = support*(1.-amount)
    return support


def lid_coordinates(row, u, v, distance, visible):
    """Fit each decoded eye to its filmed aperture in roll-corrected coordinates."""
    close = float(smooth(72., 126., distance))
    if not close:
        return v
    # Keep the pupil centre undistorted. Bring the surrounding lids in from
    # the outside. A long falloff keeps the map monotone at the brow.
    sample = v
    radius = np.abs(v)
    for cx, height, score in zip((-.5, .5), (row[7], row[9]), visible):
        opening = height/distance
        gain = .082*close*float(smooth(.14, .063, opening))*float(smooth(.08, .86, score))
        if gain > 0.:
            horizontal = 1.-smooth(.135, .33, np.abs(u-cx))
            transition = smooth(.5*opening, .5*opening+.093, radius)
            travel = transition*(1.-smooth(.16, .43, radius))
            sample = sample + np.sign(v)*gain*horizontal*travel
    return sample


def lid_shadow(pred, row, u, v, distance, visible):
    """Cast the upper lid's curved shadow without painting over the catchlight."""
    close = float(smooth(72., 126., distance))
    if not close:
        return
    red, green, blue = cv.split(pred)
    pigment = smooth(3., 22., blue-red)*(1.-smooth(82., 147., green))
    pigment *= 1.-smooth(.16, .24, np.abs(v))
    for cx, width, height, score in zip((-.5, .5), row[6:10:2], row[7:10:2], visible):
        opening = height/distance
        gain = close*float(smooth(.08, .86, score))*float(smooth(.15, .123, opening))
        if gain <= 0.:
            continue
        x = (u-cx)*distance/width
        arc = opening*(.94-.40*np.minimum(x*x, 1.4))
        light = smooth(-arc-.012, -arc+.077, v)
        shadow = (.09+.21*smooth(.143, .074, opening))+.32*(1.-light)
        pred *= (1.-gain*shadow*pigment*(1.-smooth(.84, 1.45, np.abs(x))))[..., None]


def project(rgb, eyes, distance, u, v):
    """Similarity registration from rendered iris centres, with anti-aliasing."""
    ex, ey, fx, fy = eyes
    gx = (ex+fx)*.5 + (fx-ex)*u - (fy-ey)*v
    gy = (ey+fy)*.5 + (fx-ex)*v + (fy-ey)*u
    sigma = .48*math.hypot(fx-ex, fy-ey)/distance
    if sigma > .48:
        rgb = cv.GaussianBlur(rgb, (0, 0), sigma)
    return cv.remap(rgb, gx.astype(np.float32), gy.astype(np.float32), cv.INTER_LINEAR,
                    borderMode=cv.BORDER_REPLICATE).astype(np.float32)


def distant_lids(out, alpha, row, u, v, distance, light):
    """Transfer the recorded squint into the darker fur of the new socket."""
    # At a distance a round generated iris can occupy the entire socket
    # across several narrow, laughing poses. Keep the recorded aperture
    # and tear line, including in a turn. Do not dim the fur above them.
    if distance >= 67.:
        return out
    for cx, width, height in ((-.5, *row[6:8]), (.5, *row[8:10])):
        aperture = height/max(width, .14*distance)
        narrow = smooth(.79, .43, aperture)*smooth(67., 49., distance)
        if narrow <= 0:
            continue
        dx = np.abs(u-cx)
        radius = np.hypot(dx, v*1.14)
        alpha *= 1.-narrow*(1.-smooth(.16, .30, radius))
        # Preserve fully closed lids, out-of-shot eyes and foreground paws.
        core = light[radius < .16]
        if aperture <= .25 or core.size < 12:
            continue
        low = np.percentile(core, 8)
        if low >= 128.:
            continue
        # The white fur in the recorded lower eyelid otherwise reads as
        # an artificial white rim in the dark, seal-coloured eye socket.
        amount = narrow*smooth(.35, .12, radius)*smooth(128., 91., low)
        edge = np.hypot(np.maximum(0., dx-.095)*1.32, v)
        shadow = np.clip((light-low)*.36+min(low, 27.)-.04*np.maximum(light-150., 0.), 6., 180.)
        shaded = shadow[..., None]*np.array([1.035, .94, .90], np.float32)
        tint = smooth(.14, .09, edge)*smooth(40., 18., np.abs(light-low))*smooth(.36, .61, aperture)
        shaded[..., 2] += tint*10.
        shaded[..., 1] += tint*2.
        out = mix(out, shaded, amount*(1.-.55*smooth(.042, .235, edge)))
    return out


def eyelids(pred, alpha, row, u, v, distance, base, near, nose_y):
    """Let the recorded cheek occlude the lower iris as the head tilts up."""
    if near <= 0 or nose_y >= .49:
        return
    for cx, slope, width, height in ((-.5, -.012, row[6], row[7]), (.5, .009, row[8], row[9])):
        dx = (u-cx)*distance/width
        narrow = 1.-smooth(.075, .15, height/distance)
        lift = (.93+.02*near)*height/distance-.030*narrow
        arc = lift-.019*np.minimum(1.6, dx*dx)+slope*dx
        lid = smooth(arc-.04, arc+.048, v)*(1-smooth(.72, 1.40, np.abs(dx)))
        lid *= smooth(61., 140., base)*(1-smooth(.14, .32, v))*near
        lid *= .79*smooth(.49, .205, nose_y)
        lid = cv.GaussianBlur(lid, (0, 0), 1.35)
        shade = 1.-.24*lid*(1.-smooth(.03, .16, v-arc))
        pred *= shade[..., None]
        alpha *= 1.-.98*lid


def velocity(rows, index):
    """Eye-midpoint displacement in source pixels, strictly within one shot."""
    if len(rows) == 1:
        return np.zeros(2, np.float32)
    end = max(1, index)
    return (rows[end, :4]-rows[end-1, :4]).reshape(2, 2).mean(axis=0)


def exposure_motion(light, grid, row, movement, distance):
    """A large displacement does not imply blur if the iris edge is sharp.

    In recordings where frames repeat, one held pose can have a big jump on
    entry and no motion on the next frame. Use the original spatial contrast
    for both. Avoid the rule on large closeups or extreme, unreliable jumps.
    """
    speed = math.hypot(*movement)/distance
    small = float(smooth(60., 43., distance))
    if distance >= 106. or speed <= .095 or speed >= .44+.26*small:
        return movement
    xx, yy = grid
    radius = .27*distance
    score = 0.
    for cx, cy in (row[:2], row[2:4]):
        x, y = float(cx-xx[0, 0]), float(cy-yy[0, 0])
        tile = light[max(0, round(y-radius)):max(0, round(y+radius)),
                     max(0, round(x-radius)):max(0, round(x+radius))]
        if tile.size < 64:
            continue
        lo, hi = np.percentile(tile, [10, 90])
        if lo >= 80.+22.*small:
            continue
        image = cv.GaussianBlur(tile, (0, 0), .86)
        gx = cv.Sobel(image, cv.CV_32F, 1, 0, scale=.125)
        gy = cv.Sobel(image, cv.CV_32F, 0, 1, scale=.125)
        sharpness = float(np.percentile(cv.magnitude(gx, gy), 96))
        score = max(score, sharpness/max(84., hi-lo))
    sharp = smooth(.171, .246, score)*smooth(106., 76., distance)
    fast = smooth(.30+.22*small, .44+.26*small, speed)
    return np.asarray(movement, np.float32)*np.float32(1.-sharp*(1.-fast))


def motion_filter(edited, original, movement, distance, *, undercoat=None):
    """Match exposure of a fast pass without dragging pixels outside the matte."""
    speed = math.hypot(*movement)
    amount = float(smooth(.095, .37, speed/distance))
    if not amount:
        return edited, 0.
    # Integrate a half-frame shutter, bilinearly splatting subpixel samples.
    # Limit the shutter length, retaining the travel angle on rapid exits.
    radius = min(12., .27*speed)
    center = math.ceil(radius)+1
    kernel = np.zeros((2*center+1, 2*center+1), np.float32)
    t = np.linspace(-radius/speed, radius/speed, 31)
    x, y = center+t*movement[0], center+t*movement[1]
    l, top = x.astype(int), y.astype(int)
    for col in (l, l+1):
        for row in (top, top+1):
            np.add.at(kernel, (row, col), (1.-np.abs(col-x))*(1.-np.abs(row-y)))
    kernel /= kernel.sum()
    # Blur the change only. An unchanged whisker or hard edge in the original
    # must not gain a second motion trail just because the head is moving.
    delta = edited-original
    soft = cv.filter2D(delta, -1, kernel)
    # Avoid painting the surrounding pixels with a diffused delta when the
    # original and the edit agree everywhere around an isolated detail.
    if undercoat is not None:
        support = smooth(.25, 5., np.max(np.abs(delta), axis=2))
        soft *= support[..., None]
    target = original+mix(delta, soft, np.float32(amount))
    # Suppress synthetic detail during a fast turn, but retain the measured
    # hair colour at the original positions. Falling back to black fur here
    # can produce a single-frame flash between two seal-brown foreheads.
    backing = original if undercoat is None else undercoat
    return mix(target, backing, np.float32(.81*amount)), amount


def temples(edited, original, u, v, distance, light, base, colors, depth, turn=0.):
    """Fill dark hairs near the ear. Retain the filmed edge and warm skin."""
    side = np.abs(u)
    edge = smooth(.61, .89, side)*(1.-smooth(1.15, 1.44, side))
    edge = np.maximum(edge, .75*smooth(.91, 1.25, -v)*smooth(.16, .35, side))
    edge *= smooth(-1.04, -.86, v/depth)*(1.-smooth(.05, .34, v))*(1.-smooth(55., 135., base))
    red = original[..., 0]-original[..., 1]
    edge *= (1.-smooth(14., 34., red))
    edge *= 1.-.91*smooth(9., 31., np.abs(light-base))*smooth(7., 49., light)
    rim = smooth(.64, .90, side)*(1.-smooth(1.17, 1.44, side))
    rim = np.maximum(.85*rim, .80*smooth(.70, 1.01, -v/depth)*smooth(.11, .29, side))
    rim *= (1.-smooth(.05, .34, v))*smooth(-1.03, -.80, v/depth)
    rim *= (1.-smooth(3., 38., light))*(1.-smooth(15., 30., red))
    if turn:
        # Warm only the neutral dark hairs on the side of the head
        # revealed by yaw. Retain pink ears, whites and the other side.
        up = -v/depth
        region = smooth(.12, .50, up)*(1.-smooth(.91, 1.12, up))
        region *= smooth(.31, .65, -u*turn)*(1.-smooth(1.35, 1.94, side))
        region *= (1.-smooth(12., 30., red))*(1.-smooth(46., 118., base))
        region *= 1.-.86*smooth(11., 37., light-base)
        rim = np.maximum(rim, region)
    top = smooth(-.29, -.86, v/depth)
    tone = mix(colors["ear"], colors["brow"], .21+.56*top)
    detail = 9.*np.tanh((light-base)/9.)+3.*fiber_detail(u, v, depth, distance)
    surface = tone*(.69+.04*top)[..., None]+detail[..., None]
    return mix(edited, np.maximum(surface, edited), .96*np.maximum(edge, rim))


def blend(out, original, grid, row, light, base, rgb, eyes, *, colors=None, depth=None, follow_eyelids=False):
    """Transfer generated features inside the matte. Return independent diagnostics."""
    x, y, x2, y2, nx, ny = map(float, row[:6])
    a, b = x2-x, y2-y
    distance = math.hypot(a, b)
    require(distance > 4, "猫脸眼距过小")
    xx, yy = grid
    ox, oy = (x+x2)*.5, (y+y2)*.5
    u = ((xx-ox)*a+(yy-oy)*b) / distance**2
    v = ((yy-oy)*a-(xx-ox)*b) / distance**2
    side = np.abs(u)
    nose_x = ((nx-ox)*a+(ny-oy)*b) / distance**2
    nose_y = ((ny-oy)*a-(nx-ox)*b) / distance**2
    visible = visibility(row, grid, light)
    sample_v = lid_coordinates(row, u, v, distance, visible) if follow_eyelids else v
    pred = project(rgb, eyes, distance, u, sample_v)
    alpha = (1-smooth(.74, 1.055, side))*smooth(-1.06, -.59, v)
    stop = min(nose_y, .48) - .05 + .53*smooth(.09, .63, np.abs(u-nose_x))
    alpha *= 1-smooth(np.minimum(stop-.25, .24), np.minimum(stop, .59), v)
    radial = np.hypot(side-.5, v)
    orbit = 1-smooth(.205, .32, radial)
    alpha = np.maximum(alpha, orbit)
    # Keep whiskers sharp across the transition to the recorded muzzle.
    sharp = smooth(13., 44., light-base)*smooth(.09, .31, v)*smooth(.18, .38, side)
    alpha *= 1-.88*sharp*(1-orbit)
    near = float(smooth(64, 132, distance))
    brightness = .645 + .205*near + .058*smooth(.3, -.5, v) + .017*u
    pred *= brightness[..., None]*np.array([1.03, .958, .895], np.float32)
    r, g, b = cv.split(pred)
    blue = smooth(4., 28., b-r)*orbit
    shade = 1 - ((.16+.12*(1-near))*blue + .10*orbit*(1-smooth(48., 158., g)))
    pred *= shade[..., None]
    pred[:, :, 2] += 5.*orbit
    detail = out-cv.GaussianBlur(out, (0, 0), 2)
    pred += (.6*smooth(-.18, -.82, v))[..., None]*np.clip(detail, -16., 16.)
    paw = smooth(22., 45., original[:, :, 0]-original[:, :, 1])*smooth(.17, .36, radial)
    alpha *= 1 - paw*smooth(.28, .75, side)
    for cx, confidence in zip((-.5, .5), visible):
        alpha *= 1. - (1.-confidence)*(1-smooth(.43, .78, np.hypot(u-cx, v)))
    out = distant_lids(out, alpha, row, u, v, distance, light)
    eyelids(pred, alpha, row, u, v, distance, base, near, nose_y)
    # Control the iris saturation independently, preserving the catchlights.
    red, green, blue = cv.split(pred)
    ramp = 1.-smooth(38., 144., green)
    pigment = smooth(1., 29., blue-red)*orbit
    pred *= (1.-.175*ramp*pigment)[..., None]
    pred[..., 2] -= .092*np.maximum(blue-red, 0)*pigment
    pred[..., 1] -= .064*np.maximum(blue-red, 0)*pigment
    if follow_eyelids:
        lid_shadow(pred, row, u, v, distance, visible)
    edited = mix(out, pred, alpha)
    if colors is not None and "ear" in colors and depth is not None:
        edited = temples(edited, original, u, v, distance, light, base, colors, float(depth),
                         temple_turn(row, depth))
    return edited, alpha, visible
