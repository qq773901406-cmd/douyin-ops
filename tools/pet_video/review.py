"""Build a portable offline review from the active local Jimeng workflow.

This command reads local evidence only. It cannot submit a generation, mark
shots complete, create a quality approval or interact with the publish queue.
"""
import argparse
import base64
from bisect import bisect_left
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

if __package__:
    from . import assemble, quality, prepare
else:
    import assemble
    import quality
    import prepare


PROJECT = Path(__file__).resolve().parents[2]
DEFAULT_INDEX = PROJECT / "runtime" / "jimeng-workflow" / "index.json"
TEMPLATE = Path(__file__).with_name("review.html")
MAX_CLIP_BYTES = 24 * 1024 * 1024
PROTECTED = {"uncertain", "submitted", "queued", "running", "submitting"}
COMPLETED = {"completed", "succeeded", "downloaded"}
FAILED = {"failed", "generation-failed", "moderation-failed", "rejected"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def local(root, path, *, exists=True):
    require(isinstance(path, (str, Path)) and path and not str(path).startswith(("//", "\\\\")),
            "需要本次运行的本地路径")
    candidate = Path(path)
    require(candidate.is_absolute() and candidate.is_relative_to(root), "文件不在本次运行目录内")
    actual = candidate.resolve(strict=exists)
    require(actual.is_relative_to(root) and actual != root, "文件超出本机运行目录")
    return actual


def read_record(root, path, expected_hash=None):
    file = local(root, path)
    require(file.is_file() and file.suffix.lower() == ".json" and file.stat().st_size <= 4 * 1024 * 1024, "记录文件格式或大小异常")
    raw = file.read_bytes()
    if expected_hash is not None:
        require(hashlib.sha256(raw).hexdigest() == expected_hash, "点击证据的文件校验值不匹配")
    value = json.loads(raw.decode("utf-8-sig"))
    require(isinstance(value, dict), "记录格式无效")
    return value


def load_run(index):
    index = index.absolute()
    require(index.name == "index.json" and index.parent.name == "jimeng-workflow", "请指定本机即梦恢复索引")
    root = index.parents[1].resolve(strict=True)
    idx = read_record(root, index)
    run = idx["activeRunId"]
    require(isinstance(run, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,120}", run), "缺少有效运行编号")
    handbook = local(root, idx["runbook"])
    require(handbook.name == "RUNBOOK.md" and run in handbook.read_text(encoding="utf-8-sig"), "运行手册与索引不匹配")
    trial = handbook.parent
    recipe, policy, state, manifest = (read_record(trial, idx[key]) for key in
                                        ("recipe", "policy", "state", "publicationManifest"))
    require(all(item["originalRunId"] == run for item in (recipe, policy, manifest))
            and all(item.get("originalRunId", run) == run for item in (state, state.get("lastManualCheck") or {})),
            "索引、配方、策略、进度或发布清单属于不同运行")
    require(idx["policyVersion"] == policy["version"] == state["continuationPolicyVersion"]
            and idx["automationId"] == policy["automationId"] == state["automationId"]
            and local(trial, state["continuationPolicyPath"]) == local(trial, idx["policy"]), "续做策略与进度不匹配")
    require(all(local(trial, item["publicationManifest"]) == local(trial, idx["publicationManifest"])
                for item in (recipe, state)), "发布清单路径不匹配")
    rule = policy["idempotency"]
    require(policy["provider"] == "jimeng-web" and policy["credits"]["source"] == "free-gifts-only"
            and policy["credits"]["purchaseAllowed"] is False and policy["maxOwnBrowserWindows"] == 1
            and policy["generateAdditionalVideos"] is False and rule["persistUniqueIntentBeforeClick"] is True
            and rule["compareInputHashAndPromptBeforeSubmission"] is True and rule["downloadOrAssemblyFailureDoesNotRegenerate"] is True
            and PROTECTED - {"submitting"} <= set(rule["neverResubmitStatuses"]), "当前策略不符合免费网页流程或重复提交保护")
    assembly = read_record(root, recipe["assemblyInput"])
    require(assembly["fit"] == "contain" and assembly["duration"] == 20 and len(assembly["clips"]) == 4,
            "合成配置应为保留完整画面的四镜 20 秒视频")
    require(len(recipe["firstFrames"]) == len(manifest["sources"]) == len(recipe["originalPlan"]["shots"]) == 4
            and [source["shot"] for source in manifest["sources"]] == [1, 2, 3, 4], "四个镜头的次序或数量不匹配")
    require(all(local(root, source["path"], exists=False) == local(root, clip, exists=False)
                for source, clip in zip(manifest["sources"], assembly["clips"]))
            and local(root, manifest["asset"], exists=False) == local(root, assembly["output"], exists=False),
            "合成配置与清单素材不匹配")
    require(len(recipe["completedOriginalShots"]) == 2 and [row["shot"] for row in recipe["jimengShots"]] == [3, 4],
            "需要原始两镜和即梦两镜的配方")
    for number, source in enumerate(recipe["completedOriginalShots"], 1):
        planned = manifest["sources"][number - 1]
        require(not has_conversion(planned) and source["shot"] == number
                and local(root, source["path"], exists=False) == local(root, planned["path"], exists=False)
                and source["sha256"] == planned["sha256"], "已完成镜头与清单不匹配")
    for row in recipe["jimengShots"]:
        number = row["shot"]
        intent = read_record(trial, trial / ("shot-3-fast-intent.json" if number == 3 else "shot-4-intent.json"))
        first = recipe["firstFrames"][number - 1]
        progress = state[f"shot{number}"]
        require(row["originalRunId"] == run and progress["shot"] == number
                and row["model"] == policy["model"] == progress["model"] and row["provider"] == policy["provider"]
                and row["durationSeconds"] == policy["durationPerShotSeconds"] == 5
                and row["aspectRatio"] == policy["aspectRatio"] and row["resolution"] == policy["resolution"]
                and row["mode"] == "首尾帧" and row["quantity"] == 1 and row["prompt"].strip()
                and all(row[key] == intent[key] for key in ("originalRunId", "shot", "model", "provider", "mode",
                      "inputSha256", "prompt", "durationSeconds", "aspectRatio", "resolution", "quantity"))
                and row["inputSha256"] == first["sha256"]
                and local(root, intent["input"]) == local(root, row["input"]) == local(root, first["path"]),
                f"镜头 {number} 的意图、首帧或提示词不匹配")
        receipt = validate_receipt(root, row, progress)
        progress["reviewStatus"] = recorded_status(root, progress, receipt)
        source = manifest["sources"][number - 1]
        if source.get("sha256") and not matches_download(source, progress, receipt):
            progress["reviewStatus"] = "uncertain"
    return root, recipe, state, manifest


def validate_receipt(root, plan, progress):
    receipt_path = progress.get("latestRetryReceipt") or progress.get("lastContinuationResult")
    if not receipt_path:
        return None
    receipt = read_record(root, receipt_path)
    retry = bool(progress.get("latestRetryReceipt"))
    key = "authorizationId" if retry else "intentId"
    intent = read_record(root, receipt["intentPath"] if retry else progress["lastContinuationIntent"])
    require(intent["originalRunId"] == receipt["originalRunId"] == plan["originalRunId"]
            and intent["shot"] == plan["shot"] == receipt.get("shot", plan["shot"])
            and intent[key] and intent[key] == receipt[key] and intent["prompt"] == plan["prompt"]
            and intent["model"] == plan["model"]
            and (intent.get("inputSha256") or intent.get("firstFrameSha256")) == plan["inputSha256"],
            "当前镜头的提交意图或回执不匹配")
    for fields in (intent, intent.get("parameters", {})):
        require(all(fields.get(key, plan[key]) == plan[key] for key in
                    ("model", "provider", "mode", "durationSeconds", "aspectRatio", "resolution", "quantity", "prompt"))
                and all(fields.get(key, plan["inputSha256"]) == plan["inputSha256"] for key in
                        ("inputSha256", "firstFrameSha256")), "提交参数已改变")
    if retry and progress.get("oneTimeRetryAuthorization"):
        auth = progress["oneTimeRetryAuthorization"]
        require(auth["id"] == receipt[key] and local(root, auth["exclusiveIntentPath"]) == local(root, receipt["intentPath"]),
                "本次重试与单次授权记录不匹配")
    return receipt


def evidence_time(value):
    require(isinstance(value, str) and re.fullmatch(
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}[T ](?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9](?:\.[0-9]{1,9})?)?"
        r"(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])", value), "凭据中缺少带时区的有效时间")
    point = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return point.replace(microsecond=point.microsecond // 1000 * 1000)


def same_attempt(receipt, intent, page, user, credits, progress):
    when = evidence_time
    start, end = when(intent["createdAt"]), when(receipt["observedAt"])
    return (all(isinstance(value, str) and value.strip() for value in
                (receipt["runId"], receipt["intentId"], intent["session"]))
            and (type(intent["tabId"]) is int and intent["tabId"] > 0 or
                 isinstance(intent["tabId"], str) and intent["tabId"].strip())
            and all(record["runId"] == receipt["runId"] and record["intentId"] == receipt["intentId"]
                    for record in (intent, page, user))
            and receipt.get("clickSource") in (None, "", "none") and not receipt.get("taskId")
            and (receipt.get("creditsSpent") is None or type(receipt["creditsSpent"]) is int and receipt["creditsSpent"] == 0)
            and intent.get("firstFrameOnly", True) is True and intent.get("priorShot4ConfirmedUnaccepted", True) is True
            and ("priorSubmissionCount" not in intent or type(intent["priorSubmissionCount"]) is int
                 and 0 <= intent["priorSubmissionCount"] <= 2**53-1 and type(progress["submissionCount"]) is int
                 and intent["priorSubmissionCount"] == progress["submissionCount"])
            and all(item.get("shot", receipt["shot"]) == receipt["shot"] for item in (page, user))
            and type(page["tabId"]) is type(intent["tabId"])
            and page["originalRunId"] == receipt["originalRunId"] and page["tabId"] == intent["tabId"]
            and page["session"] == user["claimedSession"] == intent["session"]
            and user["userClicked"] is False and user["manualHandoffOccurred"] is False
            and all(start <= when(at) <= end for at in (page["recordedAt"], user["at"], credits["at"]))
            and page["visibleQueueOrRunning"] is False and page[f"historyMatchesShot{receipt['shot']}"] is False)


def same_balance(receipt, intent, page, credits):
    gift, recharge, subscription = credits["gift"], credits["recharge"], credits["subscription"]
    total = gift + recharge + subscription
    groups = ((gift, intent["freeGiftCreditsBefore"], receipt["freeGiftCreditsBefore"], receipt["freeGiftCreditsAfter"]),
              (recharge, intent["rechargeCreditsBefore"], receipt["rechargeCredits"]),
              (subscription, intent["subscriptionCreditsBefore"], receipt["subscriptionCredits"]),
              (total, page["visibleBalance"], credits["detectedTotal"], receipt["closingTotalCredits"]))
    return (receipt["freshCreditBreakdown"] is True and receipt["providerAccepted"] is False
            and type(intent["displayedCreditCost"]) is int and 0 <= intent["displayedCreditCost"] <= 2**53-1
            and intent["purchase"] is False and all(len(set(group)) == 1 and
            all(type(n) is int and 0 <= n <= 2**53-1 for n in group) for group in groups))


def no_click(reply, intent):
    data = reply["data"]
    for item in (reply, data):
        if (any(item.get(key) for key in ("truncated", "partial", "has_more", "next_cursor", "incomplete"))
                or item.get("complete") is False):
            return False
    return (type(reply["exit_code"]) is int and 0 < reply["exit_code"] <= 2**53-1
            and reply.get("ok") is not True and reply.get("success") is not True
            and data["effect_state"] == "none" and data.get("clicked") is not True
            and data.get("session_id", intent["session"]) == intent["session"]
            and type(data["tab_id"]) is type(intent["tabId"]) and data["tab_id"] == intent["tabId"])


def no_click_evidence(root, receipt, progress):
    # Keep the offline review and the workbench on the same evidence contract.
    # An old locator's "none" cannot clear another attempt on the same shot.
    evidence = receipt["evidenceHashes"]
    locators = [key for key in evidence if key.endswith("Locator")]
    if (not 1 <= len(evidence) <= 20 or not isinstance(receipt["evidence"], list)
            or len(evidence) != len(receipt["evidence"]) or len(set(receipt["evidence"])) != len(evidence)
            or len({entry["path"] for entry in evidence.values()}) != len(evidence)
            or type(receipt["locatorCommands"]) is not int or len(locators) != receipt["locatorCommands"]):
        return False
    records = {}
    for key, entry in evidence.items():
        if not entry.get("sha256") or entry["path"] not in receipt["evidence"]:
            return False
        if key.endswith("Screen"):
            file = local(root, entry["path"])
            if not 0 < file.stat().st_size <= 16 * 1024 * 1024 or assemble.sha256(file) != entry["sha256"]:
                return False
        else:
            records[key] = read_record(root, entry["path"], entry["sha256"])
    intent, page = records["intent"], records["pageEvidence"]
    if (intent != read_record(root, progress["lastContinuationIntent"])
            or not same_attempt(receipt, intent, page, records["userDecisionEvidence"], records["creditEvidence"], progress)
            or not same_balance(receipt, intent, page, records["creditEvidence"])):
        return False
    if "sessionStop" in records:
        stop = records["sessionStop"]
        if not (stop["session_id"] == intent["session"] and stop["closed"] is True and isinstance(stop["stopped"], list)
                and intent["session"] in stop["stopped"]
                and evidence_time(intent["createdAt"]) <= evidence_time(stop["checkedAt"]) <= evidence_time(receipt["observedAt"])):
            return False
    if "preflight" in records:
        before = records["preflight"]
        if (any(before[field] != intent[field] for field in ("runId", "originalRunId", "shot", "session", "prompt"))
                or before["tab"] != intent["tabId"] or before["quote"] != intent["displayedCreditCost"]):
            return False
    raw = records["rawResult"]
    reply = json.loads(raw["output"].removeprefix("\ufeff"))
    return (type(raw["exit"]) is int and raw["exit"] > 0 and raw["exit"] == reply["exit_code"]
            and reply == records["firstLocator"]
            and all(no_click(records[key], intent) for key in locators))


def recorded_status(root, progress, receipt):
    status = progress.get("status", "unknown")
    has_receipt = receipt is not None
    receipt = receipt or {}
    if progress.get("pendingIntent") or any(value in {"uncertain", "submitting"}
                                            for value in (status, receipt.get("status"))):
        return "uncertain"
    if status in PROTECTED:
        return status
    if receipt.get("status") in PROTECTED:
        return receipt["status"]
    if status == "not-dispatched":
        if (receipt.get("status") == status and receipt.get("accepted") is False and
                all(type(receipt.get(key)) is int and receipt[key] == 0
                    for key in ("submissionAttemptsThisCheck", "freeGiftCreditsCharged"))):
            try:
                if no_click_evidence(root, receipt, progress):
                    return status
            except (OSError, ValueError, KeyError, AttributeError, TypeError, OverflowError):
                pass
        return "uncertain"
    # Acceptance is the outcome of dispatch only. A later, matching positive
    # result is needed before a local file can count as a retrieved clip.
    if any(value in FAILED for value in (status, receipt.get("status"))):
        return "failed"
    if status in COMPLETED:
        if has_receipt and (receipt.get("status") not in COMPLETED or any(
                receipt.get(key) is False for key in ("accepted", "providerAccepted", "outputRetrieved"))):
            return "uncertain"
        if not has_receipt and (progress.get("lastContinuationIntent") or progress.get("oneTimeRetryAuthorization")):
            return "uncertain"
        return "completed"
    if receipt.get("providerAccepted") is True or receipt.get("accepted") is True:
        return "submitted"
    return status


def has_conversion(source):
    return "download" in source or "conversionReport" in source


def matches_download(source, progress, receipt):
    """A recorded hash refers to the provider download, before frame reduction."""
    converted = has_conversion(source)
    original = source.get("download") if converted else source
    if not isinstance(original, dict) or not original.get("sha256") or not original.get("path"):
        return False
    claims = []
    for record in (progress, receipt or {}):
        claims.extend(record.get(key) for key in ("outputSha256", "downloadSha256"))
        for key in ("output", "download"):
            detail = record.get(key)
            if isinstance(detail, dict):
                claims.append(detail.get("sha256"))
                path = detail.get("path")
                if path is not None and (not isinstance(path, str) or Path(path) != Path(original["path"])):
                    return False
    hashes = [digest for digest in claims if digest is not None]
    return (not converted or bool(hashes)) and all(digest == original["sha256"] for digest in hashes)


def inspect_conversion(root, ffmpeg, source):
    download, proof = source["download"], source["conversionReport"]
    verified_file(root, download, {".mov", ".mp4", ".webm"})
    verified_file(root, proof, {".json"})
    return prepare.verify_copy(ffmpeg, source)


def download_confirmed(progress):
    return progress.get("outputRetrieved") is True and progress.get("reviewStatus") == "completed"


def image_url(data):
    return "data:image/jpeg;base64," + base64.b64encode(data).decode("ascii")


def thumbnails(ffmpeg, source, indices, *, still=False):
    # Decode by frame number. Never use the muxer's duration as a seek target.
    selected = "+".join(f"eq(n\\,{i})" for i in indices)
    vf = f"select={selected},scale=320:568:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1"
    with tempfile.TemporaryDirectory(prefix="shot-frames-") as temp:
        assemble.run(ffmpeg, ["-v", "error", "-xerror", "-n", *assemble.media_input(source, still=still), "-map", "0:v:0", "-an", "-vf", vf,
                              "-frames:v", len(indices), "-fps_mode", "passthrough", "-q:v", 3, "-start_number", 0,
                              Path(temp) / "%03d.jpg"])
        return [image_url((Path(temp) / f"{i:03d}.jpg").read_bytes()) for i in range(len(indices))]


def verified_file(root, source, extensions):
    path = local(root, source["path"])
    require(path.is_file() and path.suffix.lower() in extensions and 0 < path.stat().st_size <= 256 * 1024 * 1024,
            "素材文件类型或大小异常")
    require(re.fullmatch("[a-f0-9]{64}", source.get("sha256") or "") and assemble.sha256(path) == source["sha256"],
            "素材与记录中的 SHA256 不符")
    return path


def inspect_clip(ffmpeg, path):
    meta = assemble.probe_video(ffmpeg, path)
    assemble.require_shot_video(meta, "Shot")
    sampled = assemble.samples(ffmpeg, path, fit="contain")
    motion = quality.motion(sampled)
    indices = [0, 16, 32, 48, 64, 79]
    photos = thumbnails(ffmpeg, path, indices)
    return {"video": meta, "motion": motion, "stills": photos, "frameNumbers": indices}, sampled


def clip_url(path):
    if path.stat().st_size > MAX_CLIP_BYTES:
        return None
    return "data:video/mp4;base64," + base64.b64encode(path.read_bytes()).decode("ascii")


def report(index, ffmpeg):
    root, recipe, state, manifest = load_run(index)
    manual = state.get("lastManualCheck") or {}
    paused = manual.get("fiveHourAutomation") == "PAUSED" or manual.get("status") == "ended-at-user-request"
    frames, samples, rows = {}, {}, []
    for number, source in enumerate(manifest["sources"], 1):
        first = recipe["firstFrames"][number - 1]
        image = verified_file(root, first, {".jpg", ".jpeg", ".png", ".webp"})
        frames[number] = assemble.samples(ffmpeg, image, fit="contain", frames=1, still=True)[0]
        remote = state.get(f"shot{number}", {})
        status = remote.get("reviewStatus", "original" if number <= 2 else "unknown")
        row = {"shot": number, "status": status,
               "queryOnly": number <= 2 or status != "not-dispatched" or remote.get("resubmitAllowed") is False,
               "firstFrame": thumbnails(ffmpeg, image, [0], still=True)[0], "frameHash": first["sha256"],
               "lastObservedAt": remote.get("lastObservedAt"), "model": remote.get("model") or "Wan",
               "prompt": (recipe["originalPlan"]["shots"][number - 1] if number <= 2
                          else recipe["jimengShots"][number - 3])["prompt"]}
        require(assemble.sha256(image) == first["sha256"], f"镜头 {number} 的首帧在检查中已更改")
        rows.append(row)
        path = local(root, source["path"], exists=False)
        if not path.exists():
            row["availability"] = "missing"
            continue
        if not source.get("sha256") or (number > 2 and not download_confirmed(remote)):
            row["availability"] = "unverified"
            continue
        try:
            path = verified_file(root, source, {".mp4"})
            if has_conversion(source):
                row["conversion"] = inspect_conversion(root, ffmpeg, source)
            clip, sampled = inspect_clip(ffmpeg, path)
            video = clip_url(path)
            require(assemble.sha256(path) == source["sha256"], "审片期间素材发生变化")
        except (ValueError, OSError, KeyError, TypeError, AttributeError, subprocess.TimeoutExpired):
            row["availability"] = "invalid"
            continue
        samples[number] = sampled
        row.update(clip, availability="available", sha256=source["sha256"], clip=video)
    duplicates = []
    for n, current in samples.items():
        for k, earlier in samples.items():
            if k < n and quality.compare(earlier, current)["nearlyIdentical"]:
                duplicates.append([k, n])
        distances = {key: quality.frame_difference(current[0], reference) for key, reference in frames.items()}
        closest = min(distances, key=distances.get)
        rows[n - 1]["frameMatch"] = {"nearest": closest, "ownDistance": round(distances[n], 2),
                                    "closestDistance": round(distances[closest], 2)}
    require((root, recipe, state, manifest) == load_run(index), "核查过程中运行资料发生变化，请重新审片")
    return {"version": 1, "runId": recipe["originalRunId"], "title": recipe["title"],
            "checkedAt": datetime.now(timezone.utc).isoformat(), "stateUpdatedAt": state["updatedAt"],
            "shots": rows, "nearDuplicatePairs": duplicates, "available": len(samples),
            "technicalReady": len(samples) == 4 and not duplicates and all(row["motion"]["passed"] for row in rows),
            "pausedInRecord": paused, "visualReviewPerformed": False, "remoteChecked": False}


def attach_notes(data, path, root):
    """Attach time-coded observations only when the inspected bytes still match."""
    notes = read_record(root, path)
    require(notes.get("kind") == "review-notes" and notes["runId"] == data["runId"]
            and isinstance(notes["entries"], list) and len(notes["entries"]) == len(data["shots"]), "审片笔记与本次运行不符")
    for row, entry in zip(data["shots"], notes["entries"]):
        require(isinstance(entry, dict) and type(entry["shot"]) is int and entry["shot"] == row["shot"] and entry["firstFrameSha256"] == row["frameHash"]
                and entry["clipSha256"] == row.get("sha256"), "笔记对应的首帧或片段发生了变化")
        require(isinstance(entry["notes"], str) and len(entry["notes"]) <= 2500, "审片备注格式或长度不符")
        row["notes"] = entry["notes"]
        markers = entry.get("markers", [])
        require(isinstance(markers, list) and len(markers) <= 20, "每镜最多记录 20 个时间点")
        for mark in markers:
            require("stills" in row and isinstance(mark, dict) and type(mark["frame"]) is int and 0 <= mark["frame"] < quality.SHOT_FRAMES
                    and isinstance(mark["label"], str) and mark["label"].strip() and len(mark["label"]) <= 80, "笔记时间点格式或帧号不符")
        row["markers"] = [{"frame": point["frame"], "label": point["label"]} for point in markers]


def action_window(timeline, reference, frame):
    """Pair +/- half a second by presentation time, never by nominal rate."""
    if frame is None:
        return []
    pairs = []
    for offset in range(-8, 9, 2):
        position = frame + offset
        target = timeline[reference] + offset / quality.FPS
        if not 0 <= position < quality.SHOT_FRAMES or target < 0 or target > timeline[-1]:
            continue
        at = bisect_left(timeline, target)
        # Use the earlier image for equal distances within the decoded
        # microsecond precision. A tie should not anticipate the next pose.
        if at and target - timeline[at - 1] <= timeline[at] - target + .000001:
            at -= 1
        # Omit gaps in screen recordings rather than repeating the same
        # still or implying correspondence outside the recorded interval.
        if abs(timeline[at] - target) <= .06:
            pairs.append({"refFrame": at, "refSeconds": timeline[at], "localFrame": position})
    return pairs


def attach_comparisons(data, path, root, ffmpeg, index):
    """Bind explicit visual references to this run, without copying their audio."""
    plan = read_record(root, path)
    require(plan.get("kind") == "visual-comparison" and plan["runId"] == data["runId"], "对照记录与运行编号不符")
    source = verified_file(root, plan["reference"], {".mp4", ".mov", ".webm"})
    entries = plan["entries"]
    require(isinstance(entries, list) and 0 < len(entries) <= 16, "请提供一至十六个对照时间点")
    _, _, _, manifest = load_run(index)
    require(manifest["originalRunId"] == data["runId"], "对照记录与当前清单不符")
    groups = {}
    for entry in entries:
        require(isinstance(entry, dict) and type(entry["shot"]) is int and 1 <= entry["shot"] <= 4, "对照镜头编号错误")
        row = data["shots"][entry["shot"] - 1]
        require(entry["firstFrameSha256"] == row["frameHash"] and entry["clipSha256"] == row.get("sha256"),
                "对照记录绑定的首帧或源片不同")
        require(type(entry["referenceFrame"]) is int and entry["referenceFrame"] >= 0, "参考帧号错误")
        require(all(isinstance(entry[key], str) and entry[key].strip() and len(entry[key]) <= limit for key, limit in
                    [("label", 40), ("observation", 500), ("nextTake", 500)]), "对照说明缺失或过长")
        frame = entry["clipFrame"]
        if "stills" in row:
            require(type(frame) is int and 0 <= frame < quality.SHOT_FRAMES, "片段帧号不在剪辑范围内")
            groups.setdefault(row["shot"], set()).add(frame)
        else:
            require(frame is None, "未核实原片时只能对照计划首帧")
    indices = sorted({entry["referenceFrame"] for entry in entries})
    meta = assemble.probe_video(ffmpeg, source, selected=indices, timeline=True)
    timeline = meta["timing"].pop("timelineSeconds")
    require(all(a < b for a, b in zip(timeline, timeline[1:])), "录屏的显示时间顺序异常，无法对齐")
    times = dict(zip(indices, meta["timing"]["selectedSeconds"]))
    windows = [action_window(timeline, e["referenceFrame"], e["clipFrame"]) for e in entries]
    all_refs = set(indices)
    for entry, pairs in zip(entries, windows):
        for pair in pairs:
            all_refs.add(pair["refFrame"])
            groups[entry["shot"]].add(pair["localFrame"])
    ordered_refs = sorted(all_refs)
    images = dict(zip(ordered_refs, thumbnails(ffmpeg, source, ordered_refs)))
    require(assemble.sha256(source) == plan["reference"]["sha256"], "对照期间参考文件发生变化")
    actual = {}
    for shot, numbers in groups.items():
        source_info = manifest["sources"][shot - 1]
        require(data["shots"][shot - 1]["sha256"] == source_info["sha256"], "对照期间片段记录发生变化")
        clip = verified_file(root, source_info, {".mp4"})
        ordered = sorted(numbers)
        actual[shot] = dict(zip(ordered, thumbnails(ffmpeg, clip, ordered)))
        require(assemble.sha256(clip) == source_info["sha256"], "对照期间片段发生变化")
    for entry, pairs in zip(entries, windows):
        n, ref, frame = entry["shot"], entry["referenceFrame"], entry["clipFrame"]
        row = data["shots"][n - 1]
        sequence = [{**p, "refPhoto": images[p["refFrame"]], "localPhoto": actual[n][p["localFrame"]]}
                    for p in pairs if p["localFrame"] != frame]
        row.setdefault("comparisons", []).append({
            "label": entry["label"], "observation": entry["observation"], "nextTake": entry["nextTake"],
            "refFrame": ref, "refSeconds": times[ref], "localFrame": frame,
            "refPhoto": images[ref], "localPhoto": actual[n][frame] if frame is not None else None,
            "context": sequence})
    data["reference"] = {"sha256": plan["reference"]["sha256"], "video": meta, "visualOnly": True}


def write_review(data, target):
    summary = {**data, "shots": [{key: value for key, value in row.items()
                                   if key not in {"firstFrame", "stills", "clip"}} for row in data["shots"]]}
    for shot in summary["shots"]:
        if "comparisons" in shot:
            def metadata(entry):
                return {k: v for k, v in entry.items() if k not in {"refPhoto", "localPhoto", "context"}}
            shot["comparisons"] = [{**metadata(entry), "context": [metadata(frame) for frame in entry["context"]]}
                                   for entry in shot["comparisons"]]
    template = TEMPLATE.read_text(encoding="utf-8")
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    require(template.count("__REVIEW_DATA__") == 1, "审片模板缺失数据插槽")
    target.mkdir(parents=True, exist_ok=False)
    (target / "diagnostics.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    (target / "index.html").write_text(template.replace("__REVIEW_DATA__", payload), encoding="utf-8")
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--index", type=Path, default=DEFAULT_INDEX)
    parser.add_argument("--out", type=Path, required=True, help="New directory inside the indexed runtime")
    parser.add_argument("--notes", type=Path, help="Optional local notes matched by run ID and media hashes")
    parser.add_argument("--comparison", type=Path, help="Optional shot-by-shot reference frames and observations")
    parser.add_argument("--ffmpeg", type=Path)
    args = parser.parse_args()
    ffmpeg = args.ffmpeg
    if ffmpeg is None:
        import imageio_ffmpeg
        ffmpeg = Path(imageio_ffmpeg.get_ffmpeg_exe())
    require(ffmpeg.is_file(), "未找到 FFmpeg")
    root = args.index.absolute().parents[1].resolve()
    target = local(root, args.out.absolute(), exists=False)
    require(not target.exists(), "输出目录已存在，请保留原有审片记录并指定新目录")
    data = report(args.index, ffmpeg)
    if args.notes:
        attach_notes(data, args.notes.absolute(), root)
    if args.comparison:
        attach_comparisons(data, args.comparison.absolute(), root, ffmpeg, args.index)
    write_review(data, target)
    print(json.dumps({"review": str(target / "index.html"), "localClips": data["available"],
                      "technicalReady": data["technicalReady"], "remoteChecked": False}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (KeyError, IndexError, TypeError, ValueError, OSError, subprocess.TimeoutExpired) as error:
        sys.exit(f"审片未完成，未改动生成和发布记录。{error}")
