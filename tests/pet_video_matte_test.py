"""Synthetic, offline coverage for optional guided segmentation and refinement."""
import copy
import json
import os
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

from tools.pet_video import assemble, coat, coat_review, excerpt, matte, matte_io, review, segment
from pet_video_coat_test import draft, HAS_CPU

if HAS_CPU:
    import cv2 as cv
    import numpy as np
    from tools.pet_video import coat_tracking as tracking, head_matte, head_track, sam_cpu


def guide():
    return {"kind": "pet-head-guides", "sourceSha256": draft()["source"]["sha256"],
            "shots": [{"range": [2, 8], "crop": [0, 24, 192, 206],
                       "include": [[[3, 45, 89], [5, 55, 101]]],
                       "exclude": [[[2, 128, 65], [7, 123, 63]]]},
                      {"range": [9, 13], "crop": [0, 24, 192, 222]}]}


class MattePlanTests(unittest.TestCase):
    def test_flank_requires_a_back_view_and_aligned_bounded_geometry(self):
        plan = draft()
        side = {"crop": [18, 148, 142, 236],
                "anchors": [[9, 63, 184, 24, 28, .8], [12, 87, 190, 22, 26, .2]]}
        plan["tracks"][1]["flank"] = side
        with self.assertRaises(ValueError):
            coat.validate(plan)
        plan["look"] = {**plan["reference"], "swatches": {k: [[12, 16]] for k in ("brow", "ear", "cheek")}}
        coat.validate(plan)
        original = coat_review.flank_track(plan["tracks"])
        self.assertEqual(list(original), [9, 10, 11, 12])
        self.assertEqual(original[10][1][:2], [71., 186.])
        self.assertAlmostEqual(original[11][1][-1], .4)
        self.assertEqual(original[12][1], side["anchors"][-1][1:])
        for change in ({"crop": [19, 148, 142, 236]}, {"extra": None}, {"anchors": []},
                       {"anchors": [[8, 46, 180, 14, 13, 1]]}, {"anchors": [[10, 35, 180, 18, 13, 1]]},
                       {"anchors": [[13, 46, 180, 16, 14, 1]]}, {"anchors": [[10, 46, 180, 10, 10, -1]]},
                       {"anchors": [[10, 46, 180, 10, 10, True]]}, {"anchors": list(reversed(side["anchors"]))}):
            broken = copy.deepcopy(plan)
            broken["tracks"][1]["flank"].update(change)
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "侧身"):
                coat.validate(broken)
        plan["tracks"][0]["flank"] = side
        with self.assertRaisesRegex(ValueError, "侧身"):
            coat.validate(plan)

    def test_excerpt_uses_absolute_frame_numbers_and_even_crop(self):
        plan = draft()
        self.assertEqual(excerpt.validate_window(plan, [4, 9], [0, 6, 168, 170]),
                         {"range": [4, 9], "size": [168, 164], "fps": 12, "sound": "source"})
        for window, rect in [([1, 7], [0, 6, 168, 170]), ([5, 5], [0, 6, 168, 170]),
                             ([4, 15], [0, 6, 168, 170]), ([4, 8], [1, 6, 168, 170]),
                             ([4, 8], [0, 6, 196, 170]), ([4, 8], [20, 6, 36, 170])]:
            with self.subTest(window=window, rect=rect), self.assertRaises(ValueError):
                excerpt.validate_window(plan, window, rect)

    def test_frame_selection(self):
        self.assertEqual(segment.select_frames("2,4-7,6,8", 2, 14), {2, 4, 5, 6, 7, 8})
        self.assertEqual(segment.select_frames("", 9, 12), {9, 10, 11})
        for value in ["1", "2-14", "2,4-2", "7.0", "１", "2,", "-6", "3/5"]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                segment.select_frames(value, 2, 14)

    def test_geometry_changes_invalidate_mask_and_appearance_changes_dont(self):
        plan = draft()
        original = matte_io.geometry_hash(plan)
        with_strands = copy.deepcopy(plan)
        with_strands["tracks"][0]["strands"] = .75
        self.assertEqual(matte_io.geometry_hash(with_strands), original)
        with self.assertRaisesRegex(ValueError, "毛束"):
            coat.validate(with_strands)
        for key, value in [("naturalEyes", True), ("balanceCoat", True), ("sound", "silent"),
                           ("reference", {"sha256": "f"*64})]:
            self.assertEqual(matte_io.geometry_hash({**plan, key: value}), original)
        for key, value in [("source", {"sha256": "f"*64}), ("fps", 15), ("size", [196, 250]),
                           ("range", [0, 14]), ("protect", {}), ("tracks", plan["tracks"][1:])]:
            self.assertNotEqual(matte_io.geometry_hash({**plan, key: value}), original)
        plan["tracks"][0]["anchors"][0][1] += .1
        self.assertNotEqual(matte_io.geometry_hash(plan), original)

    def test_plan_requires_binding_and_strict_paint_flags(self):
        plan = draft()
        coat.validate({**plan, "matte": {"path": "relative.json", "sha256": "a"*64}})
        for key, value in [("matte", {}), ("matte", {"path": "file", "sha256": "../"}),
                           ("matte", {"path": True, "sha256": "a"*64}), ("matte", None),
                           ("naturalEyes", 1), ("balanceCoat", None), ("balanceCoat", True)]:
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                coat.validate({**plan, key: value})


