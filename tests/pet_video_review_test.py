"""Offline tests use generated video patterns, never the user's runtime."""
import copy
import json
from pathlib import Path
import tempfile
import unittest

import imageio_ffmpeg

from tools.pet_video import assemble, compare, prepare, quality, review


def save(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    return str(path)


def asset(path):
    return {"path": str(path), "sha256": assemble.sha256(path)}


def snapshot(folder):
    return {str(p): assemble.sha256(p) for p in folder.rglob("*") if p.is_file()}


class ReviewFixture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix="pet-review-")
        cls.addClassCleanup(temp.cleanup)
        cls.root = Path(temp.name).resolve()
        cls.ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
        cls.index = cls.root / "jimeng-workflow" / "index.json"
        cls.index.parent.mkdir()
        folder = cls.root / "trial"
        folder.mkdir()
        run = "fixture-run"
        cls.handbook = folder / "RUNBOOK.md"
        cls.handbook.write_text("Fixture " + run, encoding="utf-8")
        cls.reference = folder / "reference.mp4"

        def render(target, hue, fps, seconds):
            assemble.run(cls.ffmpeg, ["-v", "error", "-f", "lavfi", "-i",
                        f"testsrc2=s=480x832:r={fps}:d={seconds}", "-vf", f"hue=h={hue}",
                        "-c:v", "libx264", "-preset", "veryfast", "-an", "-pix_fmt", "yuv420p", target])

        render(cls.reference, 135, 30, 1)
        cls.frames, cls.sources = [], []
        for n in range(1, 5):
            clip, photo = folder / f"clip-{n}.mp4", folder / f"frame-{n}.jpg"
            if n <= 2:
                render(clip, 75 * n, 16, 5)
            assemble.run(cls.ffmpeg, ["-v", "error", "-i", clip if n <= 2 else cls.reference,
                                      "-vf", f"hue=h={0 if n <= 2 else 45 * n}", "-frames:v", 1, photo])
            cls.frames.append(asset(photo))
            cls.sources.append({"shot": n, "path": str(clip), "sha256": assemble.sha256(clip) if n <= 2 else None})

        policy = {"version": 4, "originalRunId": run, "provider": "jimeng-web", "model": "test",
                  "durationPerShotSeconds": 5, "aspectRatio": "9:16", "resolution": "720p", "automationId": "local",
                  "maxOwnBrowserWindows": 1, "generateAdditionalVideos": False,
                  "credits": {"source": "free-gifts-only", "purchaseAllowed": False},
                  "idempotency": {"persistUniqueIntentBeforeClick": True, "compareInputHashAndPromptBeforeSubmission": True,
                                  "downloadOrAssemblyFailureDoesNotRegenerate": True,
                                  "neverResubmitStatuses": ["submitted", "queued", "running", "uncertain"]}}
        cls.policy = folder / "policy.json"
        save(cls.policy, policy)
        rows = [{"shot": n, "originalRunId": run, "provider": "jimeng-web", "model": "test", "quantity": 1,
                 "durationSeconds": 5, "aspectRatio": "9:16", "resolution": "720p", "mode": "首尾帧",
                 "input": cls.frames[n - 1]["path"], "inputSha256": cls.frames[n - 1]["sha256"],
                 "prompt": f"fixed shot {n}"} for n in (3, 4)]
        save(folder / "shot-3-fast-intent.json", rows[0])
        save(folder / "shot-4-intent.json", rows[1])
        cls.manifest = folder / "manifest.json"
        film = str(folder / "film.mp4")
        save(cls.manifest, {"originalRunId": run, "sources": cls.sources, "asset": film, "accountId": "do-not-export"})
        assembly = save(folder / "assembly.json", {"duration": 20, "clips": [s["path"] for s in cls.sources],
                                                  "output": film, "fit": "contain"})
        recipe = {"title": "</script><script>unsafe()</script>", "originalRunId": run, "firstFrames": cls.frames,
                  "completedOriginalShots": cls.sources[:2], "jimengShots": rows, "assemblyInput": assembly,
                  "publicationManifest": str(cls.manifest),
                  "originalPlan": {"shots": [{"prompt": f"prompt {n}", "seconds": 5} for n in range(1, 5)]}}
        cls.recipe = folder / "recipe.json"
        save(cls.recipe, recipe)
        intent3 = save(folder / "retry.json", {**rows[0], "authorizationId": "only-once", "parameters": rows[0]})
        retry = save(folder / "result3.json", {"originalRunId": run, "authorizationId": "only-once",
                                                "intentPath": intent3, "status": "uncertain"})
        sample = json.loads((Path(__file__).parent / "fixtures/jimeng-dispatch.json").read_text(encoding="utf-8"))
        result = {"originalRunId": run, **sample["receipt"], "evidence": [], "evidenceHashes": {}}
        records = sample["records"]
        records["intent"] = {**rows[1], **sample["intent"]}
        records["pageEvidence"]["originalRunId"] = run
        records["rawResult"] = {"exit": 1, "output": json.dumps(records["firstLocator"])}
        for key, value in records.items():
            entry = folder / (key + ".json")
            save(entry, value)
            result["evidence"].append(str(entry))
            result["evidenceHashes"][key] = asset(entry)
        intent4 = str(folder / "intent.json")
        cls.receipt4 = folder / "result4.json"
        save(cls.receipt4, result)
        cls.state = folder / "state.json"
        save(cls.state, {"updatedAt": "2026-10-15T12:30:00Z", "automationId": "local", "continuationPolicyVersion": 4,
                         "continuationPolicyPath": str(cls.policy), "publicationManifest": str(cls.manifest),
                         "lastManualCheck": {"originalRunId": run, "fiveHourAutomation": "PAUSED"},
                         "shot3": {"shot": 3, "status": "uncertain", "model": "test", "latestRetryReceipt": retry,
                                   "oneTimeRetryAuthorization": {"id": "only-once", "exclusiveIntentPath": intent3}},
                         "shot4": {"shot": 4, "status": "not-dispatched", "model": "test",
                                   "lastContinuationIntent": intent4, "lastContinuationResult": str(cls.receipt4)}})
        save(cls.index, {"version": 1, "activeRunId": run, "policyVersion": 4, "automationId": "local",
                         "runbook": str(cls.handbook), "recipe": str(cls.recipe), "state": str(cls.state),
                         "policy": str(cls.policy), "publicationManifest": str(cls.manifest)})
        baseline = snapshot(cls.root)
        cls.data = review.report(cls.index, cls.ffmpeg)
        if baseline != snapshot(cls.root):
            raise AssertionError("The read-only review changed a source file")

    def replace(self, path, change):
        old = path.read_bytes()
        self.addCleanup(path.write_bytes, old)
        data = json.loads(old)
        change(data)
        save(path, data)

    def test_reference_image_is_a_literal_single_file(self):
        with tempfile.TemporaryDirectory(prefix="literal-still-") as temp:
            original = Path(self.frames[0]["path"])
            pattern = Path(temp) / "literal-%03d.jpg"
            pattern.write_bytes(original.read_bytes())
            (Path(temp) / "literal-001.jpg").write_bytes(b"not the requested image")
            read = lambda path: assemble.samples(self.ffmpeg, path, frames=1, still=True)
            self.assertEqual(read(pattern), read(original))
            self.assertEqual(review.thumbnails(self.ffmpeg, pattern, [0], still=True),
                             review.thumbnails(self.ffmpeg, original, [0], still=True))
            with self.assertRaises(ValueError):
                assemble.samples(self.ffmpeg, pattern, still=True, frames=2)
            with self.assertRaises(ValueError):
                assemble.media_input(self.reference, still=True)
            with self.assertRaises(ValueError):
                assemble.samples(self.ffmpeg, pattern, frames=1)

    def test_partial_sources_and_escaped_report(self):
        data = self.data
        self.assertEqual(data["available"], 2)
        self.assertTrue(data["pausedInRecord"])
        self.assertFalse(data["remoteChecked"] or data["visualReviewPerformed"] or data["technicalReady"])
        self.assertEqual([s["status"] for s in data["shots"]], ["original", "original", "uncertain", "not-dispatched"])
        self.assertTrue(data["shots"][2]["queryOnly"])
        for row in data["shots"][:2]:
            self.assertEqual(row["frameNumbers"], [0, 16, 32, 48, 64, 79])
            self.assertEqual(row["frameMatch"]["nearest"], row["shot"])
            self.assertTrue(row["motion"]["passed"])
        for row in data["shots"][2:]:
            self.assertNotIn("stills", row)
            self.assertNotIn("clip", row)
            self.assertEqual(row["availability"], "missing")
        target = self.root / "review-one"
        review.write_review(data, target)
        rendered = (target / "index.html").read_text("utf-8")
        self.assertNotIn(data["title"], rendered)
        self.assertIn(r"\u003c/script>", rendered)
        self.assertNotIn("do-not-export", rendered)
        self.assertNotIn(self.root.name, rendered)
        self.assertEqual(rendered.count("data:video/mp4;base64,"), 2)
        self.assertIn("default-src 'none'", rendered)
        with self.assertRaises(FileExistsError):
            review.write_review(data, target)

    def test_mismatch_in_policy_intent_or_receipt(self):
        mutations = [(self.policy, lambda v: v["credits"].update(purchaseAllowed=True)),
                     (self.recipe, lambda v: v["jimengShots"][0].update(prompt="different")),
                     (self.receipt4, lambda v: v.update(intentId="other")),
                     (self.state.parent / "retry.json", lambda v: v["parameters"].update(quantity=2)),
                     (self.state, lambda v: v["shot3"]["oneTimeRetryAuthorization"].update(id="other")),
                     (self.manifest, lambda v: v["sources"].reverse()),
                     (self.manifest, lambda v: v.update(originalRunId="other"))]
        for file, change in mutations:
            with self.subTest(file=file.name):
                self.replace(file, change)
                try:
                    with self.assertRaises(ValueError):
                        review.load_run(self.index)
                finally:
                    self.doCleanups()

    def test_undispatched_requires_unchanged_evidence(self):
        self.replace(self.state.parent / "secondLocator.json", lambda v: v["data"].update(effect_state="unknown"))
        state = review.load_run(self.index)[2]
        self.assertEqual(state["shot4"]["reviewStatus"], "uncertain")
        self.assertEqual(review.recorded_status(self.root, {"status": "not-dispatched"}, None), "uncertain")

    def test_contradictory_evidence_rehashed(self):
        sample = json.loads((Path(__file__).parent / "fixtures/jimeng-dispatch.json").read_text(encoding="utf-8"))
        for key, patch in sample["conflicts"]:
            with self.subTest(key=key, fields=list(patch)):
                try:
                    if key == "receipt":
                        self.replace(self.receipt4, lambda data: data.update(patch))
                    else:
                        receipt = json.loads(self.receipt4.read_bytes())
                        path = Path(receipt["evidenceHashes"][key]["path"])
                        self.replace(path, lambda data: data.update(patch))
                        self.replace(self.receipt4, lambda data: data["evidenceHashes"].update({key: asset(path)}))
                    state = review.load_run(self.index)[2]
                    self.assertEqual(state["shot4"]["reviewStatus"], "uncertain")
                finally:
                    self.doCleanups()
        self.assertEqual(review.load_run(self.index)[2]["shot4"]["reviewStatus"], "not-dispatched")

    def test_download_needs_a_consistent_completed_status_and_retrieval(self):
        cases = json.loads((Path(__file__).parent / "fixtures/jimeng-download.json").read_text(encoding="utf-8"))
        for row, receipt, expected in cases:
            with self.subTest(status=row, result=receipt):
                progress = {"outputRetrieved": True, **row}
                progress["reviewStatus"] = review.recorded_status(self.root, progress, receipt)
                self.assertEqual(review.download_confirmed(progress), expected)

    def test_wrong_hash_or_unconfirmed_download_not_included(self):
        self.replace(self.manifest, lambda v: v["sources"][2].update(sha256=self.sources[0]["sha256"]))
        copied = Path(self.sources[2]["path"])
        copied.write_bytes(Path(self.sources[0]["path"]).read_bytes())
        self.addCleanup(copied.unlink)
        second = Path(self.sources[1]["path"])
        old = second.read_bytes()
        self.addCleanup(second.write_bytes, old)
        second.write_bytes(b"changed clip")
        actual = review.report(self.index, self.ffmpeg)
        self.assertEqual(actual["available"], 1)
        self.assertEqual(actual["shots"][1]["availability"], "invalid")
        self.assertEqual(actual["shots"][2]["availability"], "unverified")
        self.assertNotIn("clip", actual["shots"][2])

    def test_qualified_reference_and_notes(self):
        rows = [{"shot": s["shot"], "firstFrameSha256": s["frameHash"], "clipSha256": s.get("sha256"),
                 "notes": "fixture", "markers": []} for s in self.data["shots"]]
        notes = self.root / "notes.json"
        note_data = {"kind": "review-notes", "runId": self.data["runId"], "entries": rows}
        rows[0]["markers"] = [{"frame": 79, "label": "cut"}]
        data = copy.deepcopy(self.data)
        save(notes, note_data)
        review.attach_notes(data, notes, self.root)
        self.assertEqual(data["shots"][0]["markers"][0]["frame"], 79)
        for i, key, value in [(0, "markers", [{"frame": 80, "label": "outside"}]),
                              (1, "firstFrameSha256", "other"), (3, "clipSha256", "not present"),
                              (3, "markers", [{"frame": 0, "label": "no video"}])]:
            invalid = copy.deepcopy(note_data)
            invalid["entries"][i][key] = value
            save(notes, invalid)
            with self.assertRaises(ValueError):
                review.attach_notes(data, notes, self.root)
        plan = self.root / "comparison.json"
        entries = [{**rows[i], "referenceFrame": n, "clipFrame": None if i == 2 else 39,
                    "label": "动作", "observation": "对照", "nextTake": "拍法"} for i, n in [(0, 15), (2, 0), (0, 15)]]
        comparison = {"kind": "visual-comparison", "runId": data["runId"], "reference": asset(self.reference), "entries": entries}
        save(plan, comparison)
        review.attach_comparisons(data, plan, self.root, self.ffmpeg, self.index)
        self.assertEqual(data["shots"][0]["comparisons"][0]["refSeconds"], .5)
        context = data["shots"][0]["comparisons"][0]["context"]
        self.assertEqual([m["localFrame"] for m in context], [31, 33, 35, 37, 41, 43, 45])
        self.assertEqual([m["refFrame"] for m in context], [0, 4, 7, 11, 19, 22, 26])
        self.assertTrue(all(m["localPhoto"].startswith("data:image/") for m in context))
        self.assertNotIn("timelineSeconds", data["reference"]["video"]["timing"])
        self.assertIsNone(data["shots"][2]["comparisons"][0]["localPhoto"])
        self.assertEqual([], data["shots"][2]["comparisons"][0]["context"])
        self.assertTrue(data["reference"]["visualOnly"])
        out = self.root / "comparison"
        summary = review.write_review(data, out)
        self.assertNotIn("data:", json.dumps(summary))
        self.assertIn("refPhoto", data["shots"][0]["comparisons"][0])
        entries[1]["clipFrame"] = 1
        save(plan, comparison)
        with self.assertRaises(ValueError):
            review.attach_comparisons(data, plan, self.root, self.ffmpeg, self.index)

    def test_local_files_only(self):
        for path in ("relative", self.root, self.root / ".." / "outside", "//host/share/file"):
            with self.assertRaises(ValueError):
                review.local(self.root, path, exists=False)

    def test_comparison_preserves_actual_take_alignment_and_excludes_sound_and_private_paths(self):
        recording = self.root / "record-only.mp4"
        assemble.run(self.ffmpeg, ["-v", "error", "-n", "-f", "lavfi", "-i", "testsrc2=s=480x832:r=30:d=6",
                     "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=6", "-vf", "hue=h=210",
                     "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", recording])
        self.assertTrue(assemble.probe_video(self.ffmpeg, recording)["hasAudio"])
        row = self.data["shots"][0]
        entry = {"shot": 1, "referenceFrame": 75, "clipFrame": 32, "label": "起跳",
                 "firstFrameSha256": row["frameHash"], "clipSha256": row["sha256"],
                 "observation": "test", "nextTake": "test", "caption": "观察起跳方向"}
        plan = self.root / "movie-plan.json"
        spec = {"kind": "visual-comparison", "runId": self.data["runId"], "reference": asset(recording),
                "entries": [entry]}
        save(plan, spec)
        out = self.root / "对照 with spaces"
        before = snapshot(self.root)
        result = compare.create(self.index, plan, self.ffmpeg, out)
        self.assertFalse(result["video"]["hasAudio"] or result["audioIncluded"] or result["forPublication"])
        self.assertEqual(result["video"]["frames"], 160)
        self.assertEqual(result["video"]["seconds"], 5.0)
        self.assertEqual(result["pairs"][0]["referenceStartSeconds"], .5)
        self.assertNotIn(self.root.name, (out / "comparison.json").read_text("utf-8"))
        self.assertTrue(before.items() <= snapshot(self.root).items())
        movie = out / "action-comparison.mp4"
        self.assertEqual(result["sha256"], assemble.sha256(movie))

        def frame(source, n, crop=""):
            # Resolve the source matrix and clip RGB to the display range
            # before downsampling. Averaging saturated YUV values first can
            # turn two visually matching colours into very different RGBs.
            vf = f"select=eq(n\\,{n}){crop},format=rgb24,scale=32:48:flags=area,format=rgb24"
            return assemble.run(self.ffmpeg, ["-v", "error", "-i", source, "-vf", vf, "-an",
                                "-frames:v", 1, "-f", "rawvideo", "-"], binary=True).stdout

        for source, mark, x in [(recording, 75, 16), (self.sources[0]["path"], 32, 528)]:
            rendered = frame(movie, 64, f",crop=480:832:{x}:132")
            self.assertEqual(len(rendered), quality.FRAME_BYTES)
            correct = quality.frame_difference(frame(source, mark), rendered)
            self.assertLess(correct, 2)
            self.assertLess(correct, quality.frame_difference(frame(source, mark - 1), rendered))
            self.assertLess(correct, quality.frame_difference(frame(source, mark + 1), rendered))
            self.assertLess(correct, quality.frame_difference(frame(source, mark + 4), rendered))
        with self.assertRaisesRegex(ValueError, "目录已存在"):
            compare.create(self.index, plan, self.ffmpeg, out)
        self.assertEqual(result["sha256"], assemble.sha256(movie))

    def test_comparison_rejects_subtitle_control_codes_short_sources_and_missing_shots(self):
        for bad in ("", "x" * 29, "caption\\N", "{bold}", "one\ntwo", 3):
            with self.assertRaises(ValueError):
                compare.annotation(bad, 28)
        data = {"shots": [{"sha256": "foo", "comparisons": [{"refFrame": 12, "refSeconds": .4, "localFrame": 14}]}],
                "reference": {"video": {"timing": {"passed": True}, "frames": 300, "fps": 30}}}
        entry = {"shot": 1, "referenceFrame": 12, "clipFrame": 14, "caption": "检查", "label": "起跳"}
        with self.assertRaisesRegex(ValueError, "不足五秒"):
            compare.build_pairs(data, {"entries": [entry]})
        with self.assertRaisesRegex(ValueError, "已有原片"):
            compare.build_pairs(data, {"entries": [{**entry, "clipFrame": None}]})

    def test_window_skips_lost_recording_frames_and_never_wraps_or_pads_the_take(self):
        timeline = [0, .04, .08, .131, .173, .223, .455, .50]
        start = review.action_window(timeline, 0, 0)
        self.assertEqual([pair["refFrame"] for pair in start], [0, 3, 5, 7])
        self.assertEqual([pair["localFrame"] for pair in start], [0, 2, 4, 8])
        end = review.action_window(timeline, 3, 79)
        self.assertEqual([pair["localFrame"] for pair in end], [77, 79])
        self.assertEqual(review.action_window(timeline, 3, None), [])


