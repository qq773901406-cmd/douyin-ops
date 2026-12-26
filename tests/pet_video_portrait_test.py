"""Animal portrait regression tests. Synthetic data only, no model downloads."""
import copy
import hashlib
import json
import os
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

from pet_video_coat_test import draft, HAS_CPU
from tools.pet_video import assemble, coat, coat_review, matte_io, portrait, review

if HAS_CPU:
    import cv2 as cv
    import numpy as np
    from tools.pet_video import coat_tracking as tracking, portrait_cpu as cpu, portrait_blend as blend

SHA = "a"*64


def guide(plan):
    return {"kind": "pet-animal-portrait", "version": 1, "eyes": [21, 32, 78, 28],
            "sourceSha256": plan["source"]["sha256"], "referenceSha256": plan["reference"]["sha256"],
            "geometrySha256": matte_io.geometry_hash(plan), "shots": [
                {"start": 2, "trusted": [3, 6], "neutral": 3, "radius": 2,
                 "angleGain": [.9, .8, .55], "expressionGain": 1, "offset": [0, 0, 0]}]}


class BindingTests(unittest.TestCase):
    def test_guide_is_per_take_and_checks_both_identities(self):
        plan = draft()
        valid = guide(plan)
        portrait.validate_guide(plan, valid, 96, 64)
        for key, value in (("sourceSha256", SHA), ("referenceSha256", SHA), ("geometrySha256", SHA),
                           ("eyes", [0, 2, 96, 4]), ("eyes", [88, 4, 70, 7]), ("shots", [])):
            with self.subTest(key=key), self.assertRaises(ValueError):
                portrait.validate_guide(plan, {**valid, key: value}, 96, 64)
        for key, value in (("start", 0), ("neutral", 7), ("radius", -1), ("radius", True),
                           ("trusted", [2, 8]), ("offset", [-89, 0, 0]), ("angleGain", [1, 2]),
                           ("expressionGain", float("nan")), ("extra", 1)):
            with self.subTest(key=key), self.assertRaises(ValueError):
                broken = {**valid, "shots": [{**valid["shots"][0], key: value}]}
                portrait.validate_guide(plan, broken, 96, 64)

    def test_no_silent_downgrade_to_colour(self):
        data = {"path": "a.json", "sha256": SHA}
        plan = {**draft(), "portrait": data, "matte": data}
        coat.validate(plan)
        coat.validate({**plan, "followEyelids": True})
        with self.assertRaisesRegex(ValueError, "眼睑"):
            coat.validate({**draft(), "followEyelids": True})
        for override in ({"matte": None}, {"portrait": {}}, {"portrait": {"sha256": "x"}},
                         {"followEyelids": 1}, {"matchCap": True}, {"tracks": [plan["tracks"][1]]}):
            with self.assertRaises(ValueError):
                coat.validate({**plan, **override})
        with self.assertRaises(ValueError):
            coat.validate({**draft(), "portrait": data})