@unittest.skipUnless(HAS_CPU, "Optional local CPU packages are required")
class GuidanceTests(unittest.TestCase):
    def test_flank_is_disjoint_and_excludes_skin_bright_paws_and_small_dots(self):
        rect = [20, 46, 116, 126]
        tracking.require_separate(rect, [0, 0, 80, 46])
        tracking.require_separate(rect, [116, 56, 150, 148])
        with self.assertRaisesRegex(ValueError, "重叠"):
            tracking.require_separate(rect, [114, 90, 138, 122])
        rgb = np.full((80, 96, 3), 225., np.float32)
        row = np.array([68., 86., 44., 38., 1.], np.float32)
        rgb[40, 72] = 15.
        rgb[19:64, 23:56] = 43.
        rgb[42:46, :56] = [146., 49., 36.]
        rgb[19:21, :56] = [26., 35., 133.]
        mask, light, radius = tracking.flank_mask(rgb, rect, row)
        self.assertGreater(mask[34, 41], .9)
        self.assertEqual(mask[40, 72], 0.)
        np.testing.assert_array_equal(mask[42:46], 0.)
        np.testing.assert_array_equal(mask[19:21], 0.)
        np.testing.assert_array_equal(mask[light >= 151.], 0.)
        np.testing.assert_array_equal(mask[radius > 1.16], 0.)
        row[4] = 0.
        np.testing.assert_array_equal(tracking.flank_mask(rgb, rect, row)[0], 0.)

    def test_paint_flank_keeps_protected_chroma_and_original_border(self):
        rect = [20, 26, 116, 106]
        y = np.full((132, 148), 55, np.uint8)
        u = np.full((66, 74), 128, np.uint8)
        v = u.copy()
        allowed = np.ones(y.shape, np.float32)
        allowed[67, 69] = 0.
        row = np.array([68., 66., 44., 38., 1.], np.float32)
        colors = dict(cheek=np.array([142., 117., 73.]), brow=np.array([173., 144., 131.]))
        stats = tracking.paint_flank((y, u, v), rect, row, colors, allowed, [], .9)
        self.assertGreater(stats["pixels"], 2000)
        self.assertEqual(stats["points"], row.tolist())
        self.assertGreater(y[62, 64], 72)
        self.assertGreater(v[31, 32], 128)
        np.testing.assert_array_equal(y[66:68, 68:70], 55)
        self.assertEqual(v[33, 34], 128)
        self.assertEqual(u[33, 34], 128)
        np.testing.assert_array_equal(y[:26], 55)
        np.testing.assert_array_equal(u[:, :10], 128)

    def test_bounds_order_and_coordinate_types(self):
        plan = draft()
        spec = guide()
        head_track.validate_guides(plan, spec)
        for mutate in [
            lambda p: p.update(sourceSha256="b"*64), lambda p: p["shots"].pop(),
            lambda p: p["shots"][0].update(crop=[1, 24, 192, 206]),
            lambda p: p["shots"][0].update(crop=[0, 24, 196, 206]),
            lambda p: p["shots"][0].update(range=[2, 7]),
            lambda p: p["shots"][0].update(include=[[]]),
            lambda p: p["shots"][0].update(include=[[[2, True, 52]]]),
            lambda p: p["shots"][0].update(include=[[[2, 192, 52]]]),
            lambda p: p["shots"][0].update(exclude=[[[2, 42, 6]]]),
            lambda p: p["shots"][0].update(exclude=[[[2, 42, 32], [2, 45, 36]]]),
            lambda p: p["shots"][0].update(exclude=[[[8, 52, 34]]]),
        ]:
            g = copy.deepcopy(spec)
            mutate(g)
            with self.assertRaises(ValueError):
                head_track.validate_guides(plan, g)

    def test_manual_guides_replace_hidden_eye_and_cover_whole_track(self):
        spec = guide()
        item = spec["shots"][0]
        item.update(manualPoints=True, include=[[[2, x, 99], [7, x, 99]] for x in (62, 89)],
                    exclude=[[[2, x, 80], [7, x, 80]] for x in (27, 124)])
        head_track.validate_guides(draft(), spec)
        row = np.array(draft()["tracks"][0]["anchors"][0][1:], np.float32)
        _, fg, bg = head_track.prompts(np.zeros((182, 192, 3), np.uint8), item, 2, row, 1.9, "face")[0]
        self.assertEqual(fg, [[62, 99], [89, 99]])
        self.assertEqual(bg, [[27, 80], [124, 80]])
        item["include"][0][0][0] = 3
        with self.assertRaises(ValueError):
            head_track.validate_guides(draft(), spec)

    def test_interpolation_is_confined_to_keyed_path(self):
        keys = guide()["shots"][0]["include"]
        self.assertEqual([head_track.at_frame(keys, n) for n in range(2, 7)],
                         [[], [[45, 89]], [[50, 95]], [[55, 101]], []])

    def test_box_and_point_prompts_use_crop_local_coordinates(self):
        crop = [40, 60, 240, 160]
        hints = [[70, 70, 200, 134], [[140, 110], [90, 135]], [[40, 60]]]
        fields = sam_cpu.prompt_inputs(crop, hints)
        np.testing.assert_allclose(fields["input_points"], [[[[512, 512], [256, 768], [0, 0]]]])
        np.testing.assert_array_equal(fields["input_labels"], [[[1, 1, 0]]])
        self.assertEqual(fields["input_labels"].dtype, np.int64)
        np.testing.assert_allclose(fields["input_boxes"], [[[153.6, 102.4, 819.2, 757.76]]], rtol=1e-6)
        with self.assertRaisesRegex(ValueError, "越出"):
            sam_cpu.prompt_inputs(crop, [hints[0], [[240, 70]], []])

    def test_positive_temple_guide_is_inside_sam_box_and_other_temple_is_unchanged(self):
        tile = np.zeros((284, 302, 3), np.uint8)
        item = {"crop": [148, 138, 450, 422], "include": [[[18, 234, 278]]]}
        row = np.array([331., 346., 386., 319., 387., 371., 14., 12., 6., 10.], np.float32)
        box, fg, _ = head_track.prompts(tile, item, 18, row, 1.9, "face")[0]
        self.assertIn([234, 278], fg)
        self.assertTrue(box[0] < 234 < box[2] and box[1] < 278 < box[3])
        self.assertGreater(tracking.temple_turn(row, 1.9), .9)
        self.assertEqual(tracking.temple_turn(row, None), 0.)
        self.assertEqual(tracking.temple_turn(row, 1.20), 0.)
        self.assertEqual(tracking.temple_turn([50, 66, 95, 66, 72.5, 90], 1.9), 0.)
        normal = tracking.bounds("face", row, 480, 832)
        turning = tracking.bounds("face", row, 480, 832, 1.9)
        self.assertLess(turning[0], normal[0])
        self.assertEqual(turning[1:], normal[1:])
        _, outer, _ = head_matte.angular_regions(item["crop"], "face", row, 1.9)
        self.assertGreater(outer[278-138, 246-148], .5)
        self.assertEqual(outer[0, 0], 0.)

    def test_dark_cap_ignores_bright_occluders_and_zero_strength(self):
        item = guide()["shots"][1]
        rgb = np.full((198, 192, 3), 215, np.uint8)
        row = np.array([81., 104., 28., 25., .7])
        self.assertEqual(head_track.prompts(rgb, item, 10, row, None, "cap"), [])
        rgb[65:90, 61:101] = 34
        self.assertTrue(head_track.prompts(rgb, item, 10, row, None, "cap"))
        row[4] = 0
        self.assertFalse(head_track.prompts(rgb, item, 10, row, None, "cap"))

    def test_cache_bound_to_rgb_prompts_geometry_and_frame(self):
        p = [[[0, 0, 48, 48], [[8, 9]], []]]
        rgb = np.ones((48, 48, 3), np.uint8)
        def key(color=rgb, prompt=p, frame=6, source="a"*64):
            return sam_cpu.cache_key(source, frame, [0, 0, 48, 48], prompt, color)
        self.assertEqual(len({key(), key(rgb+1), key(prompt=[]), key(frame=7), key(source="d"*64)}), 5)

    def test_cache_roundtrip_tamper_and_no_retry(self):
        scores = np.full(3, .75, np.float32)
        masks = np.random.default_rng(1).uniform(-6, 6, (3, 256, 256)).astype(np.float32)
        key = "b"*64
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder).resolve()
            with self.assertRaisesRegex(ValueError, "缺少"):
                sam_cpu.cached(directory, key, [0], None)
            result = sam_cpu.cached(directory, key, [0], lambda: (scores, masks))
            self.assertFalse(result[2])
            hit = sam_cpu.cached(directory, key, [0], None)
            self.assertTrue(hit[2])
            np.testing.assert_array_equal(result[0], scores)
            np.testing.assert_allclose(result[1], masks, atol=.032)
            np.testing.assert_array_equal(hit[1], result[1])
            path = directory/(key+".masks")
            data = path.read_bytes()
            for raw in (data[:-2], data+b"!bad", bytes([data[0]^1])+data[1:]):
                with self.assertRaises(ValueError):
                    sam_cpu.unpack(key, raw, 3)
            with self.assertRaises(ValueError):
                sam_cpu.unpack("c"*64, data, 3)
            with self.assertRaises(ValueError):
                sam_cpu.unpack(key, data, 1)

    def test_image_normalization_and_pinned_models_only(self):
        rgb = np.full((4, 6, 3), [0, 127, 255], np.uint8)
        x = sam_cpu.prepare(rgb)
        self.assertEqual(x.shape, (1, 3, 1024, 1024))
        self.assertEqual(x.dtype, np.float32)
        self.assertTrue(x.flags.c_contiguous)
        np.testing.assert_allclose(x[0, :, 0, 0], [-.485/.229, (127/255-.456)/.224, (1-.406)/.225], atol=1e-6)
        with tempfile.TemporaryDirectory() as folder:
            for name in sam_cpu.WEIGHTS:
                (Path(folder)/name).write_bytes(b"test")
            with self.assertRaisesRegex(ValueError, "权重"):
                sam_cpu.Segmenter(Path(folder))

    def test_island_rejection_and_protected_paw_beat_model_confidence(self):
        image = np.full((256, 256, 3), 102, np.uint8)
        hints = [[[18, 13, 220, 220], [[104, 90], [154, 90]], [[36, 87]]]]
        masks = np.full((3, 256, 256), -5., np.float32)
        masks[0, 20:235, 16:224] = 6.
        masks[1, 45:176, 77:177] = 4.
        masks[2, 64:145, 68:195] = 5.
        masks[:, 155:177, 209:230] = 5.
        row = [104, 90, 154, 90, 130, 117, 12, 11, 11, 10]
        alpha, info = head_matte.choose_mask([0, 0, 256, 256], "face", row, 1.3,
                                             image, hints, [.98, .84, .87], masks)
        self.assertNotEqual(info["candidate"], 0)
        self.assertGreater(alpha[90, 105], .9)
        self.assertLess(alpha[87, 36], .02)
        self.assertLess(alpha[164, 218], .01)
        blank, reason = head_matte.choose_mask([0, 0, 256, 256], "face", row, 1.3, image, [], None, None)
        self.assertFalse(np.any(blank))
        self.assertIn("reason", reason)

    def test_smoothing_respects_cuts_and_missing_masks(self):
        frame = np.full((48, 56), 90, np.uint8)
        zero = np.zeros(frame.shape, np.float32)
        full = np.ones_like(zero)
        samples = [(2, frame, full), (3, frame, full*.35), (5, frame, full), (6, frame, zero),
                   (7, frame+100, full*.45)]
        out = dict(head_matte.temporal(samples))
        self.assertLess(out[2].mean(), 1)
        self.assertGreater(out[3].mean(), .35)
        np.testing.assert_array_equal(out[5], full)
        np.testing.assert_array_equal(out[6], zero)
        np.testing.assert_allclose(out[7], .45)
        self.assertEqual(list(head_matte.temporal([])), [])

    def test_eye_protects_pupil_and_highlight_and_lifts_lower_iris_more(self):
        pts = np.full((5, 3), 29., np.float32)
        pts[2, :] = 170.
        axes = np.array([0., .36, .65, .36, 1.13], np.float32)
        heights = np.array([0., -.55, 0., .55, .2], np.float32)
        adjusted = tracking.reflected_iris(pts, np.array([90, 116, 154], np.float32), axes, heights,
                                            pts[:, 0], pts[:, 0])
        np.testing.assert_array_equal(adjusted[[0, 2, 4]], pts[[0, 2, 4]])
        self.assertGreater(adjusted[3, 2], adjusted[1, 2])
        self.assertGreater(adjusted[3, 2], adjusted[3, 0])

