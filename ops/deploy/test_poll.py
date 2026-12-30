from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import poll


class DeploymentGate(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name)
        self.sha = "b" * 40
        self.run_info = dict(id=321, run_attempt=2, head_sha=self.sha, head_branch="main",
                             event="push", status="in_progress", workflow_id=poll.WORKFLOW_ID,
                             path=".github/workflows/ci.yml",
                             repository={"id": poll.REPOSITORY_ID},
                             head_repository={"id": poll.REPOSITORY_ID})
        base = dict(run_id=321, head_sha=self.sha, head_branch="main")
        self.check = dict(base, name="check", run_attempt=1, status="completed", conclusion="success")
        self.step = dict(name="Wait for MayPlane host", status="in_progress")
        self.deploy = dict(base, name="Deploy MayPlane", run_attempt=2, status="in_progress",
                           steps=[self.step])
        self.jobs = dict(total_count=2, jobs=[self.check, self.deploy])
        self.ref = {"ref": "refs/heads/main", "object": {"type": "commit", "sha": self.sha}}
        self.api = self.mock(poll, "github")
        self.api.side_effect = {
            poll.RUNS: {"workflow_runs": [self.run_info]},
            "/actions/runs/321/jobs?filter=latest&per_page=100": self.jobs,
            "/git/ref/heads/main": self.ref,
        }.__getitem__
        self.running = self.mock(poll, "running")
        self.running.return_value = False
        self.install = self.mock(subprocess, "run")

    def mock(self, module, name):
        context = patch.object(module, name)
        self.addCleanup(context.stop)
        return context.start()

    def reject(self, target, cases):
        for key, value in cases.items():
            with self.subTest(key=key, value=value), patch.dict(target, {key: value}):
                poll.poll(self.state)
                self.install.assert_not_called()
                self.assertEqual(list(self.state.iterdir()), [])

    def test_only_latest_official_main_push(self):
        self.reject(self.run_info, dict(event="pull_request", head_branch="feature",
                    repository={"id": 123}, head_repository={"id": 456}, workflow_id=99,
                    path=".github/workflows/other.yml", head_sha="x" * 40, id="../",
                    run_attempt=0, status="queued", conclusion="cancelled"))
        self.running.assert_not_called()

    def test_only_successful_ci_and_authorized_current_deploy_step(self):
        self.reject(self.check, dict(name="fake", status="in_progress", conclusion="failure",
                                     head_sha="c" * 40, run_attempt=3))
        self.reject(self.deploy, dict(run_id=222, head_branch="feature", run_attempt=1,
                                      status="waiting", conclusion="cancelled", steps=[]))
        self.reject(self.step, dict(name="Update the production host over SSH", status="skipped"))
        self.reject(self.jobs, dict(total_count=3, jobs=[self.deploy, self.deploy]))
        self.running.assert_not_called()

    def test_superseded_and_already_deployed_are_skipped(self):
        self.reject(self.ref["object"], dict(sha="c" * 40, type="tag"))
        receipt = self.state / "result"
        receipt.write_text(f"success {self.sha} 123-1\n")
        self.running.return_value = True
        poll.poll(self.state)
        self.install.assert_not_called()
        self.assertEqual(receipt.read_text(), f"success {self.sha} 321-2\n")

    def test_exact_sha_once_and_explicit_rerun_after_failure(self):
        self.install.side_effect = subprocess.CalledProcessError(1, ["install"])
        with self.assertRaises(subprocess.CalledProcessError):
            poll.poll(self.state)
        poll.poll(self.state)
        receipt = self.state / "result"
        self.assertEqual(receipt.read_text(), f"failure {self.sha} 321-2\n")
        self.install.assert_called_once_with(
            ["/bin/bash", poll.INSTALLER, "--update", "--revision", self.sha], check=True)
        self.install.side_effect = None
        self.run_info["run_attempt"] = self.deploy["run_attempt"] = 3
        poll.poll(self.state)
        poll.poll(self.state)
        self.assertEqual(self.install.call_count, 2)
        self.assertEqual(receipt.read_text(), f"success {self.sha} 321-3\n")

    def test_dry_run_and_transient_api_failure_leave_no_marker(self):
        poll.poll(self.state, dry_run=True)
        self.api.side_effect = subprocess.TimeoutExpired("curl", 20)
        with self.assertRaises(subprocess.TimeoutExpired):
            poll.poll(self.state)
        self.install.assert_not_called()
        self.assertEqual(list(self.state.iterdir()), [])

    def test_workflow_and_host_agree_on_gate(self):
        workflow = (Path(__file__).resolve().parents[2] / self.run_info["path"]).read_text()
        self.assertIn("name: " + self.step["name"] + "\n", workflow)
        self.assertIn("name: " + self.deploy["name"] + "\n", workflow)
        self.assertIn("needs: check", workflow)
        self.assertIn("environment: production", workflow)
        self.assertIn("steps.revision.outputs.mode == 'pull'", workflow)
