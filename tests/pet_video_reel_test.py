"""Offline checks for the 20-second portrait edit. No models or user media required."""
import unittest
from importlib.util import find_spec

from tools.pet_video import inbetween, reel


def spec(number):
    return {"path": f"take-{number}", "sha256": f"{number:064x}"}


def plan(fps=16):
    takes = [{"id": f"T{i}", "offset": 2, "source": spec(i), "plan": spec(10+i),
              "report": spec(20+i), **({"interpolation": spec(30+i)} if fps == 32 else {})}
             for i in range(4)]
    return {"kind": "pet-vertical-edit", "version": 1, "forPublication": False,
            "size": [720, 1280], "sourceMatrix": reel.SOURCE_MATRIX, "detail": "natural",
            "fps": fps, "score": spec(99), "takes": takes,
            "cuts": [{"id": f"C{i}", "take": take["id"], "inFrame": 3, "outFrame": 83,
                      "window": [[6, 0, 468, 832], [14, 16, 450, 800]]}
                     for i, take in enumerate(takes)]}


class ReelTests(unittest.TestCase):
    def test_midtone_setting_rejects_invalid_input(self):
        for value in (-17, 17, 0.5, "3", True, None):
            edit = plan()
            edit["cuts"][0]["midtones"] = value
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "中间调"):
                reel.validate(edit)

    @unittest.skipUnless(find_spec("numpy"), "Optional NumPy is required")
    def test_midtone_curve_is_monotone_bounded_and_anchors_black_and_white(self):
        import numpy as np
        for amount in range(-16, 17):
            curve = reel.midtone_curve(amount)
            self.assertFalse(curve.flags.writeable)
            self.assertTrue(np.all(np.diff(curve.astype(int)) >= 0))
            self.assertEqual((curve[16], curve[235]), (16, 235))
            self.assertEqual(curve[126], 126+amount)
            self.assertLessEqual(np.abs(curve.astype(int)-np.arange(256)).max(), abs(amount))
        np.testing.assert_array_equal(reel.midtone_curve(0), np.arange(256))

    def test_transition_review_includes_interpolated_frames_and_sustained_cuts(self):
        cuts = [{"id": "A", "outputRange": [0, 4]}, {"id": "B", "outputRange": [4, 10]}]
        samples = [(110., 28.), (16., .2), (111., 25.), (112., 27.), (153., 30.),
                   (154., 28.), (155., 25.), (190., 30.), (156., 29.), (155., 27.)]
        audit = reel.transition_audit(samples, cuts, 32)
        self.assertEqual(audit["checkedFrames"], 10)
        self.assertEqual(audit["cuts"], [{"frame": 4, "seconds": .125, "cut": "B", "meanYStep": 41.}])
        self.assertEqual(audit["nearBlackOrWhiteFrames"], [1])
        self.assertEqual(audit["possibleFlashFrames"], [1, 7])
        end = reel.transition_audit([(235., .5), (111., 21.), (111., 23.), (19., 1.)], cuts[:1], 16)
        self.assertEqual(end["nearBlackOrWhiteFrames"], [0, 3])
        self.assertEqual(end["possibleFlashFrames"], [])
        self.assertEqual(end["cuts"], [])

    def test_native_and_interpolated_have_identical_source_positions(self):
        for fps in (16, 32):
            edit = plan(fps)
            takes = reel.validate(edit)
            scale = fps//16
            counts = dict.fromkeys(takes, 81*scale)
            cuts = reel.timeline(edit, takes, counts)
            self.assertEqual(cuts[0]["inputRange"], [scale, 81*scale])
            self.assertEqual(cuts[-1]["outputRange"], [15*fps, 20*fps])
            counts["T3"] -= 1
            with self.assertRaises(ValueError):
                reel.timeline(edit, takes, counts)

    def test_reusing_or_inventing_frames_is_rejected(self):
        for mutate in (lambda p: p["cuts"][0].update(inFrame=1),
                       lambda p: p["cuts"][0].update(outFrame=82),
                       lambda p: p["cuts"][0].update(window=[[13, 0, 468, 832]]),
                       lambda p: p["takes"][1].update(source=spec(0)),
                       lambda p: p["cuts"].append({**p["cuts"][0], "id": "EXTRA"}),
                       lambda p: p["takes"][0].update(interpolation=spec(9)),
                       lambda p: p.update(forPublication=True)):
            edit = plan()
            mutate(edit)
            with self.assertRaises(ValueError):
                reel.validate(edit)
        edit = plan(32)
        del edit["takes"][0]["interpolation"]
        with self.assertRaises(ValueError):
            reel.validate(edit)

    def test_camera_matches_on_original_frames_and_holds_last_frame(self):
        windows = plan()["cuts"][0]["window"]
        for index in range(80):
            self.assertEqual(reel.camera(windows, 80, index, 1), reel.camera(windows, 80, index*2, 2))
        self.assertEqual(reel.camera(windows, 80, 159, 2), tuple(windows[-1]))
        with self.assertRaises(ValueError):
            reel.camera(windows, 80, 160, 2)

    def test_interpolation_belongs_to_this_take_and_requires_lookahead(self):
        report = {"kind": "pet-interpolated-take", "version": 1, "forPublication": False,
                  "inputSha256": spec(1)["sha256"], "model": inbetween.REPOSITORY,
                  "revision": inbetween.REVISION, "modelSha256": inbetween.SHA256,
                  "lookahead": 2, "sourceRange": [0, 2],
                  "pairs": [{"source": 0, "inserted": 1}, {"source": 1, "inserted": 3}]}
        self.assertEqual(reel.validate_interpolation(report, spec(1), 3), 2)
        for receipt, preview, frames in [(report, spec(2), 3), (report, spec(1), 2),
                                         ({**report, "pairs": report["pairs"][::-1]}, spec(1), 3)]:
            with self.assertRaises(ValueError):
                reel.validate_interpolation(receipt, preview, frames)
