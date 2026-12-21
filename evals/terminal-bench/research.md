# Terminal-Bench research (2026-12-20)

## Versions that actually exist

- No Terminal-Bench "2.1" or "4.1" exists as of this research. The versions found are:
  - Terminal-Bench 1.x: `laude-institute/terminal-bench` repo, package v0.2.18, ~100-243 tasks (`original-tasks/`), Docker-based harness.
  - Terminal-Bench 2.0: official harness is **Harbor** (`laude-institute/harbor`); dataset `terminal-bench@2.0` has 89 tasks.
  - Terminal-Bench Pro (public set) 1.0: 200 tasks.
- Assumption: the requested "2.1 and 4.1" are likely misremembered version numbers; TB 2.0 (+ Pro) is the current benchmark and TB 1.x is the predecessor.

## Key facts

- TB task = instruction + test script + oracle solution, run in a container.
- Harbor is the official TB 2.0 runner: `harbor run --dataset terminal-bench@2.0 --agent <agent> --model <model>`.
- Harbor supports many environment backends, including a local **PodmanEnvironment** (podman is installed here, rootless works) and Docker.
- This host has no Docker. Podman 5.x is available; no compose provider installed yet.
- `bwrap` (bubblewrap 0.12.0) works here too, useful for a lightweight local sandbox.

## Plan

1. Sandbox: Harbor + Podman (compose provider needed), fallback bwrap runner.
2. Adapter: Atom-lite headless (`atom-lite <task> --json --provider subq --model subq-savant-1.4`).
3. Run TB 2.0 sample tasks, record metrics under this directory and durable copies in the repo.

## TB 2.0 task inventory (from tb-inventory subagent, model subq/subq-savant-1.4)

- 89 tasks, image sizes from Docker Hub: ~49 GB total (compressed layers).
- Recommended 8-task first subset (~532 MB, 8 categories, expert time <= 75 min):
  fix-git, sqlite-db-truncate, openssl-selfsigned-cert, log-summary-date-ranges,
  raman-fitting, largest-eigenval, llm-inference-batching-scheduler, nginx-request-logging.
- No GPU tasks. Unsuitable first: 6+ GB images (mteb-*, hf-model-inference, pytorch-model-recovery, reshard-c4-data) and 8h+ tasks.
- Full table: task-inventory.md

## Verified pipeline (2026-12-20)

End-to-end: Harbor 0.30.0 -> Podman (rootless, SELinux `label=disable`) -> TB 2.0 task container -> Atom-lite headless -> official verifier.

- **First scored result**: `regex-log`, reward **1.0** (job `atom-lite-regex-log-5`); usage input 7,042 / cache 23,552 / output 7,552 tokens, 345 s wall.
- Oracle on the same task: reward 1.0 (sandbox + verifier are sound).
- Harbor's Podman path logs `podman-compose ... cp` errors for every upload; it falls back to a tar stream over `exec` and the transfer succeeds. Noise, not failure.
- Podman needs `unqualified-search-registries = ["docker.io"]` in `~/.config/containers/registries.conf` and `short_name_mode = "permissive"` in `~/.config/containers/containers.conf`; otherwise TB image names fail with "short-name resolution enforced but cannot prompt without a TTY".
- Adapter facts learned the hard way (see `atom_lite_agent.py`): task images may lack curl/wget (provision them), npm 10 runs node-pty's native build without a toolchain (use `--ignore-scripts`; node-pty is lazy-loaded only by the web terminal), npm's global bin is not on PATH (symlink `atom-lite`), and `environment.env_paths` is Docker-only (use `harbor.models.trial.paths.EnvironmentPaths`).
- Job recordings: `jobs/<job-name>/`; per-job metrics: `metrics/<job-name>.{json,md}` via `metrics.py`.
