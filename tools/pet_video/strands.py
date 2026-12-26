"""Optional short- and long-hair layers for tracked video closeups.

Sample a single fixed groom on an ellipsoid with paired eye sockets. Guide
clumps, root colour and wisps live in head coordinates, independent of the
video frame number. A change of pose projects the same roots. The existing
footage supplies shadows and occlusion, not a resampled animal or face.
"""
from functools import lru_cache
import math

import cv2 as cv
import numpy as np

from .coat_tracking import mix, smooth


@lru_cache(maxsize=1)
def groom():
    gen = np.random.default_rng(2304)
    count, hairs = 2730, 12

    def random(size):
        return gen.random(size, dtype=np.float32)

    def noise(size):
        return gen.standard_normal(size, dtype=np.float32)

    def group(values):
        return np.repeat(values, hairs)

    # Distribute roots over the dome. Each guide controls a small clump.
    t = random(count)*math.tau
    radius = np.sqrt(random(count))
    cx, cy = 1.08*np.cos(t)*radius, 1.01*np.sin(t)*radius-.21
    u = group(cx)+.017*noise(count*hairs)
    v = group(cy)+.016*noise(count*hairs)
    keep = (u/1.11)**2 + ((v+.21)/1.05)**2 < 1.
    keep &= v < .16+.50*np.abs(u)
    keep &= ((np.abs(u)-.48)/.25)**2 + (v/.17)**2 > .75
    u, v = u[keep], v[keep]
    side = np.abs(u)
    sign = np.sign(u)
    # V equals zero at the eye line. Strands around the muzzle grow
    # towards the cheek. Brow wisps comb up and over the temples.
    angle = np.arctan2(side-.14, .14-v)
    arc = smooth(-.52, .10, v)
    angle += .14*arc + .16*np.sin(5*u+4*v)
    angle *= smooth(.035, .245, side)
    angle += .15*group(noise(count))[keep] + .087*noise(len(u))
    dx, dy = np.sin(angle)*sign, -np.cos(angle)
    # Normal and tangent on the top half of an ellipsoid. Lift guard
    # hairs away from the skin before they settle into their clump.
    nx, ny = u/1.11, (v+.21)/1.05
    nz = np.sqrt(np.maximum(.02, 1-nx**2-ny**2))
    slope = np.minimum(1.7, (dx*nx+dy*ny)/nz)
    tangent = np.sqrt(1 + .45*slope*slope)
    long = (random(len(u)) < .15).astype(np.float32)
    length = (.111+.105*smooth(.34, .98, side)+.045*arc)*(.69+.60*group(random(count))[keep])
    length *= (.69+.57*random(len(u))) * (1.+.52*long)
    curl = .5*group(noise(count))[keep]+.23*noise(len(u))
    curve_lift = .12+.36*random(len(u))+.14*long
    guide_u, guide_v = group(cx)[keep]-u, group(cy)[keep]-v
    # The same per-clump pigment survives cuts between views of this pet.
    texture = .47*group(noise(count))[keep]+.82*noise(len(u))
    pig = (texture*.104).clip(-.22, .26)
    guard = (.48+.52*random(len(u))) * (1+long*.32)
    # There are no stored RGB samples. The model carries relative pigment
    # weights. The user-selected palette supplies the actual colours.
    stripe = .124+.16*smooth(-.89, .04, v)+.28*smooth(.02, .38, v)
    stripe += .011*np.sin(v*14) + .025*group(noise(count))[keep]
    sides = smooth(stripe-.043, stripe+.037, side)
    brow = smooth(.11, .85, -v)
    cheek = smooth(.10, .44, v)
    eye = 1-smooth(.19, .59, np.hypot(side-.51, v))
    ear = smooth(.40, .70, side)*smooth(.32, .85, -v)
    values = (u, v, dx, dy, nx, ny, nz, slope, length/tangent, curl, curve_lift,
              guide_u, guide_v, pig, guard, sides, brow, cheek, eye, ear)
    fields = tuple(np.asarray(field, np.float32) for field in values)
    for field in fields:
        field.flags.writeable = False
    return fields