@unittest.skipUnless(HAS_CPU, "Optional video packages are required")
class ModelTests(unittest.TestCase):
    def setUp(self):
        cv.setNumThreads(2)

    def test_rotation_matrix_and_softmax_are_stable(self):
        angles = np.array([16, 12, -4], np.float32)
        rot = cpu.rotation(angles)
        np.testing.assert_allclose(rot @ rot.T, np.identity(3), atol=2e-6)
        self.assertAlmostEqual(float(np.linalg.det(rot)), 1, places=5)
        logits = np.zeros(66)
        self.assertAlmostEqual(cpu.degrees(logits), 0.)
        logits[4] = 9999
        self.assertAlmostEqual(cpu.degrees(logits), -85.5)
        for bad in (logits[:20], np.full(66, np.nan)):
            with self.assertRaises(ValueError):
                cpu.degrees(bad)

    def test_identity_scale_and_translation_not_copied_from_driving_head(self):
        rng = np.random.default_rng(120)
        identity = np.zeros(133, np.float32)
        identity[69] = 1.6
        identity[70:] = rng.uniform(-.4, .4, 63)
        identity[3:5] = [.11, -.18]
        rows = np.tile(identity, (6, 1))
        rows[:, 3:6] = rng.uniform(-.5, .5, (6, 3))
        rows[:, 69:] = 3.
        rule = guide(draft())["shots"][0]
        result = cpu.drive(identity, rows, rule, 2)
        expected = np.tile(cpu.identity_points(identity), (6, 1, 1))
        np.testing.assert_allclose(result, expected)
        rows[:, 0] = [90, 0, -11, -13, -16, 90]
        result = cpu.drive(identity, rows, rule, 2)
        self.assertGreater(float(np.abs(result[3]-result[1]).max()), .01)
        rows[[0, -1], :] = -500
        np.testing.assert_array_equal(result, cpu.drive(identity, rows, rule, 2))
        unsmoothed = {**rule, "radius": 0}
        rows[:, 0] = [0, 0, -60, -80, -90, 0]
        result = cpu.drive(identity, rows, unsmoothed, 2)
        np.testing.assert_array_equal(result[2], result[4])
        np.testing.assert_array_equal(result[0], result[1])

    def test_crop_uses_eye_baseline_and_extractor_output_layout(self):
        rgb = np.full((64, 80, 3), 39, np.uint8)
        eye = cpu.crop(rgb, [18, 31, 62, 29])
        self.assertEqual(eye.shape, (256, 256, 3))
        self.assertEqual(cpu.tensor(eye).shape, (1, 3, 256, 256))
        np.testing.assert_array_equal(eye, 39)
        with self.assertRaises(ValueError):
            cpu.crop(rgb, [18, 31, 18, 32])
        class Extractor:
            def run(self, _, args):
                assert args["img"].shape == (1, 3, 256, 256)
                return [np.zeros(66)]*3+[np.ones((1, 3)), np.zeros(63), np.ones(1), np.zeros(63)]
        row = cpu.motion(Extractor(), eye)
        self.assertEqual(len(row), 133)
        np.testing.assert_array_equal(row[3:6], [1, 1, 0])

    def test_invalid_model_never_invoked(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder).resolve()
            for name in cpu.WEIGHTS:
                (directory/name).write_bytes(b"invalid data")
            with self.assertRaisesRegex(ValueError, "文件不匹配"):
                cpu.session(directory, cpu.APPEARANCE, 2)
            with self.assertRaisesRegex(ValueError, "文件不匹配"):
                cpu.convert(directory)
            with self.assertRaises(ValueError):
                cpu.session(directory, cpu.ORIGINAL)
            with self.assertRaises(ValueError):
                cpu.session(directory, cpu.MOTION, 0)

    def test_point_encoding_and_fingerprints(self):
        kp = np.arange(63, dtype=np.float32).reshape(21, 3)/100.
        np.testing.assert_array_equal(kp, portrait.unpack(portrait.pack(kp)))
        with self.assertRaises(ValueError):
            portrait.unpack(portrait.pack(kp)[:-4])
        with self.assertRaises(ValueError):
            portrait.unpack(portrait.pack(np.full_like(kp, np.nan)))
        prefix = hashlib.sha256(b"source").digest()
        key = cpu.cache_key(prefix, kp)
        self.assertNotEqual(cpu.cache_key(prefix, kp+.0001), key)
        self.assertNotEqual(cpu.cache_key(b"another", kp), key)
        with self.assertRaises(ValueError):
            cpu.cache_key(prefix, kp[:, :2])

    def test_rgb_cache_detects_changed_pixels_and_wrong_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp).resolve()
            data = np.zeros((512, 512, 3), np.uint8)
            data[:, :, 0] = 88
            result, hit = cpu.cached(folder, SHA, lambda: data)
            np.testing.assert_array_equal(result, data)
            self.assertFalse(hit)
            _, hit = cpu.cached(folder, SHA, None)
            self.assertTrue(hit)
            path = folder/(SHA+".rgb")
            other = "9"*64
            raw = path.read_bytes()
            (folder/(other+".rgb")).write_bytes(raw)
            with self.assertRaisesRegex(ValueError, "损坏"):
                cpu.cached(folder, other, None)
            path.write_bytes(raw[:-1]+b"x")
            with self.assertRaises(ValueError):
                cpu.read_plate(folder, SHA)
            with self.assertRaises(ValueError):
                cpu.read_plate(folder, "../"+SHA)
            path.write_bytes(b"")
            with self.assertRaises(ValueError):
                cpu.cached(folder, SHA, lambda: data)


