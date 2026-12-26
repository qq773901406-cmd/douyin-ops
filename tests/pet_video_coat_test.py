"""Offline coverage for the preview tools. Inputs are generated test patterns only."""
import copy
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tools.pet_video import assemble, coat, coat_review, review

try:
    import numpy as np
    import cv2 as cv
    from PIL import Image
    from tools.pet_video import coat_tracking as tracking
except ModuleNotFoundError as exc:
    if exc.name not in {"cv2", "numpy", "PIL"}:
        raise
    HAS_CPU = False
else:
    HAS_CPU = True

HASH = "c" * 64


def draft():
    return {
        "kind": "tracked-coat", "size": [192, 256], "range": [2, 14], "fps": 12, "sound": "source",
        "source": {"sha256": HASH, "path": "input.mp4"},
        "reference": {"sha256": HASH, "path": "image.png"},
        "swatches": {"eye": [[13, 14]], "mask": [[35, 13]], "cap": [[59, 18]]},
        "tracks": [
            {"kind": "face", "anchors": [[2, 38, 99, 87, 100, 64, 120, 6, 5, 6, 5],
                                         [7, 49, 99, 96, 99, 71, 125, 6, 5, 6, 5]],
             "exclusions": [[111, 0, 192, 256]], "limits": [[2, .96], [7, .66]]},
            {"kind": "cap", "anchors": [[9, 64, 89, 46, 37, .6], [12, 75, 84, 38, 33, .8]],
             "stationary": True}],
        "protect": {"rectangles": [[0, 0, 192, 24]], "glyphs": [[2, 8, 19, 15]],
                    "circles": [[73, 68, 10]], "pink": [[165, 53, 181, 70]], "scrollingText": [[40, 66]]}}


def marks_for(plan):
    return {"sourceSha256": plan["source"]["sha256"],
            "marks": [{"frame": 2, "label": "原片", "note": "检查保护区", "focus": [68, 99]},
                      {"frame": 9, "label": "后脑", "note": "查看深色区域", "focus": [76, 90]}]}


