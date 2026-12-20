#!/usr/bin/env bash
# Lightweight sandbox for eval tasks when a container engine is unavailable.
# Runs a command with a read-only system, a writable workspace, and a private
# HOME/tmp. Network stays available so the agent can reach the model API.
#
# Usage: sandbox.sh <workspace-dir> <command...>
set -euo pipefail

workspace="$(cd "${1:?usage: sandbox.sh <workspace-dir> <command...>}" && pwd)"
shift

[[ $# -gt 0 ]] || { echo "sandbox.sh: missing command" >&2; exit 2; }

mkdir -p "$workspace/.sandbox-home" "$workspace/.sandbox-tmp"
exec bwrap \
  --ro-bind /usr /usr \
  --ro-bind /bin /bin \
  --ro-bind /sbin /sbin \
  --ro-bind /lib /lib \
  --ro-bind-try /lib64 /lib64 \
  --ro-bind /etc /etc \
  --ro-bind-try /usr/local /usr/local \
  --dev /dev \
  --proc /proc \
  --tmpfs /run \
  --bind "$workspace" /workspace \
  --bind "$workspace/.sandbox-home" /home/sandbox \
  --bind "$workspace/.sandbox-tmp" /tmp \
  --chdir /workspace \
  --unshare-pid \
  --die-with-parent \
  --setenv HOME /home/sandbox \
  --setenv TMPDIR /tmp \
  -- "$@"