@unittest.skipUnless(HAS_CPU, "Optional local CPU packages are required")
class MattePipelineTests(unittest.TestCase):
    """Use synthetic logits, never acquire a real model or contact a service."""

    def setUp(self):
        cv.setNumThreads(2)
        temp = tempfile.TemporaryDirectory(prefix="pet-masks-test-")
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        location = patch.object(review, "PROJECT", self.base)
        location.start()
        self.addCleanup(location.stop)
        self.root = self.base/"runtime"
        self.root.mkdir()
        self.ffmpeg = os.getenv("PET_TEST_FFMPEG")
        if not self.ffmpeg:
            import imageio_ffmpeg
            self.ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()

    def test_infer_export_and_apply_roundtrip_without_production_state(self):
        test_src = self.root/"in.mp4"
        image = self.root/"ref.png"
        assemble.run(self.ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=192x256:r=12:d=1.5",
            "-vf", ("drawbox=x=8:y=32:w=131:h=132:c=0x272727:t=fill,"
                    "drawbox=x=24:y=184:w=92:h=56:c=0x272727:t=fill," + coat.TAG_709), "-c:v", "libx264",
            "-pix_fmt", "yuv420p", "-crf", "8", *coat.COLOR, "-an", test_src])
        assemble.run(self.ffmpeg, ["-v", "error", "-f", "lavfi", "-i",
            "color=c=0x8A755C:s=96x64,drawbox=x=0:y=0:w=23:h=64:c=0x6089a3:t=fill",
            "-frames:v", "1", "-c:v", "png", image])
        source = {"path": str(test_src), "sha256": assemble.sha256(test_src)}
        origin = {**draft(), "sound": "silent", "source": source,
                  "reference": {"path": str(image), "sha256": assemble.sha256(image)}}
        origin["look"] = {**origin["reference"], "swatches": {k: [[50, 20]] for k in ("ear", "cheek", "brow")}}
        origin["tracks"][1]["flank"] = {"crop": [20, 178, 126, 250],
                                          "anchors": [[10, 56, 206, 24, 20, .6], [12, 87, 209, 22, 20, 1.]]}
        spec = self.root/"plan.json"
        spec.write_text(json.dumps(origin), encoding="utf8")
        guides = self.root/"guides.json"
        hints = {**guide(), "sourceSha256": source["sha256"]}
        hints["shots"][1]["crop"][3] = 172
        guides.write_text(json.dumps(hints), encoding="utf8")
        cache = self.root/"cache"
        folder = self.root/"masks"
        args = SimpleNamespace(plan=spec, guides=guides, model_dir=self.root/"weights", cache=cache,
                               cached_only=False, frames=None, ffmpeg=self.ffmpeg, threads=2)
        args.model_dir.mkdir()

        def fake_eye(rgb, crop, hints):
            scores = np.tile(np.array([.87, .63, .69], np.float32), len(hints))
            arr = np.full((len(scores), 256, 256), -6., np.float32)
            arr[:, 2:136, 23:153] = 6.
            return scores, arr

        with patch.object(sam_cpu, "Segmenter") as cls:
            cls.return_value.infer.side_effect = fake_eye
            cls.return_value.runtime = "synthetic"
            segment.build(args)
            self.assertGreaterEqual(cls.return_value.infer.call_count, 6)
        with patch.object(sam_cpu, "Segmenter", side_effect=AssertionError("should use cache")):
            args.model_dir, args.cached_only = None, True
            segment.build(args)
            rec = matte.build(self.ffmpeg, spec, guides, cache, folder)
        self.assertEqual(rec["video"]["frames"], 12)
        self.assertFalse(rec["video"]["hasAudio"])
        self.assertTrue({8, 13}.issubset(rec["emptyFrames"]))
        self.assertEqual([f["frame"] for f in rec["frames"] if f.get("flankPixels", 0)], [10, 11, 12])
        self.assertFalse(rec["forPublication"])
        receipt = folder/matte_io.RECEIPT
        binding = {"path": str(receipt), "sha256": assemble.sha256(receipt)}
        plan = {**origin, "naturalEyes": True, "matte": binding}
        spec.write_text(json.dumps(plan), encoding="utf8")
        rendered = coat.render(self.ffmpeg, spec, self.root/"out")
        self.assertTrue(rendered["tracking"]["matteExteriorUnchangedBeforeEncoding"])
        self.assertEqual(rendered["matte"]["sha256"], rec["sha256"])
        self.assertEqual(rendered["tracking"]["frames"][6]["lumaChanged"], 0)
        coat_review.check_report(plan, assemble.sha256(spec), rendered)
        self.assertEqual([r["frame"] for r in rendered["tracking"]["frames"] if r.get("flank", {}).get("pixels")],
                         [10, 11, 12])
        for fault in ("moved", "deleted", "oversize", "unexpected"):
            broken = copy.deepcopy(rendered)
            records = broken["tracking"]["frames"]
            if fault == "moved":
                records[9]["flank"]["points"][1] += 1.
            elif fault == "deleted":
                del records[9]["flank"]
            elif fault == "unexpected":
                records[7]["flank"] = records[9]["flank"]
            else:
                records[9]["flank"]["pixels"] = 9999999
            with self.subTest(fault=fault), self.assertRaisesRegex(ValueError, "侧身"):
                coat_review.check_report(plan, assemble.sha256(spec), broken)
        with tempfile.TemporaryDirectory(dir=self.root) as tmp:
            outlines = coat_review.overlay_tracks(self.ffmpeg, self.root, plan, rendered, Path(tmp))
        self.assertGreaterEqual(outlines[9]["pixels"], rendered["tracking"]["frames"][9]["flank"]["pixels"])
        sample = excerpt.build(self.ffmpeg, spec, self.root/"out"/"coat-report.json", [3, 8], [8, 16, 160, 180],
                               self.root/"sample")
        self.assertEqual(sample["files"][matte_io.NAME]["video"]["frames"], 5)
        self.assertEqual(sample["files"]["comparison.mp4"]["video"]["width"], 304)
        self.assertNotIn("audio", sample["checks"])
        self.assertTrue(all(row["frames"] == 5 for row in sample["checks"].values()))
        with self.assertRaises(ValueError):
            coat_review.check_report(plan, assemble.sha256(spec), {**rendered, "matte": None})
        with self.assertRaisesRegex(ValueError, "新的蒙版"):
            matte.build(self.ffmpeg, spec, guides, cache, folder)
        shifted = {**plan, "protect": {}}
        with self.assertRaisesRegex(ValueError, "保护区"):
            matte_io.read(self.ffmpeg, self.root, shifted, self.root)
        source_before = assemble.sha256(test_src)
        with (folder/matte_io.NAME).open("ab") as file:
            file.write(b"!")
        with self.assertRaisesRegex(ValueError, "SHA256"):
            coat.render(self.ffmpeg, spec, self.root/"out-fails")
        self.assertFalse((self.root/"out-fails").exists())
        self.assertEqual(assemble.sha256(test_src), source_before)
