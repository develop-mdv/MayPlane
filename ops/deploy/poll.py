"""One outbound poll for the official MayPlane host. No GitHub token or listener."""

import json
from pathlib import Path
import re
import subprocess
import sys

API = "https://api.github.com/repos/develop-mdv/MayPlane"
REPOSITORY_ID = 1444180711
WORKFLOW_ID = 405698394
RUNS = f"/actions/workflows/{WORKFLOW_ID}/runs?branch=main&event=push&per_page=1"
STATE = Path("/var/lib/mayplane-deploy-poll")
INSTALLER = "/opt/mayplane/panel/current/scripts/install.sh"


def github(path):
    # No user config, credentials, redirects or URLs supplied by a workflow.
    data = subprocess.check_output([
        "/usr/bin/curl", "-qfsS", "--proto", "=https", "--connect-timeout", "8",
        "--max-time", "20", "--max-filesize", "2097152", "--retry", "1",
        "-H", "Cache-Control: no-cache", "-H", "Accept: application/vnd.github+json",
        API + path,
    ], timeout=50)
    return json.loads(data)


def eligible(run):
    return (
        run.get("status") == "in_progress" and run.get("conclusion") is None
        and run.get("event") == "push" and run.get("head_branch") == "main"
        and run.get("workflow_id") == WORKFLOW_ID
        and run.get("path") == ".github/workflows/ci.yml"
        and run.get("repository", {}).get("id") == REPOSITORY_ID
        and run.get("head_repository", {}).get("id") == REPOSITORY_ID
        and re.fullmatch("[0-9a-f]{40}", run.get("head_sha", ""))
        and all(type(run.get(k)) is int and run[k] > 0 for k in ("id", "run_attempt"))
    )


def authorized(run, jobs):
    # On a re-run of failed jobs the passing check can belong to an earlier
    # attempt. Only the current attempt may open the production gate.
    if any(job.get("run_id") != run["id"] or job.get("head_sha") != run["head_sha"]
           or job.get("head_branch") != "main" for job in jobs):
        return False
    checks = [job for job in jobs if job.get("name") == "check"]
    deploys = [job for job in jobs if job.get("name") == "Deploy MayPlane"]
    if len(checks) != 1 or len(deploys) != 1:
        return False
    check, deploy = checks[0], deploys[0]
    return (
        check.get("status") == "completed" and check.get("conclusion") == "success"
        and 0 < check.get("run_attempt", 0) <= run["run_attempt"]
        and deploy.get("run_attempt") == run["run_attempt"]
        and deploy.get("status") == "in_progress" and deploy.get("conclusion") is None
        and any(step.get("name") == "Wait for MayPlane host"
                and step.get("status") == "in_progress" for step in deploy.get("steps", []))
    )


def running(sha):
    try:
        headers = subprocess.check_output([
            "/usr/bin/curl", "-qfsS", "--noproxy", "*", "--max-time", "10",
            "-D", "-", "-o", "/dev/null", "-H", "X-MayPlane-Expected-Revision: " + sha,
            "http://127.0.0.1:8788/healthz",
        ], text=True, timeout=12)
        return "x-mayplane-revision-match: true" in headers.lower().splitlines()
    except subprocess.SubprocessError:
        return False


def poll(state=STATE, dry_run=False):
    runs = github(RUNS)["workflow_runs"]
    if not runs or not eligible(runs[0]):
        return "No active main push"
    run = runs[0]
    sha = run["head_sha"]
    key = f'{run["id"]}-{run["run_attempt"]}'
    marker = state / key
    if marker.exists():
        return f"Already handled {key}"
    result = github(f'/actions/runs/{run["id"]}/jobs?filter=latest&per_page=100')
    if result["total_count"] != len(result["jobs"]) or not authorized(run, result["jobs"]):
        return f"Waiting for production authorization for {key}"
    ref = github("/git/ref/heads/main")
    if (ref.get("ref") != "refs/heads/main" or ref["object"].get("type") != "commit"
            or ref["object"].get("sha") != sha):
        return f"Skipping superseded {key}"
    if dry_run:
        return f"Would install {sha} for {key}"
    # Never repeat migrations or activation automatically after a partial
    # failure. Re-running failed jobs creates a fresh, gated attempt.
    receipt = state / "result"
    completed = receipt.is_file() and receipt.read_text().startswith(f"success {sha} ")
    with marker.open("x") as entry:
        entry.write(sha + "\n")

    def record(status):
        # The panel can read this single public result, never write it.
        temp = state / ".result.tmp"
        temp.write_text(f"{status} {sha} {key}\n")
        temp.chmod(0o644)
        temp.replace(receipt)

    if completed and running(sha):
        record("success")
        return f"Confirmed {sha} for {key} without reinstalling"
    print(f"Installing {sha} for {key}", flush=True)
    try:
        subprocess.run(["/bin/bash", INSTALLER, "--update", "--revision", sha], check=True)
    except (OSError, subprocess.SubprocessError):
        record("failure")
        raise
    record("success")
    return f"Installed {sha} for {key}"


if __name__ == "__main__":
    if sys.argv[1:] not in ([], ["--dry-run"]):
        sys.exit("Usage: poll.py [--dry-run]")
    print(poll(dry_run=bool(sys.argv[1:])))
