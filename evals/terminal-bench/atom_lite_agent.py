"""Harbor adapter that runs the Atom-lite coding agent inside a task container."""

from __future__ import annotations

import json
import os
import shlex

from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.trial.paths import EnvironmentPaths

NODE_VERSION = "v22.19.0"

_PRIMARY_SESSION_SCRIPT = """
const fs = require("fs");
const os = require("os");
const path = require("path");
const dir = path.join(os.homedir(), ".config/atom-lite/sessions");
let files = [];
try {
  files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => path.join(dir, name));
} catch {}
files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
for (const file of files) {
  try {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const first = JSON.parse(buf.subarray(0, n).toString("utf8").split("\\n")[0]);
    if (first.type === "session_started" && !first.parentSession && first.role !== "subagent") {
      console.log(file);
      process.exit(0);
    }
  } catch {}
}
if (files.length) console.log(files[0]);
"""


def _env_flag(name: str, default: bool = False) -> bool:
    value = os.environ.get(name)
    if value is None:
        return default
    return value.strip().lower() in ("1", "true", "yes", "on")


_ENSURE_NODE = f"""
set -e
node_ok() {{
  command -v node >/dev/null 2>&1 &&
    node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)' 2>/dev/null
}}
have_downloader() {{
  command -v curl >/dev/null 2>&1 ||
    command -v wget >/dev/null 2>&1 ||
    {{ command -v busybox >/dev/null 2>&1 && busybox --list 2>/dev/null | grep -qx wget; }}
}}
download() {{
  if command -v curl >/dev/null 2>&1; then curl -fsSL "$1"
  elif command -v wget >/dev/null 2>&1; then wget -qO- "$1"
  elif command -v busybox >/dev/null 2>&1; then busybox wget -qO- "$1"
  else return 1
  fi
}}
if ! node_ok; then
  # The image may ship no downloader at all. Try its package manager once,
  # but never trust it: stale mirrors (404s) must not abort the setup with a
  # confusing error before the real fallback is tried.
  if ! have_downloader; then
    if command -v apt-get >/dev/null 2>&1; then
      apt-get update -qq && apt-get install -y -qq curl ca-certificates || true
    elif command -v apk >/dev/null 2>&1; then
      apk add --no-cache curl ca-certificates || true
    elif command -v dnf >/dev/null 2>&1; then
      dnf install -y curl ca-certificates || true
    fi
  fi
  case "$(uname -m)" in
    x86_64|amd64) NODE_ARCH=x64 ;;
    aarch64|arm64) NODE_ARCH=arm64 ;;
    *) echo "atom-lite: unsupported architecture $(uname -m)" >&2; exit 1 ;;
  esac
  mkdir -p /usr/local/lib/nodejs
  URL="https://nodejs.org/dist/{NODE_VERSION}/node-{NODE_VERSION}-linux-$NODE_ARCH.tar.gz"
  NODE_TARBALL=/tmp/atom-lite-node.tar.gz
  if ! download "$URL" > "$NODE_TARBALL"; then
    echo "atom-lite: cannot download Node.js $URL (no working curl, wget, or busybox wget)" >&2
    exit 1
  fi
  tar -xzf "$NODE_TARBALL" -C /usr/local/lib/nodejs
  rm -f "$NODE_TARBALL"
  for bin in node npm npx; do
    ln -sf "/usr/local/lib/nodejs/node-{NODE_VERSION}-linux-$NODE_ARCH/bin/$bin" "/usr/local/bin/$bin"
  done
  node_ok || {{ echo "atom-lite: Node.js install failed" >&2; exit 1; }}
fi
"""