class PlanTests(unittest.TestCase):
    def test_video_only_frame_durations_including_last(self):
        base = "[Parsed_showinfo_0] config in time_base: 1/15360, frame_rate: 30/1\n"
        sample = "[Parsed_showinfo_0] n: 0 pts: 0 duration: 512 duration_time:0.03333\n"
        coat.check_durations(base+sample*3, 3, 30)
        for report in (base+sample*2, base+sample*2+sample.replace("512", "0"),
                       base+sample*2+sample.replace("512", "1024"), sample*3):
            with self.assertRaises(ValueError):
                coat.check_durations(report, 3, 30)

    def test_valid_ranges_include_one_frame_and_allow_subject_entering(self):
        plan = draft()
        coat.validate(plan)
        plan["tracks"][0]["anchors"][0][3] = 201
        plan["tracks"][1]["anchors"] = plan["tracks"][1]["anchors"][:1]
        coat.validate(plan)

    def test_invalid_shape_and_types(self):
        for field, value in [("size", [193, 216]), ("size", [4096, 4096]), ("size", [False, 128]),
                             ("range", [14, 2]), ("range", [2, 1_000_000]), ("fps", True), ("fps", 29.97),
                             ("sound", "new"), ("tracks", []), ("protect", {"typo": [[1, 2]]}),
                             ("look", {"swatches": {}}), ("swatches", {"eye": [], "mask": [], "cap": []})]:
            with self.subTest(field=field, value=value):
                plan = draft()
                plan[field] = value
                if value == [4096, 4096]:
                    plan["range"] = [2, 703]
                with self.assertRaises(ValueError):
                    coat.validate(plan)

    def test_bad_exclusions_and_overlapping_or_unsafe_anchors(self):
        for modify in [
            lambda p: p["tracks"][1]["anchors"][0].__setitem__(0, 7),
            lambda p: p["tracks"][0]["anchors"][0].__setitem__(0, 0),
            lambda p: p["tracks"][0]["anchors"][0].__setitem__(3, 41),
            lambda p: p["tracks"][0]["anchors"][0].__setitem__(10, 0),
            lambda p: p["tracks"][0]["anchors"][0].__setitem__(7, float("nan")),
            lambda p: p["tracks"][0].update(strength=float("inf")),
            lambda p: p["tracks"][0].update(exclusions=[[0, 0, 194, 9]]),
            lambda p: p["tracks"][0].update(stationary=True),
            lambda p: p["tracks"][0].update(texture=.5),
            lambda p: p["tracks"][1].update(texture=1),
            lambda p: p["tracks"][1].update(limits=[[9, .88]]),
            lambda p: p["tracks"][1]["anchors"][1].__setitem__(-1, -.01),
            lambda p: p["tracks"][0]["limits"].append([7, 1.1]),
            lambda p: p["protect"].update(circles=[[91, -1, 9]]),
            lambda p: p["protect"].update(pink=[[11, 18, 0, 24]]),
            lambda p: p["protect"].update(scrollingText=[[17, 16]])]:
            plan = draft()
            modify(plan)
            with self.assertRaises(ValueError):
                coat.validate(plan)

    def test_strict_audio_range_without_fractional_accumulation(self):
        self.assertEqual(coat.audio_window(draft())[:2], (8000, 56000))
        self.assertEqual(coat.audio_window(draft(), output=True)[:2], (0, 48000))
        plan = {**draft(), "fps": 29}
        a, b, _ = coat.audio_window(plan)
        c, d, _ = coat.audio_window({**plan, "range": [14, 35]})
        self.assertEqual(b, c)
        self.assertEqual(d-a, round(35*48000/29)-round(2*48000/29))

    def test_metadata_and_frame_guard(self):
        info = {"width": 192, "height": 256, "hasAudio": True, "fps": 12, "frames": 12, "seconds": 1,
                "timing": {"passed": True, "firstSeconds": 0}}
        coat.check_video(info, draft())
        for key, value in [("width", 256), ("frames", 13), ("fps", 13), ("seconds", 1.02), ("hasAudio", False),
                           ("timing", {"firstSeconds": .01, "passed": True}), ("timing", {"passed": False})]:
            with self.assertRaises(ValueError):
                coat.check_video({**info, key: value}, draft())
        with self.assertRaises(ValueError):
            coat.check_video(info, draft(), source=True)

    def test_marks_locked_to_frame_range_and_hash(self):
        plan = draft()
        checked = coat_review.read_marks(plan, marks_for(plan))
        self.assertEqual([r["frame"] for r in checked], [0, 7])
        for item in ({"frame": 14}, {"frame": 1}, {"frame": True}, {"label": "abc\nDEF"},
                     {"focus": [192, 2]}, {"focus": [78.5, 56]}):
            marks = marks_for(plan)
            marks["marks"][1].update(item)
            with self.assertRaises(ValueError):
                coat_review.read_marks(plan, marks)
        with self.assertRaises(ValueError):
            coat_review.read_marks(plan, {**marks_for(plan), "sourceSha256": "a"*64})

    def test_report_binding_and_untrusted_caption_as_plain_text(self):
        plan = draft()
        entries = [{"frame": i, "kind": None, "lumaChanged": 0, "points": []} for i in range(2, 14)]
        for track in plan["tracks"]:
            for n in range(track["anchors"][0][0], track["anchors"][-1][0]+1):
                entries[n-2].update(kind=track["kind"], points=track["anchors"][0][1:])
        report = {"kind": "tracked-coat-preview", "forPublication": False, "range": [2, 14],
                  "video": {"fps": 12, "hasAudio": False}, "sourceSha256": HASH, "referenceSha256": HASH,
                  "preview": {"file": "coat-preview.mp4", "sha256": HASH}, "planSha256": HASH,
                  "tracking": {"fixedLumaAndChromaUnchangedBeforeEncoding": True, "frames": entries}}
        coat_review.check_report(plan, HASH, report)
        for key, value in [("range", [0, 12]), ("forPublication", True), ("planSha256", "b"*64),
                           ("preview", {"file": "../other.mp4"}), ("kind", "composite")]:
            with self.assertRaises(ValueError):
                coat_review.check_report(plan, HASH, {**report, key: value})
        broken = copy.deepcopy(report)
        broken["tracking"]["frames"][-1]["frame"] -= 1
        with self.assertRaises(ValueError):
            coat_review.check_report(plan, HASH, broken)
        marker = marks_for(plan)
        marker["marks"][0]["note"] = "</script><img src=x onerror=alert(1)>"
        with tempfile.TemporaryDirectory() as out:
            path = Path(out) / "page.html"
            coat_review.write_html(path, report, coat_review.layout(plan), coat_review.read_marks(plan, marker), {})
            html = path.read_text(encoding="utf8")
        self.assertNotIn("</script><img", html)
        self.assertIn(r"\u003c/script>", html)
        self.assertNotIn("input.mp4", html)
        self.assertEqual(html.count("</script>"), 2)


