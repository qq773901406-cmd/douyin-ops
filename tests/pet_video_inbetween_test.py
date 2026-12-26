"""Local source integrity, interpolation and MP4 checks. No downloaded models."""
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from pet_video_coat_test import HAS_CPU
from tools.pet_video import assemble, coat, inbetween as ib, review

if HAS_CPU:
    import cv2 as cv
    import numpy as np


class TakeGuards(unittest.TestCase):
    def test_layout_centres_odd_padded_pairs_and_guards_size(self):
        self.assertEqual(ib.layout([480, 832]), (16, 0, 512, 832))
        self.assertEqual(ib.layout([66, 94]), (31, 17, 128, 128))
        for size in ([1, 48], [64], [63, 32], [True, 98], [720, 1920], [1922, 40]):
            with self.subTest(size=size), self.assertRaises(ValueError):
                ib.layout(size)

    def test_lookahead_must_be_a_real_frame_in_a_silent_take(self):
        info = dict(width=480, height=832, fps=16., frames=81, hasAudio=False, seconds=5.06,
                    timing={"firstSeconds": 0., "passed": True})
        self.assertEqual(ib.validate_input(info, 80)["range"], [0, 81])
        for value in (0, False, 81, 82, 13.5):
            with self.assertRaises(ValueError):
                ib.validate_input(info, value)
        for bad in (dict(fps=15.75), dict(fps=float("inf")), dict(fps=60), dict(frames=250),
                    dict(hasAudio=True), dict(timing={"firstSeconds": .1, "passed": True})):
            with self.assertRaises(ValueError):
                ib.validate_input({**info, **bad}, 80)

    def test_compare_every_original_including_last_and_reject_trailing_data(self):
        with tempfile.TemporaryDirectory() as folder:
            a, b = Path(folder)/"plain", Path(folder)/"doubled"
            blocks = [bytes([i])*(32*32*3//2) for i in range(5)]
            a.write_bytes(b"".join(blocks[:3]))
            clean = blocks[0]+blocks[3]+blocks[1]+blocks[4]
            b.write_bytes(clean)
            self.assertEqual(ib.check_even(a, b, [32, 32], 2), hashlib.sha256(blocks[0]+blocks[1]).hexdigest())
            for invalid in (blocks[2]+clean[len(blocks[0]):], clean[:-1], clean+b"!",
                            blocks[0]+blocks[3]+blocks[0]+blocks[4]):
                b.write_bytes(invalid)
                with self.assertRaises(ValueError):
                    ib.check_even(a, b, [32, 32], 2)

    def test_pinned_weights_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root/ib.MODEL).write_bytes(b"other")
            for threads in (0, True, 17, 3):
                with self.assertRaises(ValueError):
                    ib.model(root, threads)


class Halfway:
    def __init__(self):
        self.calls = 0

    def run(self, names, args):
        self.calls += 1
        assert names == ["frame"] and len(args) == 3
        a, b, t = args["img0"], args["img1"], args["timestep"]
        assert t.shape == (1, 1, 1, 1) and t.item() == .5
        assert a.dtype == b.dtype == t.dtype == np.float32
        assert a.shape == b.shape and a.shape[:2] == (1, 3)
        assert not (a.shape[2] % 64 or a.shape[3] % 64)
        assert a.min() >= 0. and a.max() <= 1.
        return [a + (b-a)*t]


@unittest.skipUnless(HAS_CPU, "Optional local video packages are required")
class InterpolationTests(unittest.TestCase):
    def test_timestep_contract_padding_and_constant_areas(self):
        frame = np.zeros((78, 130, 3), np.uint8)
        frame[2:-1, 14:64] = [77, 156, 191]
        frame[-1, -1] = [111, 77, 135]
        other = np.roll(frame, 3, axis=1)
        result = ib.midpoint(Halfway(), frame, other)
        np.testing.assert_allclose(result, cv.addWeighted(frame, .5, other, .5, 0), atol=1)
        np.testing.assert_array_equal(ib.midpoint(Halfway(), frame, frame), frame)
        tensor = ib.tensor(frame)
        np.testing.assert_allclose(tensor[0, :, -1, -1], frame[-1, -1]/255, atol=1e-6)

    def test_static_regions_reject_model_flicker_but_neighbour_keeps_motion(self):
        frame = np.full((32, 96, 3), 30, np.uint8)
        other = frame.copy()
        other[12, 31] = 180
        with patch.object(Halfway, "run", return_value=[np.full((1, 3, 64, 128), .5, np.float32)]):
            result = ib.midpoint(Halfway(), frame, other)
            np.testing.assert_array_equal(result[:, 39:], frame[:, 39:])
            self.assertGreater(result[12, 34, 1], 120)

    def test_midpoint_rejects_ill_formed_predictions_and_cuts(self):
        a = np.full((32, 32, 3), 9, np.uint8)
        with self.assertRaisesRegex(ValueError, "切镜"):
            ib.changes(a, 255-a)
        with self.assertRaises(ValueError):
            ib.midpoint(Halfway(), a, a[:, :-1])
        for prediction in (np.full((1, 3, 64, 64), np.nan, np.float32),
                           np.zeros((1, 3, 64, 64), np.uint8), np.zeros((1, 3, 68, 64), np.float32)):
            with patch.object(Halfway, "run", return_value=[prediction]), self.assertRaises(ValueError):
                ib.midpoint(Halfway(), a, a)

    def test_bt709_limited_range_and_rgb_channels(self):
        for pixel, expected in (([0]*3, [16, 128, 128]), ([255]*3, [235, 128, 128]),
                                ([255, 0, 0], [63, 102, 240]), ([0, 0, 255], [32, 240, 118]),
                                ([0, 255, 0], [173, 42, 26])):
            rgb = np.full((64, 96, 3), pixel, np.uint8)
            data = np.frombuffer(ib.yuv(rgb), np.uint8)
            np.testing.assert_allclose(data[[0, 64*96, -1]], expected, atol=1)
            np.testing.assert_allclose(ib.rgb(data, [96, 64]), rgb, atol=2)

    def test_lossless_output_decodes_to_actual_source_on_even_frames(self):
        ffmpeg = os.getenv("PET_TEST_FFMPEG")
        if not ffmpeg:
            import imageio_ffmpeg
            ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
        with tempfile.TemporaryDirectory() as folder, patch.object(ib, "model", return_value=Halfway()) as model:
            base = Path(folder).resolve()
            root = base/"runtime"
            root.mkdir()
            source = root/"original.mp4"
            folder = root/"v1"
            weights = root/"model"
            weights.mkdir()
            assemble.run(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=98x122:r=16:d=0.625",
                          "-vf", coat.TAG_709, "-an", *coat.COLOR, "-pix_fmt", "yuv420p", "-c:v", "libx264", source])
            sha = assemble.sha256(source)
            with patch.object(review, "PROJECT", base):
                with self.assertRaisesRegex(ValueError, "SHA256"):
                    ib.build(ffmpeg, source, "3"*64, 9, weights, folder, 3)
                result = ib.build(ffmpeg, source, sha, 9, weights, folder, 3)
                self.assertEqual(model.return_value.calls, 9)
                self.assertEqual(result["video"]["frames"], 18)
                self.assertEqual(result["video"]["fps"], 32)
                self.assertEqual(result["sourceRange"], [0, 9])
                self.assertEqual(result["lookahead"], 9)
                self.assertEqual([x["inserted"] for x in result["pairs"]], list(range(1, 18, 2)))
                self.assertFalse(result["forPublication"])
                self.assertEqual(json.loads((folder/"interpolation.json").read_text("utf8")), result)
                self.assertEqual(assemble.sha256(folder/result["file"]), result["sha256"])
                with self.assertRaises(FileNotFoundError):
                    ib.build(ffmpeg, root/"none.mp4", sha, 9, weights, root/"v2", 3)
                with self.assertRaises(ValueError):
                    ib.build(ffmpeg, source, sha, 9, weights, base/"outside", 3)
                with self.assertRaises(ValueError):
                    ib.build(ffmpeg, source, sha, 9, weights, folder, 3)
                self.assertEqual(assemble.sha256(source), sha)
                self.assertEqual(assemble.sha256(folder/result["file"]), result["sha256"])
