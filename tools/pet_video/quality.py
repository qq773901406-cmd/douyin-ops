"""Full-frame diagnostics for the fixed four-shot pet edit.

The inputs are small, planar 8-bit YUV444 thumbnails in presentation order.
Comparisons are made in display space, after applying the requested fit. They
locate technical defects for review, not anatomy, character identity or intent.
"""
from statistics import mean


FPS, SHOT_SECONDS, SHOTS = 16, 5, 4
SHOT_FRAMES = FPS * SHOT_SECONDS
SAMPLE_WIDTH, SAMPLE_HEIGHT = 32, 48
PLANE = SAMPLE_WIDTH * SAMPLE_HEIGHT
FRAME_BYTES = 3 * PLANE


def frame_difference(left, right):
    return sum(abs(x - y) for x, y in zip(left, right)) / len(left)


def _local_change(left, right):
    # An exposure ramp alone can move the global mean a great deal. Subtract
    # that shift before measuring spatial change at a half-second interval.
    delta = [x - y for x, y in zip(left, right)]
    shift = sum(delta) / len(delta)
    # Discount rounding noise in low-contrast gradients after compression.
    return sum(max(0, abs(value - shift) - 1) for value in delta) / len(delta)


def _longest_still(luma, changes):
    start = longest = at = 0
    for index, change in enumerate(changes, start=1):
        # Also compare the start of the hold. Many tiny movements in a slow
        # gesture can add up even if every adjacent difference is small.
        if change > .12 or frame_difference(luma[start], luma[index]) > .35:
            start = index
        if index - start > longest:
            at, longest = start, index - start
    return at, longest


def _repeats_at(frames, lag):
    pairs = len(frames) - lag
    misses = 0
    for i in range(pairs):
        if frame_difference(frames[i], frames[i + lag]) > .55:
            misses += 1
            if misses > pairs * .05:
                return False
    return True


def _loop_period(frames):
    # A slow continuous gesture has many similar neighbours. A real cycle
    # also matches at a distant multiple of its period. Holds are checked
    # separately, so do not infer a one-frame loop from adjacent frames.
    half = len(frames) // 2
    distant_matches = {}
    for period in range(2, half + 1):
        far = half // period * period
        if far not in distant_matches:
            distant_matches[far] = _repeats_at(frames, far)
        if distant_matches[far] and (far == period or _repeats_at(frames, period)):
            return period
    return None


def motion(frames):
    if len(frames) != SHOT_FRAMES or any(len(frame) != FRAME_BYTES for frame in frames):
        raise ValueError(f"Expected {SHOT_FRAMES} consecutive decoded samples per shot")
    luma = [frame[:PLANE] for frame in frames]
    changes = [frame_difference(a, b) for a, b in zip(luma, luma[1:])]
    lag = FPS // 2
    spatial = [_local_change(a, b) for a, b in zip(luma, luma[lag:])]
    changing = sum(value >= .3 for value in spatial)
    start, still = _longest_still(luma, changes)
    reasons = []
    if changing < len(spatial) // 2 or mean(spatial) < .3:
        reasons.append("insufficient-local-motion")
    if still >= FPS:
        reasons.append("long-freeze")
    period = None if reasons else _loop_period(frames)
    if period is not None:
        reasons.append("repeated-loop")
    per_second = [round(mean(changes[max(0, t * FPS - 1):(t + 1) * FPS - 1]), 4)
                  for t in range(SHOT_SECONDS)]
    return {
        "checked": True, "passed": not reasons, "reasons": reasons,
        "sampleCount": len(frames), "comparedPairs": len(spatial), "changingPairs": changing,
        "meanPixelDifference": round(mean(spatial), 5), "motionBySecond": per_second,
        "peakChangeFrame": changes.index(max(changes)) + 1,
        "longestStillSeconds": still / FPS, "stillStartFrame": start if still else None,
        "loopPeriodFrames": period,
        "method": "All decoded frames, luma change excluding uniform exposure, hold and periodicity checks",
    }


def compare(left, right):
    """Compare two aligned shots including chroma, allowing for H.264 noise."""
    if (len(left) != SHOT_FRAMES or len(right) != SHOT_FRAMES
            or any(len(frame) != FRAME_BYTES for shot in (left, right) for frame in shot)):
        raise ValueError("Incomplete shot comparison")
    errors = [frame_difference(a, b) for a, b in zip(left, right)]
    return {
        "meanError": round(mean(errors), 4), "maxError": round(max(errors), 4),
        "worstFrame": errors.index(max(errors)),
        "nearlyIdentical": sum(error <= .55 for error in errors) >= .95 * SHOT_FRAMES,
    }


def inspect_shots(shots):
    if len(shots) != SHOTS:
        raise ValueError("Expected four sets of decoded samples")
    movements = [motion(frames) for frames in shots]
    duplicates = []
    for j, right in enumerate(shots):
        for i, left in enumerate(shots[:j]):
            if compare(left, right)["nearlyIdentical"]:
                duplicates.append([i + 1, j + 1])
    return {
        "checked": True, "passed": not duplicates and all(row["passed"] for row in movements),
        "shots": movements, "nearDuplicatePairs": duplicates,
    }


def compare_edit(shots, output):
    if len(shots) != SHOTS or len(output) != SHOTS * SHOT_FRAMES:
        raise ValueError("Expected a complete four-shot edit")
    checks = []
    for index in range(len(shots)):
        start = index * SHOT_FRAMES
        segment = output[start:start + SHOT_FRAMES]
        candidates = [compare(reference, segment) for reference in shots]
        match = candidates[index]
        nearest = min(range(len(shots)), key=lambda i: candidates[i]["meanError"])
        # Check the whole segment as well as its worst frame. A swapped shot
        # or a single unrelated flash should not be hidden by an average.
        matches = (match["meanError"] <= 1.5 and match["maxError"] <= 4
                   and all(match["meanError"] < other["meanError"] for i, other in enumerate(candidates) if i != index))
        checks.append({"shot": index + 1, "startFrame": start, "matchesSource": matches,
                       "nearestSourceShot": nearest + 1, "nearestMeanError": candidates[nearest]["meanError"],
                       **match, "motion": motion(segment)})
    return {"checked": True, "passed": all(row["matchesSource"] and row["motion"]["passed"] for row in checks),
            "shots": checks, "comparedFrames": len(output)}