def project(row, depth, colors, grid, light, factor=1.8):
    """Project and illuminate roots and tips. Coordinates use the recorded roll."""
    ax, ay, bx, by, nose_x, nose_y = map(float, row[:6])
    x, y = (ax+bx)/2, (ay+by)/2
    dx, dy = bx-ax, by-ay
    distance = math.hypot(dx, dy)
    pitch = np.clip(float(depth)-1, -.48, .61)
    yaw = np.clip(((nose_x-x)*dx+(nose_y-y)*dy)/distance**2, -.24, .24)
    (u, v, tu, tv, nx, ny, nz, slope, length, bend, lift, to_u, to_v, pig, guard,
     sides, brow, cheek, eye, ear) = groom()
    z = nz*.79
    # A rigid rotation is followed by the tracked vertical visibility
    # above and below the eyes. The small depth term preserves parallax.
    height = 1 + pitch*smooth(-.04, .52, -v)
    uu = u + (z-.676)*yaw
    vv = v*height + (z-.676)*pitch*.24
    root_x = (x-grid[0][0, 0])+uu*dx-vv*dy
    root_y = (y-grid[1][0, 0])+vv*dx+uu*dy
    length3d = length*(.91+.12*factor)
    end_u = length3d*(tu+.30*nx-slope*yaw*.60) + to_u*.38
    end_v = length3d*((tv+.30*ny)*np.sqrt(height)-slope*pitch*.21) + to_v*.38
    end_x, end_y = end_u*dx-end_v*dy, end_v*dx+end_u*dy
    curve_u = length3d*(lift*nx-bend*tv)*.41
    curve_v = length3d*(lift*ny+bend*tu)*.41
    curve_x, curve_y = curve_u*dx-curve_v*dy, curve_v*dx+curve_u*dy
    # Diffuse coat and mild sheen perpendicular to each tangent.
    a, b = dx/distance, dy/distance
    lx, ly = -.37*a-.72*b, -.72*a+.37*b
    diffuse = (nx*lx+ny*ly+nz*.594).clip(0., 1.)
    scatter = 1-(tu*lx+tv*ly)**2
    broad = cv.GaussianBlur(light, (0, 0), max(3., distance*.056))
    relief = cv.GaussianBlur(broad, (0, 0), max(5., distance*.115))
    shadow = cv.remap(broad-relief, root_x[:, None].astype(np.float32), root_y[:, None].astype(np.float32),
                      cv.INTER_LINEAR, borderMode=cv.BORDER_REPLICATE).ravel()
    base = mix(colors["cheek"], colors["brow"], .13+.73*brow)
    base = mix(base, colors["ear"]*.77, ear)
    base = mix(base, colors["cream"]*1.15, .52*cheek)
    base = mix(colors["cream"]*1.11, base, sides)
    illumination = .75+.28*diffuse+.076*scatter + pig - .15*eye
    # A pale undercoat scatters light between guard hairs. Brighten it
    # on the lit side without pushing the central white stripe to white.
    bounce = (.52+.48*diffuse)*sides*(1-.43*eye)
    bounce *= .42+.58*smooth(-.12, .53, -u)
    color = base*illumination[:, None]+.23*shadow[:, None]+30.*bounce[:, None]
    return (root_x, root_y, end_x, end_y, curve_x, curve_y, guard, color)


def raster(curves, shape, distance):
    """Subpixel strand coverage with brighter tapered tips, in bounded chunks."""
    x, y, dx, dy, bow_x, bow_y, weights, tint = curves
    h, w = shape
    supersample = 2
    width, height = supersample*w, supersample*h
    steps = min(72, max(10, int(distance*.31)))
    t = np.linspace(0., 1., steps, dtype=np.float32)[None, :]
    b = 4*t*(1-t)
    taper = (1-t**2)*(.45+.55*smooth(0., .19, t))
    shade = .855+.29*t
    energy = np.zeros((4, width*height), np.float32)
    # A maximum chunk bounds peak memory, even on a 4k source.
    for begin in range(0, len(x), 4096):
        s = slice(begin, begin+4096)
        xx = np.floor((x[s, None]+dx[s, None]*t+bow_x[s, None]*b+.5)*supersample).astype(np.int32)
        yy = np.floor((y[s, None]+dy[s, None]*t+bow_y[s, None]*b+.5)*supersample).astype(np.int32)
        valid = (xx >= 0) & (yy >= 0) & (xx < width) & (yy < height)
        bins = (xx+yy*width)[valid]
        coverage = weights[s, None]*taper
        np.add.at(energy[3], bins, coverage[valid])
        lit = coverage * shade
        for channel in range(3):
            np.add.at(energy[channel], bins, (tint[s, channel, None]*lit)[valid])
    layers = []
    for values in energy:
        layer = cv.resize(values.reshape(height, width), (w, h), interpolation=cv.INTER_AREA)
        layers.append(cv.GaussianBlur(layer, (0, 0), .515))
    alpha = layers[3]
    rgb = cv.merge(layers[:3])/np.maximum(.001, alpha)[..., None]
    return rgb, 1-np.exp(-alpha*.83)


def paint(graded, rgb, colors, grid, row, light, base, depth, strength):
    ax, ay, bx, by, nx, ny, ar, ah, br, bh = row
    distance = math.hypot(bx-ax, by-ay)
    if strength <= 0 or depth is None or distance < 82:
        return graded
    gx, gy = grid
    x, y = (ax+bx)/2, (ay+by)/2
    u = ((gx-x)*(bx-ax)+(gy-y)*(by-ay))/distance**2
    v = ((gy-y)*(bx-ax)-(gx-x)*(by-ay))/distance**2
    side = np.abs(u)
    # Respect both eyes, mouth, muzzle, whiskers and skin. The protected
    # foreground matte is applied again by the caller after this operation.
    protect = smooth(.09, .28, side) + .8*smooth(.07, .31, -v)
    protect = np.minimum(protect, 1.)*(1-smooth(.12+.25*side, .26+.34*side, v))
    protect *= (1-smooth(.89, 1.2, side))*smooth(-.062, .12, v+depth)
    for ex, ey, ew, eh in ((ax, ay, ar, ah), (bx, by, br, bh)):
        radius = np.hypot((gx-ex)/ew, (gy-ey)/eh)
        protect *= smooth(1.23, 1.95, radius)
    protect *= 1-smooth(16., 39., rgb[..., 0]-rgb[..., 1])
    protect *= 1-.94*smooth(19., 50., light-base)
    curves = project(row, depth, colors, grid, light)
    strands, coverage = raster(curves, light.shape, distance)
    weight = strength*smooth(82., 108., distance)*protect*coverage
    # Preserve higher-frequency movement recorded between the clumps.
    detail = np.clip(light-base, -22., 22.)
    return mix(graded, strands+.46*detail[..., None], weight)