@unittest.skipUnless(HAS_CPU, "Optional OpenCV, NumPy and Pillow are required")
class TrackingTests(unittest.TestCase):
    def test_strands_stay_on_head_and_clear_the_eyes_and_nose(self):
        from tools.pet_video import strands
        cv.setNumThreads(2)
        y, x = np.ogrid[:260, :340]
        grid = x.astype(np.float32), y.astype(np.float32)
        p = np.full((260, 340, 3), 72., np.float32)
        light = p[:, :, 0]
        colors = {key: np.array(value, np.float32) for key, value in {
                  "cheek": [140, 114, 89], "brow": [191, 161, 144],
                  "ear": [103, 89, 78], "cream": [222, 211, 182]}.items()}
        row = np.array([102., 154., 230., 154., 166., 214., 22., 15., 20., 15.], np.float32)
        first = strands.paint(p, p, colors, grid, row, light, light, 1.06, .74)
        self.assertGreater(np.count_nonzero(first != p), 1000)
        for cx, cy in ((102, 154), (230, 154), (166, 214)):
            np.testing.assert_array_equal(first[cy-4:cy+5, cx-6:cx+7], p[cy-4:cy+5, cx-6:cx+7])
        strands.groom.cache_clear()
        np.testing.assert_array_equal(first, strands.paint(p, p, colors, grid, row, light, light, 1.06, .74))
        shift = row.copy()
        shift[[0, 2, 4]] += 6
        moved = strands.paint(p, p, colors, grid, shift, light, light, 1.06, .74)
        np.testing.assert_allclose(first[:, 25:-32], moved[:, 31:-26], atol=.2)
        for tiny, power in ((row*.5, .77), (row, 0)):
            np.testing.assert_array_equal(strands.paint(p, p, colors, grid, tiny, light, light, 1.06, power), p)

    def test_texture_is_deterministic_and_follows_head_not_pixels(self):
        x = np.arange(0, 192, dtype=np.float32)[None, :]
        y = np.arange(0, 180, dtype=np.float32)[:, None]
        u = (x-96)/139 + y*0
        v = (y-124)/139 + x*0
        first = tracking.fiber_detail(u, v, 1.13, 139)
        tracking.fiber_field.cache_clear()
        other = tracking.fiber_detail(u, v, 1.13, 139)
        np.testing.assert_array_equal(first, other)
        shifted = tracking.fiber_detail((x-101)/139+y*0, v, 1.13, 139)
        np.testing.assert_allclose(first[5:-5, 5:-10], shifted[5:-5, 10:-5], atol=1e-6)
        self.assertGreater(float(np.std(first)), .1)
        self.assertLess(float(np.max(np.abs(first))), 2.5)

    def test_texture_respects_size_pupil_and_white_blaze(self):
        light = np.full((178, 256), 21, np.float32)
        p = np.repeat(light[:, :, None], 3, axis=2)
        colors = {k: np.array([144, 113, 91], np.float32)
                  for k in ("mask", "cheek", "cap", "ear", "brow", "eye", "cream")}
        grid = np.arange(256, dtype=np.float32)[None, :], np.arange(178, dtype=np.float32)[:, None]
        for scale in (64, 136):
            row = np.array([128-scale/2, 115, 128+scale/2, 115, 128, 156, 14, 10, 14, 10], np.float32)
            a, b = [tracking.face_color(p, colors, grid, row, light, light, 1.13, texture)
                    for texture in (0, .95)]
            self.assertEqual(bool(np.array_equal(a, b)), scale == 64)
            np.testing.assert_array_equal(a[115, int(row[0])], b[115, int(row[0])])
            np.testing.assert_array_equal(a[156, 128], b[156, 128])

    def test_identity_preserves_out_of_range_yuv_and_zero_chroma(self):
        rng = np.random.default_rng(9)
        frame = rng.integers(0, 256, size=(90, 44), dtype=np.uint8)
        saved = frame.copy()
        planes = tracking.planes(frame, 44, 60)
        rgb = tracking.rgb_region(planes, (2, 4, 38, 56))
        tracking.write_delta(planes, (2, 4, 38, 56), np.zeros_like(rgb))
        np.testing.assert_array_equal(saved, frame)
        rect = (8, 8, 20, 28)
        tracking.write_delta(planes, rect, np.full((20, 12, 3), 8, dtype=np.float32))
        np.testing.assert_array_equal(saved[60:], frame[60:])

    def test_block_preserves_all_four_neighbors_of_a_protected_sample(self):
        alpha = np.ones((4, 6), np.float32)
        alpha[1, 1] = alpha[2, 5] = 0
        result = tracking.prevent_bleed(alpha)
        self.assertEqual(result.sum(), 16)
        self.assertFalse(result[:2, :2].any())
        self.assertFalse(result[2:, 4:].any())

    def test_swatch_medians_ignore_outliers_and_reject_empty_border(self):
        reference = np.full((28, 30, 3), 100, np.uint8)
        reference[0, 0] = 0
        reference[-1, -1] = 255
        palette = tracking.palette(reference, {"edge": [[29, 27], [0, 0]]})
        self.assertEqual(palette["edge"].tolist(), [100, 100, 100])
        with self.assertRaisesRegex(ValueError, "采样点"):
            tracking.palette(reference, {"edge": [[30, 27]]})

    def test_keep_source_pupil_nose_and_bright_glints(self):
        p = np.full((150, 200, 3), 17, np.float32)
        p[68, 67] = 244
        light = p[:, :, 0]
        points = np.array([61, 72, 130, 76, 94, 107, 12, 10, 12, 10], np.float32)
        grid = np.arange(200, dtype=np.float32)[None, :], np.arange(150, dtype=np.float32)[:, None]
        colors = {k: np.array([96, 142, 170], np.float32) for k in ("cap", "mask", "eye")}
        for extras in ({}, {k: np.array([158, 94, 71], np.float32) for k in ("cheek", "ear", "brow", "cream")}):
            result = tracking.face_color(p, {**colors, **extras}, grid, points, light, light, .8)
            np.testing.assert_allclose(result[68, 67], p[68, 67])
            np.testing.assert_allclose(result[72, 61], p[72, 61])
            np.testing.assert_allclose(result[107, 94], p[107, 94])
            self.assertGreater(result[72, 69, 2], p[72, 69, 2])

    def test_occlusion_rejected_and_manual_endpoints_unchanged(self):
        track = draft()["tracks"][0]
        calls = []
        def frame(n):
            calls.append(n)
            return np.zeros((256, 192), np.uint8)
        rows = tracking.positions(track, frame)
        true_keys = np.array(track["anchors"], dtype=np.float32)[:, 1:]
        np.testing.assert_array_equal(rows[[0, -1]], true_keys)
        np.testing.assert_allclose(rows[2], true_keys[0]*.6+true_keys[1]*.4, atol=1e-4)
        self.assertEqual((min(calls), max(calls)), (2, 7))

    def test_moving_cap_protects_known_backdrop_but_not_center(self):
        light = np.full((120, 154), 54, np.uint8)
        keys = np.array([[51+i*7, 74, 25, 20, .85] for i in range(9)], np.float32)
        backdrop = tracking.background_sample(keys, 0, lambda _: light)
        self.assertEqual(backdrop.shape, (60, 77))
        yy, xx = np.ogrid[:120, :154]
        radius = ((xx-51)/25)**2 + ((yy-74)/20)**2
        alpha = tracking.stationary_guard(light, backdrop, radius)
        self.assertAlmostEqual(alpha[74, 51], 1)
        self.assertLess(alpha[74, 32], .6)
        self.assertEqual(alpha[8, 8], 1)

    def test_protected_region_and_white_captions(self):
        alpha = np.ones((64, 80), np.float32)
        y = np.zeros((64, 80), np.float32)
        y[12:15, 7:70] = 231
        y[42:45, 7:70] = 231
        safe = tracking.protect_titles(alpha, y, 20, [[28, 39]])
        self.assertEqual(safe[12, 33], 0)
        self.assertEqual(safe[43, 33], 1)
        self.assertEqual(safe[14, 37], 0)
        hard = tracking.exclude(safe, [[31, 33, 46, 64]])
        self.assertEqual(hard[43, 33], 0)
        self.assertEqual(safe[43, 33], 1)

    def test_audio_timing_channel_and_corruption(self):
        data = np.random.default_rng(78).normal(0, .25, (95200, 2)).astype(np.float32)
        reference = data.copy()
        self.assertEqual(len(coat.verify_sound((data, 0), (reference, 0))["windows"]), 2)
        reference[50000:, :] = 0
        with self.assertRaisesRegex(ValueError, "第 2 秒"):
            coat.verify_sound((data, 0), (reference, 0))
        with self.assertRaisesRegex(ValueError, "声道"):
            coat.verify_sound((data, 0), (data[:, :1], 0))


