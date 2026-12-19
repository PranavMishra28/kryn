"""Replay one public Terminal-Bench development arm through the calibration runner."""

import argparse
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tomllib
import uuid

from research.local_campaign import ROOT, TASKS_COMMIT, controlled_env, source_commit


def subset():
    rows = (ROOT / "research/history/harbor_subset.jsonl").read_text().splitlines()
    return {(row["task_id"], row["arm"]): row for row in map(json.loads, rows)}


def prepare_task(source, task, image, output):
    # Use committed files, never the contributor's local task edits.
    archive = subprocess.check_output(["git", "-C", source, "archive", TASKS_COMMIT, task],
                                      timeout=60)
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        tar.extractall(output, filter="data")
    path = output / task / "task.toml"
    original = path.read_text()
    tag = tomllib.loads(original)["environment"]["docker_image"]
    if original.count(tag) != 1 or tag.rsplit(":", 1)[0] != image.split("@")[0]:
        raise RuntimeError("Cannot pin the historical task image unambiguously")
    path.write_text(original.replace(tag, image))
    return path.parent


def receipt(trial, pin, status):
    summary = trial / "host-guard/summary.json"
    report = json.loads(summary.read_text()) if summary.exists() else {}
    trajectory = trial / "agent/trajectory.json"
    tokens = None
    try:
        metrics = json.loads(trajectory.read_text()).get("final_metrics")
    except (FileNotFoundError, json.JSONDecodeError):
        # A stopped arm may have only a partial trajectory. Keep its guard evidence.
        metrics = None
    if metrics:
        tokens = {key: metrics.get(key) for key in (
            "total_prompt_tokens", "total_cached_tokens", "total_completion_tokens", "total_steps")}
    return {
        **{key: pin[key] for key in ("task_id", "arm", "harbor_commit", "image_digest")},
        "tasks_commit": TASKS_COMMIT,
        "official_reward": report.get("reward"), "tokens": tokens,
        "agent_wall_seconds": report.get("agent_wall_elapsed_seconds"),
        "warning_pressure": (report.get("resources") or {}).get("warning_or_critical_observed"),
        "runner_exit": status,
        **{key: report.get(key) for key in (
            "inference_requests", "agent_wall_limit_seconds", "guard_preflight_passed",
            "guard_cancelled", "guard_reason", "wall_stopped", "disk_stopped",
            "runtime_idle", "strict_accepted", "exception")},
    }


def main(argv=None):
    pins = subset()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("task", choices=sorted({task for task, arm in pins}))
    parser.add_argument("arm", choices=("kryn", "native"))
    parser.add_argument("--harbor", required=True, type=Path)
    parser.add_argument("--tasks", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path, help="fresh private run directory")
    args = parser.parse_args(argv)
    pin = pins[args.task, args.arm]
    harbor = args.harbor.resolve()
    source = args.tasks.resolve()
    output = args.output.absolute()
    if source_commit(harbor) != pin["harbor_commit"]:
        parser.error("Harbor commit differs from the published subset")
    if source_commit(source) != TASKS_COMMIT:
        parser.error("Terminal-Bench commit differs from the published subset")
    if not (harbor / "src/harbor/__init__.py").is_file() or subprocess.check_output(
            ["git", "-C", harbor, "status", "--porcelain", "--", "src/harbor"]):
        parser.error("Expected a clean Harbor src/harbor checkout")
    output.mkdir(mode=0o700, parents=True)
    task = prepare_task(source, args.task, pin["image_digest"], output)
    env = controlled_env()
    env["PYTHONPATH"] = os.pathsep.join((str(ROOT), str(harbor / "src")))
    name = f"{args.task}-{args.arm}-{uuid.uuid4().hex[:8]}"
    command = [sys.executable, "-B", str(ROOT / "research/run_harbor_calibration.py"),
               str(task), str(output / "trials"), name, "--arm", args.arm]
    with (output / "runner.log").open("w") as log:
        status = subprocess.run(command, env=env, stdout=log, stderr=subprocess.STDOUT).returncode
    result = receipt(output / "trials" / name, pin, status)
    (output / "receipt.json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result))
    return status


if __name__ == "__main__":
    raise SystemExit(main())