class EditCopyFixture(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="pet-copy-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
        self.original = self.root / "原始下载.mp4"
        self.target = self.root / "镜头.mp4"

    def video(self, rate, seconds=5, *, sound=False, freeze=False):
        source = "color=c=orange:" if freeze else "testsrc2="
        args = ["-v", "error", "-n", "-f", "lavfi", "-i", f"{source}s=480x832:r={rate}:d={seconds}"]
        if sound:
            args.extend(["-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=6", "-c:a", "aac"])
        assemble.run(self.ffmpeg, [*args, "-c:v", "libx264", "-preset", "ultrafast", self.original])

    def test_fractional_frame_clock_is_not_rounded_for_longer_clips(self):
        self.video("24000/1001", seconds=9)
        meta = assemble.probe_video(self.ffmpeg, self.original)
        self.assertAlmostEqual(meta["fps"], 24000 / 1001, places=8)
        self.assertTrue(meta["timing"]["passed"])
        result = prepare.prepare(self.ffmpeg, self.original, self.target)
        self.assertEqual(result["sourceFrameIndices"][-1], 118)
        entry = prepare.source_entry(self.target, result, 4)
        self.assertTrue(prepare.verify_copy(self.ffmpeg, entry)["passed"])

    def test_creation_requires_local_media_and_rejects_disguised_playlist(self):
        for bad in (None, [], True, "", "https://example.invalid/clip.mp4", "//share/private.mp4", "a\0b"):
            with self.assertRaises(ValueError):
                assemble.local_path(bad)
        self.original.write_text("ffconcat version 1.0\nfile 'other.mp4'\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "whitelist"):
            assemble.probe_video(self.ffmpeg, self.original)
        config = {"clips": [self.original] * 4, "duration": 20}
        for invalid in (config, {**config, "output": []}, {**config, "output": self.target, "seed": False}):
            with self.assertRaises(ValueError):
                assemble.assemble(invalid, self.ffmpeg)

    def test_continuous_comparison_excludes_replay_and_keeps_shots_and_order(self):
        # A blue and a green interval outside the chosen 20 s mark any
        # accidental wrap or off-by-one at either end of the red reference.
        def video(target, size, fps, seconds, filters):
            assemble.run(self.ffmpeg, ["-v", "error", "-n", "-f", "lavfi", "-i",
                         f"color=c=red:s={size}:r={fps}:d={seconds}", "-vf", filters,
                         "-c:v", "libx264", "-preset", "ultrafast", target])
        video(self.original, "192x320", 30, 22,
              "drawbox=c=blue:t=fill:enable='lt(n,30)',drawbox=c=green:t=fill:enable='gte(n,630)'")
        video(self.target, "180x320", 16, 20,
              "drawbox=c=white:t=fill:enable='lt(n,80)',drawbox=c=blue:t=fill:enable='between(n,80,159)',"
              "drawbox=c=yellow:t=fill:enable='between(n,160,239)'")
        spec = {"kind": "timeline-comparison", "reference": asset(self.original), "film": asset(self.target),
                "referenceStartFrame": 30, "intervals": [{"label": "取景", "caption": "检查区间"}] * 4}
        plan, out = self.root / "plan.json", self.root / "本地时间线"
        for change in ({"referenceStartFrame": -1}, {"referenceStartFrame": True}, {"referenceStartFrame": 61},
                       {"intervals": []}, {"reference": asset(self.target)}, {"film": asset(self.original)}):
            save(plan, {**spec, **change})
            with self.assertRaises(ValueError):
                compare.timeline(self.root, plan, self.ffmpeg, out)
            self.assertFalse(out.exists())
        save(plan, spec)
        before = snapshot(self.root)
        report = compare.timeline(self.root, plan, self.ffmpeg, out)
        self.assertEqual(report["referenceFrameRange"], [30, 630])
        self.assertEqual(report["video"]["frames"], 640)
        self.assertEqual(report["video"]["seconds"], 20)
        self.assertFalse(report["video"]["hasAudio"] or report["forPublication"])
        self.assertNotIn("runId", report)
        self.assertNotIn(str(self.root.name), json.dumps(report))
        self.assertEqual([item["filmStartSeconds"] for item in report["pairs"]], [0, 5, 10, 15])
        cues = report["filmChanges"]["largestChanges"][:3]
        self.assertEqual(sorted(item["sourceFrame"] for item in cues), [80, 160, 240])
        self.assertTrue(before.items() <= snapshot(self.root).items())
        movie = out / "timeline-comparison.mp4"
        self.assertEqual(report["sha256"], assemble.sha256(movie))
        # Two solid sample pixels per output frame, away from all annotation.
        raw = assemble.run(self.ffmpeg, ["-v", "error", *assemble.media_input(movie), "-vf",
                           "crop=1024:4:0:500,format=rgb24,scale=2:1:flags=neighbor,format=rgb24", "-f", "rawvideo", "-"],
                           binary=True).stdout
        self.assertEqual(len(raw), 640 * 6)
        for n in range(640):
            left, right = raw[n * 6:n * 6 + 3], raw[n * 6 + 3:n * 6 + 6]
            self.assertTrue(left[0] > 210 and max(left[1:]) < 35, (n, left))
            self.assertEqual(tuple(v > 170 for v in right), [(1, 1, 1), (0, 0, 1), (1, 1, 0), (1, 0, 0)][n // 160])
        with self.assertRaisesRegex(ValueError, "目录已存在"):
            compare.timeline(self.root, plan, self.ffmpeg, out)

    def test_keeps_first_frame_original_size_and_order_with_no_audio(self):
        self.video("30000/1001", sound=True)
        digest = assemble.sha256(self.original)
        result = prepare.prepare(self.ffmpeg, self.original, self.target, digest)
        self.assertEqual(result["sourceSha256"], digest)
        self.assertEqual(assemble.sha256(self.original), digest)
        self.assertEqual(assemble.sha256(self.target), result["sha256"])
        self.assertEqual(result["video"]["frames"], 80)
        self.assertEqual(result["video"]["fps"], 16)
        self.assertEqual((result["video"]["width"], result["video"]["height"]), (480, 832))
        self.assertTrue(result["motion"]["passed"])
        self.assertFalse(result["visualReviewPerformed"])
        self.assertTrue(result["comparison"]["nearlyIdentical"])
        indices = result["sourceFrameIndices"]
        self.assertEqual(indices[0], 0)
        self.assertEqual(indices, sorted(set(indices)))
        self.assertEqual(len(indices), 80)
        self.assertTrue(all(t <= i / 16 and i / 16 - t < .035 for i, t in enumerate(result["sourceFrameSeconds"])))
        self.assertEqual(json.loads(self.target.with_suffix(".conversion.json").read_bytes()), result)
        entry = prepare.source_entry(self.target, result, 3)
        verified = prepare.verify_copy(self.ffmpeg, entry)
        self.assertEqual(verified["sourceSha256"], digest)
        self.assertEqual(verified["comparedFrames"], 80)
        _, info = assemble.run(self.ffmpeg, ["-i", self.target, "-f", "null", "-"])
        self.assertNotIn("Audio:", info)
        with self.assertRaisesRegex(ValueError, "overwrite"):
            prepare.prepare(self.ffmpeg, self.original, self.target)

    def test_conversion_chain_rechecks_download_and_selected_frames(self):
        self.video(24)
        receipt = prepare.prepare(self.ffmpeg, self.original, self.target)
        entry = prepare.source_entry(self.target, receipt, 3)
        with self.assertRaisesRegex(ValueError, "SHA256"):
            prepare.verify_copy(self.ffmpeg, {**entry, "download": {**entry["download"], "sha256": "f" * 64}})
        path = self.target.with_suffix(".conversion.json")
        receipt["sourceFrameIndices"][4] = receipt["sourceFrameIndices"][3]
        save(path, receipt)
        with self.assertRaisesRegex(ValueError, "SHA256"):
            prepare.verify_copy(self.ffmpeg, entry)
        altered = prepare.source_entry(self.target, receipt, 3)
        with self.assertRaisesRegex(ValueError, "selection"):
            prepare.verify_copy(self.ffmpeg, altered)
        self.assertTrue(self.original.exists())
        self.assertEqual(assemble.sha256(self.target), entry["sha256"])

    def test_short_video_with_long_audio_cannot_be_padded(self):
        self.video(30, 4.95, sound=True)
        self.assertEqual(assemble.probe_video(self.ffmpeg, self.original)["seconds"], 6)
        with self.assertRaisesRegex(ValueError, "Five full seconds"):
            prepare.prepare(self.ffmpeg, self.original, self.target)
        self.assertFalse(self.target.exists())

    def test_unchanged_source_and_no_low_fps_upsampling(self):
        self.video(12)
        with self.assertRaisesRegex(ValueError, "SHA256"):
            prepare.prepare(self.ffmpeg, self.original, self.target, "a" * 64)
        with self.assertRaisesRegex(ValueError, "higher-rate"):
            prepare.prepare(self.ffmpeg, self.original, self.target)
        self.assertEqual(list(self.root.iterdir()), [self.original])

    def test_rejects_static_output_and_cleans_staging(self):
        self.video(24, freeze=True)
        with self.assertRaisesRegex(ValueError, "motion checks"):
            prepare.prepare(self.ffmpeg, self.original, self.target)
        self.assertEqual(list(self.root.iterdir()), [self.original])

    def test_no_clobber_when_another_copy_appears_while_encoding(self):
        stage, report = self.root / "staged", self.root / "original-report"
        stage.write_text("fresh")
        report.write_text("new report")
        conflict = self.root / "kept.json"
        conflict.write_text("earlier record")
        with self.assertRaises(FileExistsError):
            assemble.publish_files([(stage, self.target), (report, conflict)])
        self.assertFalse(self.target.exists())
        self.assertEqual(conflict.read_text(), "earlier record")

    def test_rejects_duplicate_frames_in_encoder_log(self):
        log = self.root / "frames.txt"
        log.write_text("\n".join(f"{(i if i != 42 else 41) * 2} {i * 2} 1/32 {i} 1/16" for i in range(80)))
        with self.assertRaisesRegex(ValueError, "duplicated"):
            prepare.selection(log, {"frames": 160, "fps": 32})


if __name__ == "__main__":
    unittest.main()