@unittest.skipUnless(HAS_CPU, "Optional video packages are required")
class ProjectionTests(unittest.TestCase):
    def test_lid_fit_anchors_gaze_and_never_inverts_a_squint(self):
        u, v = np.meshgrid(np.array([-.95, -.5, 0., .5, .95], np.float32),
                           np.linspace(-.55, .55, 221, dtype=np.float32))
        row = [0, 0, 150, 0, 75, 60, 21, 9, 22, 22]
        fitted = blend.lid_coordinates(row, u, v, 150., [1., 1.])
        self.assertGreater(float(fitted[130, 1]), .14)
        self.assertTrue(np.all(np.diff(fitted, axis=0) > 0))
        np.testing.assert_array_equal(fitted[105:116], v[105:116])
        np.testing.assert_array_equal(fitted[np.abs(v) >= .44], v[np.abs(v) >= .44])
        np.testing.assert_array_equal(fitted[:, [0, 2, 3, 4]], v[:, [0, 2, 3, 4]])
        np.testing.assert_array_equal(blend.lid_coordinates(row, u, v, 150., [0., 1.]), v)
        np.testing.assert_array_equal(blend.lid_coordinates(row, u, v, 60., [1., 1.]), v)

    def test_aperture_response_is_independent_for_each_eye(self):
        u = np.array([[-.5, .5]], np.float32)
        v = np.array([[.10, .10]], np.float32)
        row = [0, 0, 150, 0, 75, 60, 21, 12, 22, 12]
        partial = blend.lid_coordinates(row, u, v, 150., [.4, 1.])
        self.assertTrue(.10 < partial[0, 0] < partial[0, 1])
        row[9] = 18
        lifted = blend.lid_coordinates(row, u, v, 150., [.4, 1.])
        self.assertEqual(partial[0, 0], lifted[0, 0])
        self.assertTrue(.10 < lifted[0, 1] < partial[0, 1])

    def test_lid_shadow_preserves_catchlight_hidden_eye_and_surrounding_fur(self):
        row = [0, 0, 150, 0, 75, 60, 21, 12, 22, 12]
        u, v = np.meshgrid(np.array([-.5, -.48, -.46, 0., .5], np.float32),
                           np.array([-.34, -.07, .07, .34], np.float32))
        image = np.full((*u.shape, 3), [29., 48., 90.], np.float32)
        image[1, 1] = [160., 192., 222.]
        image[1, 2] = [80., 80., 80.]
        original = image.copy()
        blend.lid_shadow(image, row, u, v, 150., [1., 0.])
        self.assertTrue(0. < image[1, 0, 2] < image[2, 0, 2] < 90.)
        np.testing.assert_array_equal(image[[0, 3]], original[[0, 3]])
        np.testing.assert_array_equal(image[1, 1:], original[1, 1:])
        np.testing.assert_array_equal(image[:, 3:], original[:, 3:])
        blend.lid_shadow(original, row, u, v, 50., [1., 1.])
        self.assertEqual(original[1, 0, 2], 90.)

    def test_narrow_eye_under_white_paw_does_not_leave_a_line_in_undercoat(self):
        grid = np.arange(120, dtype=np.float32)[None, :], np.arange(96, dtype=np.float32)[:, None]
        light = np.full((96, 120), 222., np.float32)
        row = np.array([40, 48, 80, 48, 60, 62, 7, 5, 7, 1], np.float32)
        cv.circle(light, (40, 48), 7, 25., -1)
        score = blend.visibility(row, grid, light)
        self.assertEqual(score, [1., 0.])
        protect = blend.foreground_support(row, grid, light, score)
        np.testing.assert_array_equal(protect[42:55, 72:88], 0.)
        np.testing.assert_array_equal(protect[:, :50], 1.)
        self.assertTrue(0. < protect[48, 98] < 1.)
        light[46:51, 72:88] = 20.
        self.assertEqual(blend.foreground_support(row, grid, light, score), 1.)

    def test_laughing_cat_keeps_the_lid_line_and_open_eye_separate(self):
        u, v = np.meshgrid(np.arange(-50, 51, dtype=np.float32)/40,
                           np.arange(-30, 31, dtype=np.float32)/40)
        light = np.full_like(u, 208.)
        light[29:32, 24:37] = 20.
        alpha = np.ones_like(u)
        original = np.repeat(light[..., None], 3, axis=2)
        row = np.array([30, 30, 70, 30, 50, 43, 7, 3, 7, 6], np.float32)
        result = blend.distant_lids(original, alpha, row, u, v, 40., light)
        self.assertLess(alpha[30, 30], .02)
        self.assertEqual(alpha[30, 70], 1.)
        self.assertLess(result[30, 30, 0], 29.)
        self.assertTrue(60. < result[33, 30, 0] < 159.)
        np.testing.assert_array_equal(result[:, 52:], original[:, 52:])
        row[7] = 1
        closed = blend.distant_lids(original, alpha, row, u, v, 40., light)
        np.testing.assert_array_equal(closed, original)

    def test_small_sharp_eye_in_a_fast_turn_has_a_short_shutter(self):
        grid = np.arange(124, dtype=np.float32)[None, :], np.arange(96, dtype=np.float32)[:, None]
        light = np.full((96, 124), 230., np.float32)
        row = np.array([40, 48, 80, 48, 60, 62, 7, 5, 7, 5], np.float32)
        cv.circle(light, (40, 48), 6, 37., -1)
        speed = np.array([19., 1.], np.float32)
        result = blend.exposure_motion(light, grid, row, speed, 40.)
        self.assertLess(np.linalg.norm(result), 1.)
        light[:] = 180.
        np.testing.assert_array_equal(blend.exposure_motion(light, grid, row, speed, 40.), speed)

    def test_small_iris_can_be_lit_but_a_paw_or_shadow_cannot(self):
        grid = np.arange(120, dtype=np.float32)[None, :], np.arange(96, dtype=np.float32)[:, None]
        light = np.full((96, 120), 212., np.float32)
        row = np.array([40, 48, 80, 48, 60, 62, 7, 5, 7, 5], np.float32)
        cv.circle(light, (40, 48), 6, 59., -1)
        cv.circle(light, (80, 48), 18, 59., -1)
        left, right = blend.visibility(row, grid, light)
        self.assertGreater(left, .65)
        self.assertLess(right, .015)
        light[:, :60] = 212.
        light[47:49, 34:47] = 72.
        self.assertEqual(blend.visibility(row, grid, light)[0], 0.)
        row[7] = 1.
        cv.circle(light, (40, 48), 6, 46., -1)
        self.assertEqual(blend.visibility(row, grid, light)[0], 0.)

    def test_turn_keeps_undercoat_without_smearing_a_foreground_edge(self):
        original = np.full((72, 80, 3), 17., np.float32)
        original[:, 40:] = 245.
        fur = original.copy()
        fur[:, 8:38] = [135., 116., 95.]
        rendered = fur.copy()
        rendered[36, 20] = 224.
        out, amount = blend.motion_filter(rendered, original, (23, 2), 42., undercoat=fur)
        self.assertEqual(amount, 1.)
        np.testing.assert_array_equal(out[:, 38:], original[:, 38:])
        np.testing.assert_allclose(out[17, 21], fur[17, 21], atol=.01)
        self.assertGreater(out[36, 20, 0], 134.)
        self.assertLess(out[36, 20, 0], 144.)

    def test_wink_keeps_dark_eyelid_without_reopening_the_eye(self):
        grid = np.arange(200, dtype=np.float32)[None, :], np.arange(128, dtype=np.float32)[:, None]
        light = np.full((128, 200), 170., np.float32)
        light[62:67, 37:65] = 9.
        cv.circle(light, (131, 64), 13, 12., -1)
        row = np.array([51, 64, 131, 64, 91, 103, 14, 2, 15, 12], np.float32)
        self.assertEqual(blend.visibility(row, grid, light), [0., 1.])
        row[7] = 5.
        middle, other = blend.visibility(row, grid, light)
        self.assertTrue(0. < middle < 1.)
        self.assertEqual(other, 1.)
        row[7], row[8], row[9] = 10, 3, 1
        self.assertEqual(blend.visibility(row, grid, light), [1., 0.])
        row[7] = 1.
        source = np.repeat(light[:, :, None], 3, axis=2)
        plate = np.full((512, 512, 3), 114, np.uint8)
        edited, alpha, scores = blend.blend(source, source, grid, row, light, light, plate,
                                            np.array([190, 239, 315, 238], np.float32))
        self.assertEqual(scores, [0., 0.])
        np.testing.assert_array_equal(edited[62:67, 37:65], source[62:67, 37:65])
        np.testing.assert_array_equal(alpha[62:67, 37:65], 0.)

    def test_sharp_iris_after_a_displacement_is_not_forced_to_blur(self):
        grid = np.arange(178, 338, dtype=np.float32)[None, :], np.arange(136, 232, dtype=np.float32)[:, None]
        image = np.full((96, 160), 193., np.float32)
        for x in (48, 112):
            cv.circle(image, (x, 48), 9, 13., -1)
        row = np.array([226, 184, 290, 184, 258, 217, 9, 9, 9, 9], np.float32)
        movement = np.array([15., 1.], np.float32)
        sharp = blend.exposure_motion(image, grid, row, movement, 64.)
        self.assertLess(float(np.linalg.norm(sharp)), 1.)
        soft = cv.GaussianBlur(image, (0, 0), 4.5)
        np.testing.assert_allclose(blend.exposure_motion(soft, grid, row, movement, 64.), movement)
        for speed, size in ((1., 64.), (40., 64.), (21., 128.)):
            np.testing.assert_array_equal(blend.exposure_motion(image, grid, row, (0., speed), size), [0., speed])
        np.testing.assert_array_equal(blend.exposure_motion(image, grid, row+800., movement, 64.), movement)

    def test_shutter_tracks_one_shot_and_motion_axis(self):
        rows = np.array([[10, 12, 51, 13], [10, 22, 53, 25], [6, 18, 49, 19]], np.float32)
        np.testing.assert_array_equal(blend.velocity(rows[:1], 0), [0, 0])
        np.testing.assert_array_equal(blend.velocity(rows, 0), [1, 11])
        np.testing.assert_array_equal(blend.velocity(rows, 1), [1, 11])
        np.testing.assert_array_equal(blend.velocity(rows, 2), [-4, -5])
        patch = np.zeros((47, 47, 3), np.float32)
        patch[23, 23] = 100.
        original = np.zeros_like(patch)
        static, strength = blend.motion_filter(patch, original, (1., 2.), 80.)
        np.testing.assert_array_equal(static, patch)
        self.assertEqual(strength, 0.)
        for speed in (32., -32., -900.):
            vertical, strength = blend.motion_filter(patch, original, (0., speed), 64.)
            self.assertEqual(strength, 1.)
            self.assertGreater(vertical[20, 23, 0], 0)
            # Large OpenCV kernels can use an FFT and leave sub-ULP residuals.
            self.assertAlmostEqual(float(vertical[23, 25, 0]), 0., delta=1e-6)
            self.assertAlmostEqual(vertical[:, :, 0].sum(), 19., delta=.001)
            self.assertEqual(vertical.dtype, np.float32)
            np.testing.assert_allclose(vertical, vertical[::-1], atol=.00001)
        uniform = np.full_like(patch, 91.)
        result, strength = blend.motion_filter(uniform, uniform, (41., 45.), 100.)
        np.testing.assert_allclose(result, uniform, atol=.0001)

    def test_temples_leave_pupils_white_fur_and_skin_intact(self):
        yy, xx = np.mgrid[:101, :151].astype(np.float32)
        u, v = (xx-75.)/55., (yy-75.)/55.
        light = np.full(xx.shape, 7., np.float32)
        light[18:23, :] = 220.
        original = np.repeat(light[..., None], 3, axis=2)
        original[45:49, :, 0] += 56.
        colors = dict(brow=np.array([196, 165, 144], np.float32), ear=np.array([116, 94, 80], np.float32))
        edited = blend.temples(original.copy(), original, u, v, 55., light, light, colors, 1.8)
        self.assertGreater(edited[40, 128, 0], 60.)
        np.testing.assert_array_equal(edited[75, 47:104], original[75, 47:104])
        np.testing.assert_array_equal(edited[18:23], original[18:23])
        np.testing.assert_array_equal(edited[45:49], original[45:49])

    def test_registration_short_gaps_only(self):
        frame = np.zeros((512, 512, 3), np.uint8)
        cv.circle(frame, (200, 243), 18, (25, 66, 125), -1)
        self.assertIsNone(blend.blue_eyes(frame))
        cv.circle(frame, (322, 241), 19, (30, 71, 139), -1)
        eyes = blend.blue_eyes(frame)
        np.testing.assert_allclose(eyes, [200, 243, 322, 241], atol=.2)
        path = blend.calibrate([eyes, None, None, eyes+3])
        np.testing.assert_allclose(path[1], eyes+1)
        with self.assertRaises(ValueError):
            blend.calibrate([eyes]+[None]*4+[eyes])
        with self.assertRaises(ValueError):
            blend.calibrate([None])

    def test_paw_occlusion_preserves_eye_and_muzzle(self):
        row = np.array([64, 84, 170, 84, 117, 137, 19, 14, 17, 13], np.float32)
        grid = np.arange(240, dtype=np.float32)[None, :], np.arange(220, dtype=np.float32)[:, None]
        light = np.full((220, 240), 120, np.float32)
        cv.circle(light, (64, 84), 14, 10., -1)
        image = np.repeat(light[:, :, None], 3, axis=2)
        eyes = np.array([194, 239, 318, 242], np.float32)
        rendered = np.full((512, 512, 3), 204, np.uint8)
        result, matte, confidence = blend.blend(image, image, grid, row, light, light, rendered, eyes)
        self.assertEqual(confidence, [1., 0.])
        self.assertGreater(float(matte[84, 64]), .9)
        self.assertEqual(float(matte[84, 170]), 0)
        np.testing.assert_array_equal(result[84, 170], image[84, 170])
        np.testing.assert_array_equal(result[137, 117], image[137, 117])
        np.testing.assert_array_equal(result[170, 117], image[170, 117])
        self.assertTrue(np.isfinite(result).all())

    def test_back_view_leaves_paws_and_background_unchanged(self):
        row = np.array([92, 64, 70, 57, .7], np.float32)
        grid = np.arange(196, dtype=np.float32)[None, :], np.arange(132, dtype=np.float32)[:, None]
        light = np.full((132, 196), 20, np.float32)
        image = np.repeat(light[:, :, None], 3, axis=2)
        image[50:56, 90:98, 0] += 74
        colors = dict(brow=np.array([195, 168, 125]), cheek=np.array([130, 116, 100]))
        graded = tracking.warm_cap(image, colors, grid, row, light, light)
        self.assertGreater(float(graded[64, 92, 0]), 50.)
        np.testing.assert_array_equal(graded[50:56, 90:98], image[50:56, 90:98])
        np.testing.assert_array_equal(graded[0, 0], image[0, 0])
        row[4] = 0
        np.testing.assert_array_equal(tracking.warm_cap(image, colors, grid, row, light, light), image)