@unittest.skipUnless(HAS_CPU, "Optional CPU preview dependencies are required")
class EncodeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cv.setNumThreads(2)
        temp = tempfile.TemporaryDirectory(prefix="pet-coat-test-")
        cls.addClassCleanup(temp.cleanup)
        cls.base = Path(temp.name).resolve()
        cls.folder = cls.base/"runtime"
        cls.folder.mkdir()
        cls.ffmpeg = os.getenv("PET_TEST_FFMPEG")
        if not cls.ffmpeg:
            import imageio_ffmpeg
            cls.ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
        reference = cls.folder/"ref.png"
        # A numeric fixture for colour sampling, no external images.
        swatches = np.zeros((34, 70, 3), dtype=np.uint8)
        swatches[:, :24, :] = (70, 110, 145)
        swatches[:, 24:50, :] = (139, 91, 78)
        swatches[:, 50:, :] = (110, 90, 74)
        Image.fromarray(swatches).save(reference)
        source = cls.folder/"test.mp4"
        assemble.run(cls.ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=192x256:r=12:d=1.5",
            "-f", "lavfi", "-i", "anoisesrc=seed=7:d=1.5:r=48000:amplitude=0.03",
            "-vf", "drawbox=x=37:y=30:w=80:h=78:c=0x151515:t=fill," + coat.TAG_709, "-c:v", "libx264",
            "-pix_fmt", "yuv420p", "-crf", "9", *coat.COLOR, "-c:a", "aac", source])
        cls.plan = draft()
        for key, path in (("reference", reference), ("source", source)):
            cls.plan[key] = {"path": str(path), "sha256": assemble.sha256(path)}

    def setUp(self):
        location = patch.object(review, "PROJECT", self.base)
        location.start()
        self.addCleanup(location.stop)
        self.spec = self.folder / (self._testMethodName+".json")
        self.out = self.folder / self._testMethodName

    def save_plan(self, **override):
        self.spec.write_text(json.dumps({**self.plan, **override}), encoding="utf8")

    def test_complete_pair_audio_and_motion_check(self):
        self.save_plan()
        before = assemble.sha256(self.spec)
        report = coat.render(self.ffmpeg, self.spec, self.out)
        self.assertFalse(report["forPublication"])
        self.assertEqual(report["audio"]["samplesPerChannel"], 48000)
        self.assertEqual([r["frame"] for r in report["tracking"]["frames"]], list(range(2, 14)))
        self.assertEqual(report["tracking"]["frames"][6]["lumaChanged"], 0)
        self.assertEqual(report["tracking"]["frames"][-1]["chromaBlocksChanged"], 0)
        self.assertTrue(report["tracking"]["fixedLumaAndChromaUnchangedBeforeEncoding"])
        self.assertLess(report["compression"]["unchanged"]["mean"], 1.5)
        self.assertEqual(assemble.sha256(self.spec), before)
        marks = self.folder / "marks.json"
        marks.write_text(json.dumps(marks_for(self.plan)), encoding="utf8")
        paired = self.folder/"pair"
        record = coat_review.build(self.ffmpeg, self.spec, self.out/"coat-report.json", marks, paired)
        self.assertEqual(record["video"]["frames"], 12)
        self.assertIn("aacSha256", record["checks"])
        html = (paired / "index.html").read_text(encoding="utf8")
        self.assertEqual(html.count("data:image/jpeg;base64,"), 2)
        self.assertNotIn(str(self.base), html)
        self.assertNotIn("__COAT_DATA__", html)
        with self.assertRaisesRegex(ValueError, "保留现有"):
            coat.render(self.ffmpeg, self.spec, self.out)
        self.assertEqual(assemble.sha256(self.out/"coat-preview.mp4"), report["preview"]["sha256"])

    def test_silent_mode_and_optional_look(self):
        look = {**self.plan["reference"], "swatches": {"brow": [[48, 20]], "cheek": [[39, 24]], "ear": [[63, 9]]}}
        self.save_plan(look=look, sound="silent")
        report = coat.render(self.ffmpeg, self.spec, self.out)
        self.assertIsNone(report["audio"])
        self.assertFalse(report["video"]["hasAudio"])
        self.assertEqual(report["lookSha256"], look["sha256"])

    def test_wrong_matrix_or_hash_and_outside_runtime_rejected(self):
        self.save_plan(reference={**self.plan["reference"], "sha256": "0"*64})
        with self.assertRaisesRegex(ValueError, "SHA256"):
            coat.render(self.ffmpeg, self.spec, self.out)
        self.assertFalse(self.out.exists())
        self.save_plan()
        with self.assertRaisesRegex(ValueError, "运行目录"):
            coat.render(self.ffmpeg, self.spec, self.base / "bad-output")
        video = self.folder/"untagged.mp4"
        assemble.run(self.ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=192x256:r=12:d=1.5",
                                   "-c:v", "libx264", "-pix_fmt", "yuv420p", video])
        self.save_plan(source={"path": str(video), "sha256": assemble.sha256(video)}, sound="silent")
        with self.assertRaisesRegex(ValueError, "BT.709"):
            coat.render(self.ffmpeg, self.spec, self.out)
        self.assertFalse(self.out.exists())

    def test_mistimed_comparison_is_rejected(self):
        path = self.plan["source"]["path"]
        with self.assertRaisesRegex(ValueError, "画面不一致"):
            coat_review.check_pixels(self.ffmpeg, path, path, "trim=start_frame=1:end_frame=11,",
                                     "trim=start_frame=5:end_frame=15,")


if __name__ == "__main__":
    unittest.main()
