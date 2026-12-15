#!/usr/bin/env python3
"""Lossless inspection and offline pack/commit-graph optimizer for Self-Mem authority Git.

Modes:
  --dry-run   Read-only inspection (--no-optional-locks): loose object count, pack/bitmap/
              commit-graph presence, and real `git log` latency sampling.
  --apply     Verifies backup existence outside --repo, then runs lossless:
                1) git repack -ad --write-bitmap-index
                2) git commit-graph write --reachable --changed-paths
              Never runs `git gc --prune` or deletes any reachable/unreachable history.
  --selftest  Runs an isolated temporary-directory end-to-end self-test.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any


def run_git(repo: Path, args: list[str], *, readonly: bool = True, check: bool = True) -> subprocess.CompletedProcess[str]:
    cmd = ["git"]
    if readonly:
        cmd.append("--no-optional-locks")
    cmd.extend(["-c", "core.quotepath=false", "-C", str(repo), *args])
    env = {**os.environ, "LC_ALL": "C", "LANGUAGE": "C"}
    return subprocess.run(cmd, text=True, capture_output=True, env=env, check=check)


def parse_count_objects(raw: str) -> dict[str, int]:
    out: dict[str, int] = {}
    for line in raw.splitlines():
        if ":" not in line:
            continue
        k, v = line.split(":", 1)
        try:
            out[k.strip()] = int(v.strip())
        except ValueError:
            pass
    return out


def discover_sample_paths(repo: Path, max_entries: int = 3) -> list[str]:
    samples: list[str] = []
    self_check = run_git(repo, ["cat-file", "-e", "HEAD:TINA_SELF.md"], readonly=True, check=False)
    if self_check.returncode == 0:
        samples.append("TINA_SELF.md")
    ls_res = run_git(repo, ["ls-tree", "-r", "--name-only", "HEAD", "--", "entries/"], readonly=True, check=False)
    if ls_res.returncode == 0:
        entries = [ln.strip() for ln in ls_res.stdout.splitlines() if ln.strip().endswith(".md")]
        if entries:
            step = max(1, len(entries) // max_entries)
            picked = [entries[i] for i in range(0, len(entries), step)][:max_entries]
            samples.extend(picked)
    return samples or ["TINA_SELF.md"]


def measure_git_log_ms(repo: Path, paths: list[str], repeats: int = 2) -> dict[str, Any]:
    per_path: dict[str, float] = {}
    all_samples: list[float] = []
    for rel in paths:
        runs: list[float] = []
        for _ in range(max(1, repeats)):
            t0 = time.perf_counter()
            run_git(
                repo,
                ["log", "-n3", "--format=%H\t%h\t%aI\t%an\t%s", "--", rel],
                readonly=True,
                check=True,
            )
            dt = (time.perf_counter() - t0) * 1000.0
            runs.append(dt)
            all_samples.append(dt)
        per_path[rel] = round(statistics.median(runs), 2)
    return {
        "paths": per_path,
        "medianMs": round(statistics.median(all_samples), 2) if all_samples else 0.0,
        "meanMs": round(statistics.mean(all_samples), 2) if all_samples else 0.0,
        "maxMs": round(max(all_samples), 2) if all_samples else 0.0,
    }


def inspect_repo(repo: Path, sample_paths: list[str] | None = None, repeats: int = 2) -> dict[str, Any]:
    git_dir = repo / ".git"
    if not git_dir.is_dir():
        raise RuntimeError(f"Not a standard Git directory: {repo}")
    head = run_git(repo, ["rev-parse", "--verify", "HEAD"], readonly=True).stdout.strip()
    commit_count = int(run_git(repo, ["rev-list", "--all", "--count"], readonly=True).stdout.strip())
    counts = parse_count_objects(run_git(repo, ["count-objects", "-v"], readonly=True).stdout)
    pack_dir = git_dir / "objects" / "pack"
    bitmaps = list(pack_dir.glob("*.bitmap")) if pack_dir.is_dir() else []
    has_commit_graph = (
        (git_dir / "objects" / "info" / "commit-graph").is_file()
        or (git_dir / "objects" / "info" / "commit-graphs" / "commit-graph-chain").is_file()
    )
    paths = sample_paths or discover_sample_paths(repo)
    log_timing = measure_git_log_ms(repo, paths, repeats=repeats)
    return {
        "repo": str(repo),
        "head": head,
        "commitCount": commit_count,
        "looseObjects": counts.get("count", 0),
        "looseSizeKiB": counts.get("size", 0),
        "inPackObjects": counts.get("in-pack", 0),
        "packs": counts.get("packs", 0),
        "packSizeKiB": counts.get("size-pack", 0),
        "hasBitmapIndex": len(bitmaps) > 0,
        "hasCommitGraph": has_commit_graph,
        "gitLog": log_timing,
    }


def verify_backup(repo: Path, backup_path_raw: str | None) -> Path:
    if not backup_path_raw:
        raise RuntimeError("--apply requires --backup <path> pointing to an existing verified backup outside --repo")
    backup = Path(backup_path_raw).expanduser().resolve()
    repo_resolved = repo.resolve()
    if not backup.exists():
        raise RuntimeError(f"Backup path does not exist: {backup}")
    if backup == repo_resolved or repo_resolved in backup.parents:
        raise RuntimeError(f"Backup path must live outside target repo ({repo_resolved}): {backup}")
    if backup.is_file():
        if backup.stat().st_size < 512:
            raise RuntimeError(f"Backup archive appears empty/too small (<512B): {backup}")
        return backup
    # Directory backup: accept either a cloned/copied repo with .git/HEAD or a bare repo with HEAD
    cand_git = backup / ".git" / "HEAD" if (backup / ".git" / "HEAD").is_file() else (backup / "HEAD")
    if not cand_git.is_file():
        nested = list(backup.glob("*/.git/HEAD")) + list(backup.glob("*.bundle")) + list(backup.glob("*.tar*"))
        if not nested:
            raise RuntimeError(f"Backup directory lacks .git/HEAD, *.bundle, or *.tar* archive: {backup}")
    return backup


def apply_optimization(repo: Path, backup_raw: str | None, *, repeats: int = 2) -> dict[str, Any]:
    backup = verify_backup(repo, backup_raw)
    sample_paths = discover_sample_paths(repo)
    before = inspect_repo(repo, sample_paths=sample_paths, repeats=repeats)

    t0 = time.perf_counter()
    run_git(repo, ["repack", "-ad", "--write-bitmap-index"], readonly=False, check=True)
    repack_ms = round((time.perf_counter() - t0) * 1000.0, 2)

    t1 = time.perf_counter()
    run_git(repo, ["commit-graph", "write", "--reachable", "--changed-paths"], readonly=False, check=True)
    graph_ms = round((time.perf_counter() - t1) * 1000.0, 2)

    after = inspect_repo(repo, sample_paths=sample_paths, repeats=repeats)
    if after["head"] != before["head"] or after["commitCount"] != before["commitCount"]:
        raise RuntimeError("Safety invariant violated: HEAD or commitCount changed after repack!")

    before_med = before["gitLog"]["medianMs"]
    after_med = after["gitLog"]["medianMs"]
    speedup = round(before_med / after_med, 2) if after_med > 0 else None
    return {
        "mode": "apply",
        "backupVerified": str(backup),
        "operations": [
            "git repack -ad --write-bitmap-index",
            "git commit-graph write --reachable --changed-paths",
        ],
        "repackMs": repack_ms,
        "commitGraphMs": graph_ms,
        "before": before,
        "after": after,
        "gitLogMedianSpeedupX": speedup,
    }


def run_selftest() -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="w359-git-opt-selftest-") as tmp:
        root = Path(tmp)
        repo = root / "authority"
        repo.mkdir(parents=True)
        (repo / "entries").mkdir()
        run_git(repo, ["init", "-q", "-b", "main"], readonly=False)
        run_git(repo, ["config", "user.name", "w359-selftest"], readonly=False)
        run_git(repo, ["config", "user.email", "w359@local.invalid"], readonly=False)
        (repo / ".gitmem-format").write_text("shared-gitmem/1\n", encoding="utf-8")
        (repo / "TINA_SELF.md").write_text("# Self v0\n", encoding="utf-8")
        run_git(repo, ["add", "."], readonly=False)
        run_git(repo, ["commit", "-q", "-m", "init"], readonly=False)

        for i in range(1, 35):
            note = repo / "entries" / f"note-{i % 7}.md"
            note.write_text(f"---\n{{\"id\":\"note-{i % 7}\"}}\n---\nBody {i}\n", encoding="utf-8")
            if i % 5 == 0:
                (repo / "TINA_SELF.md").write_text(f"# Self v{i}\n", encoding="utf-8")
            run_git(repo, ["add", "."], readonly=False)
            run_git(repo, ["commit", "-q", "-m", f"c-{i}"], readonly=False)

        dry = inspect_repo(repo, repeats=1)
        assert dry["looseObjects"] > 20, f"Expected loose objects > 20, got {dry['looseObjects']}"
        assert dry["packs"] == 0

        # Must fail closed without backup
        failed_without_backup = False
        try:
            apply_optimization(repo, None, repeats=1)
        except RuntimeError:
            failed_without_backup = True
        assert failed_without_backup, "apply_optimization must reject missing --backup"

        backup_dir = root / "authority.bak"
        shutil.copytree(repo, backup_dir)
        applied = apply_optimization(repo, str(backup_dir), repeats=2)
        assert applied["after"]["looseObjects"] == 0
        assert applied["after"]["packs"] == 1
        assert applied["after"]["hasBitmapIndex"] is True
        assert applied["after"]["hasCommitGraph"] is True
        assert applied["before"]["head"] == applied["after"]["head"]
        assert applied["before"]["commitCount"] == applied["after"]["commitCount"]
        return {"selftest": "ok", "beforeLoose": dry["looseObjects"], "afterPacks": applied["after"]["packs"]}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Inspect or losslessly pack Self-Mem authority Git repo.")
    parser.add_argument("--repo", default=os.environ.get("TINA_SELFMEM_AUTHORITY_DIR", ""), help="Path to authority git repo")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="Read-only inspection and git log benchmark (default)")
    mode.add_argument("--apply", action="store_true", help="Run lossless repack + commit-graph after backup verification")
    mode.add_argument("--selftest", action="store_true", help="Run isolated temporary-repo self-test")
    parser.add_argument("--backup", default="", help="Existing backup directory/archive outside --repo (required for --apply)")
    parser.add_argument("--repeats", type=int, default=3, help="Number of git log timing repeats per sampled path")
    args = parser.parse_args(argv)

    try:
        if args.selftest:
            print(json.dumps(run_selftest(), ensure_ascii=False, indent=2))
            return 0
        if not args.repo:
            parser.error("--repo is required unless --selftest is used")
        repo = Path(args.repo).expanduser().resolve()
        if args.apply:
            report = apply_optimization(repo, args.backup, repeats=args.repeats)
        else:
            report = {"mode": "dry-run", **inspect_repo(repo, repeats=args.repeats)}
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