@unittest.skipUnless(HAS_CPU, "Optional video packages are required")
class EndToEndTests(unittest.TestCase):
    """Actual video encode/decode, synthetic three-model tensors, no network."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="pet-portrait-")
        self.addCleanup(temp.cleanup)
        base = Path(temp.name).resolve()
        self.root = base/"runtime"
        self.root.mkdir()
        location = patch.object(review, "PROJECT", base)
        location.start()
        self.addCleanup(location.stop)
        self.ffmpeg = os.getenv("PET_TEST_FFMPEG")
        if not self.ffmpeg:
            import imageio_ffmpeg
            self.ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
        cv.setNumThreads(2)

    def file(self, name, value):
        path = self.root/name
        path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf8")
        return path

    def descriptor(self, path):
        return {"path": str(path), "sha256": assemble.sha256(path)}

    def build_fixture(self):
        plan = {**draft(), "sound": "silent"}
        source, ref = self.root/"input.mp4", self.root/"swatches.png"
        assemble.run(self.ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=192x256:r=12:d=1.5",
            "-vf", "drawbox=x=12:y=52:w=99:h=119:c=0x171717:t=fill,"+coat.TAG_709,
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "10", *coat.COLOR, "-an", source])
        assemble.run(self.ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=c=0x916249:s=96x64",
                                  "-frames:v", "1", "-c:v", "png", ref])
        plan["source"], plan["reference"] = map(self.descriptor, (source, ref))
        raw = self.root/"mask.yuv"
        mask = np.full((12, 384, 192), 128, np.uint8)
        mask[:, :256] = 16
        mask[:6, 64:170, 12:110] = 235
        mask.tofile(raw)
        video = self.root/matte_io.NAME
        matte_io.encode(self.ffmpeg, raw, video, plan)
        desc = self.file(matte_io.RECEIPT, {
            "kind": "pet-head-matte", "version": 1, "forPublication": False, "protected": True,
            "file": video.name, "sourceSha256": plan["source"]["sha256"],
            "geometrySha256": matte_io.geometry_hash(plan), "sha256": assemble.sha256(video),
            "decodedSha256": assemble.sha256(raw), "size": plan["size"], "range": plan["range"]})
        plan["matte"] = self.descriptor(desc)
        return plan

    def test_complete_portrait_render_and_rebind_guard(self):
        plan = self.build_fixture()
        spec = self.file("track.json", plan)
        rules = self.file("guide.json", guide(plan))
        args = SimpleNamespace(plan=spec, guide=rules, model_dir=self.root/"models", ffmpeg=self.ffmpeg,
                               threads=2, out=self.root/"motion.json", cache=self.root/"plates", frames="2-7")
        args.model_dir.mkdir()
        calls = []
        class Model:
            def __init__(self, name):
                self.name = name
                self.index = 0

            def run(self, _, inputs):
                self.index += 1
                calls.append(self.name)
                if self.name == cpu.MOTION:
                    return [np.zeros(66)]*3+[np.zeros((1, 3)), np.full(63, self.index*.0002),
                                             np.ones(1), np.zeros(63)]
                if self.name == cpu.APPEARANCE:
                    return [np.full((1, 32, 16, 64, 64), .05, np.float32)]
                assert self.name == cpu.DECODER
                rgb = np.full((512, 512, 3), .6, np.float32)
                for center in ((196, 240), (319, 241)):
                    cv.circle(rgb, center, 20, (.19, .33, .55), -1)
                return [rgb.transpose(2, 0, 1)[None]]

        with patch.dict("sys.modules", {"onnxruntime": SimpleNamespace(__version__="fixture")}), \
                patch.object(cpu, "session", side_effect=lambda _, name, __: Model(name)):
            portrait.prepare(args)
            args.motion = args.out
            args.out = self.root/"sealed.json"
            portrait.render(args)
            decoded = calls.count(cpu.DECODER)
            self.assertGreater(decoded, 1)
            portrait.render(args)
            self.assertEqual(calls.count(cpu.DECODER), decoded)
        # No inference dependencies are needed after the plates have been computed.
        portrait.seal(args)
        plan["portrait"] = self.descriptor(args.out)
        plan["followEyelids"] = True
        path = self.file("full.json", plan)
        result = coat.render(self.ffmpeg, path, self.root/"out")
        coat_review.check_report(plan, assemble.sha256(path), result)
        self.assertIs(result["followEyelids"], True)
        with self.assertRaisesRegex(ValueError, "眼睑"):
            coat_review.check_report(plan, assemble.sha256(path), {**result, "followEyelids": False})
        coat_review.check_portrait_track(self.root, plan, result)
        shifted = copy.deepcopy(plan)
        shifted["tracks"][0]["anchors"][0][1] += 1
        with self.assertRaisesRegex(ValueError, "跟踪"):
            coat_review.check_portrait_track(self.root, shifted, result)
        other_mask = copy.deepcopy(result)
        other_mask["matte"]["geometrySha256"] = SHA
        with self.assertRaisesRegex(ValueError, "同一份方案"):
            coat_review.check_portrait_track(self.root, plan, other_mask)
        moved = copy.deepcopy(result)
        moved["tracking"]["frames"][3]["points"][0] += 3.
        with self.assertRaisesRegex(ValueError, "跟踪点"):
            coat_review.check_portrait_track(self.root, plan, moved)
        moved = copy.deepcopy(result)
        moved["portrait"]["motionSha256"] = SHA
        with self.assertRaisesRegex(ValueError, "合成版本"):
            coat_review.check_portrait_track(self.root, plan, moved)
        for override in ({"kind": "cap", "points": [0.]*5, "portrait": None},
                         {"portrait": {**result["tracking"]["frames"][3]["portrait"], "motionBlur": 1.25}}):
            moved = copy.deepcopy(result)
            moved["tracking"]["frames"][3].update(override)
            with self.assertRaises(ValueError):
                coat_review.check_report(plan, assemble.sha256(path), moved)
        self.assertEqual(result["portrait"]["frames"], 6)
        self.assertEqual(result["portrait"]["measured"], 6)
        self.assertEqual(result["portrait"]["unique"], decoded)
        self.assertFalse(result["forPublication"])
        self.assertTrue(result["tracking"]["matteExteriorUnchangedBeforeEncoding"])
        for i, record in enumerate(result["tracking"]["frames"]):
            self.assertEqual("portrait" in record, i < 6)
        altered = copy.deepcopy(result)
        altered["tracking"]["frames"][2]["portrait"]["visible"] = [-.1, 1.]
        with self.assertRaises(ValueError):
            coat_review.check_report(plan, assemble.sha256(path), altered)
        with self.assertRaises(ValueError):
            portrait.Plates(self.root, {**plan, "reference": {"sha256": SHA}})
        with self.assertRaises(ValueError):
            portrait.Plates(self.root, {**plan, "range": [0, 14]})
        plates = portrait.Plates(self.root, plan)
        with self.assertRaisesRegex(ValueError, "跟踪位置"):
            plates.get(2, np.zeros(10))
        entry = plates.frames[2]
        pixels = np.full((512, 512, 3), 99, np.uint8).tobytes()
        # Tamper with both the RGB and its local cache signature. The sealed hash must still catch it.
        signature = hashlib.sha256(bytes.fromhex(entry["key"])+pixels).digest()
        (args.cache/(entry["key"]+".rgb")).write_bytes(signature+pixels)
        with self.assertRaisesRegex(ValueError, "生成画面校验失败"):
            plates.get(2, entry["tracking"])
        with self.assertRaisesRegex(ValueError, "生成画面校验失败"):
            coat.render(self.ffmpeg, path, self.root/"bad")
        self.assertFalse((self.root/"bad").exists())