class AtomLiteAgent(BaseInstalledAgent):
    """Install Atom-lite in the task environment and run it headlessly."""

    @staticmethod
    def name() -> str:
        return "atom-lite"

    def version(self) -> str | None:
        return os.environ.get("ATOM_LITE_VERSION", "latest")

    async def install(self, environment: BaseEnvironment) -> None:
        runtime = os.environ.get("ATOM_LITE_RUNTIME")
        if runtime:
            await environment.upload_file(runtime, "/tmp/atom-lite-runtime.tgz")
            await self.exec_as_root(
                environment,
                command=(
                    f"{_ENSURE_NODE}\n"
                    "mkdir -p /usr/local/lib/atom-lite\n"
                    "tar -xzf /tmp/atom-lite-runtime.tgz -C /usr/local/lib/atom-lite "
                    "--strip-components=1\n"
                    "printf '#!/bin/sh\\nexec node /usr/local/lib/atom-lite/dist/cli/main.js \"$@\"\\n' "
                    "> /usr/local/bin/atom-lite\n"
                    "chmod +x /usr/local/bin/atom-lite\n"
                    "atom-lite --version"
                ),
                env={"DEBIAN_FRONTEND": "noninteractive"},
                timeout_sec=1800,
            )
            return
        package = f"atom-lite@{self.version()}"
        tarball = os.environ.get("ATOM_LITE_TARBALL")
        if tarball:
            await environment.upload_file(tarball, "/tmp/atom-lite.tgz")
            package = "/tmp/atom-lite.tgz"
        await self.exec_as_root(
            environment,
            # --ignore-scripts skips node-pty's native build (it needs a compiler toolchain);
            # node-pty is lazy-loaded only by the web terminal, not the headless CLI.
            command=(
                f"{_ENSURE_NODE}\n"
                f"npm install -g --no-audit --no-fund --ignore-scripts {shlex.quote(package)}\n"
                'ln -sf "$(npm prefix -g)/bin/atom-lite" /usr/local/bin/atom-lite\n'
                "atom-lite --version"
            ),
            env={"DEBIAN_FRONTEND": "noninteractive"},
            timeout_sec=1800,
        )

    async def configure(self, environment: BaseEnvironment) -> None:
        provider = os.environ.get("ATOM_LITE_PROVIDER", "subq")
        model = os.environ.get("ATOM_LITE_MODEL", "subq-savant-1.5")
        base_url = os.environ.get("ATOM_LITE_BASE_URL", "https://api.subq.ai/v1")
        bash_only = _env_flag("ATOM_LITE_BASH_ONLY", True)
        config = {
            "defaultProvider": provider,
            "providers": {
                provider: {
                    "type": "openai-compatible",
                    "baseUrl": base_url,
                    "model": model,
                    "apiKeyEnv": "ATOM_LITE_API_KEY",
                }
            },
            "sessions": {"enabled": True},
            "runtime": {"mode": "yolo", "bashOnly": bash_only},
        }
        await self._upload_config_text(
            environment,
            content=json.dumps(config, indent=2),
            remote_path="/tmp/atom-lite-config.json",
            filename="config.json",
        )
        await self.exec_as_agent(
            environment,
            command=(
                'mkdir -p "$HOME/.config/atom-lite" && '
                'cp /tmp/atom-lite-config.json "$HOME/.config/atom-lite/config.json"'
            ),
        )

    @with_prompt_template
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        provider = os.environ.get("ATOM_LITE_PROVIDER", "subq")
        model = os.environ.get("ATOM_LITE_MODEL", "subq-savant-1.5")
        api_key = (
            os.environ.get("ATOM_LITE_API_KEY")
            or os.environ.get("SUBQ_API_KEY")
            or ""
        )
        logs = EnvironmentPaths().agent_dir
        budget = os.environ.get("ATOM_LITE_TIME_BUDGET")
        budget_arg = f"--time-budget {shlex.quote(budget)} " if budget else ""
        thinking = os.environ.get("ATOM_LITE_THINKING")
        thinking_arg = f"--thinking {shlex.quote(thinking)} " if thinking else ""
        command = (
            f"mkdir -p {shlex.quote(str(logs))} && "
            f"atom-lite {shlex.quote(instruction)} "
            f"--provider {shlex.quote(provider)} --model {shlex.quote(model)} "
            f"{budget_arg}{thinking_arg}"
            "--mode json "
            f"2>&1 | tee {shlex.quote(str(logs / 'atom-lite.jsonl'))}; "
            "status=$?; "
            f"session=$(node -e {shlex.quote(_PRIMARY_SESSION_SCRIPT)}); "
            'if [ -n "$session" ]; then '
            f"cp \"$session\" {shlex.quote(str(logs / 'atom-lite-session.jsonl'))}; "
            "fi; exit $status"
        )
        await self.exec_as_agent(
            environment,
            command=command,
            env={
                "ATOM_LITE_API_KEY": api_key,
                "ATOM_LITE_TELEMETRY": "0",
                "ATOM_LITE_EVAL": "1",
            },
        )

    def populate_context_post_run(self, context: AgentContext) -> None:
        log = self.logs_dir / "atom-lite.jsonl"
        if not log.exists():
            return
        input_tokens = output_tokens = cache_tokens = 0
        for line in log.read_text(encoding="utf-8", errors="replace").splitlines():
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if event.get("type") != "usage":
                continue
            input_tokens += int(event.get("input") or 0)
            output_tokens += int(event.get("output") or 0)
            cache_tokens += int(event.get("cacheRead") or 0)
        context.n_input_tokens = input_tokens or None
        context.n_output_tokens = output_tokens or None
        context.n_cache_tokens = cache_tokens or None
