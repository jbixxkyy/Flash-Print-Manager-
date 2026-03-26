#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

if ! command -v tailscale >/dev/null 2>&1; then
  echo "Tailscale is not installed."
  echo "Install it first: https://tailscale.com/download"
  exit 1
fi

if ! tailscale status >/dev/null 2>&1; then
  echo "Tailscale is installed but not connected."
  echo "Run: sudo tailscale up"
  exit 1
fi

TAILSCALE_IP="$(tailscale ip -4 2>/dev/null | head -n 1 || true)"

echo "========================================="
echo "Print Pilot Tailscale Launcher"
echo "========================================="
echo
if [[ -n "${TAILSCALE_IP}" ]]; then
  echo "Open this from another device on your tailnet:"
  echo "http://${TAILSCALE_IP}:8080"
  echo
fi

exec npm start
