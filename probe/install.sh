#!/usr/bin/env bash
# Install and start the j16tanzhen TCP probe. Python 3 standard library only.
set -euo pipefail

PANEL=""
TOKEN=""
INTERVAL="10"
PROBE_URL="${J16_PROBE_URL:-https://raw.githubusercontent.com/no00see123/j16tanzhen/main/probe/j16probe.py}"
DIR="${J16_PROBE_DIR:-${HOME}/.j16tanzhen}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --panel) PANEL="${2:-}"; shift 2 ;;
    --token) TOKEN="${2:-}"; shift 2 ;;
    --interval) INTERVAL="${2:-}"; shift 2 ;;
    --probe-url) PROBE_URL="${2:-}"; shift 2 ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$PANEL" || -z "$TOKEN" ]]; then
  echo "用法: bash install.sh --panel https://<your-worker>.workers.dev --token 'j16_...'" >&2
  exit 1
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "需要 Python 3，探针不再安装其他依赖。" >&2
  exit 1
fi
if ! [[ "$INTERVAL" =~ ^[0-9]+$ ]] || [[ "$INTERVAL" -lt 10 ]]; then
  echo "interval 至少 10 秒。5 秒左右、机器一多就会用完 Workers 免费的每天 10 万次请求。" >&2
  exit 1
fi

mkdir -p "$DIR"
if [[ -n "${J16_PROBE_PY:-}" ]]; then
  cp "$J16_PROBE_PY" "$DIR/j16probe.py"
else
  curl -fsSL "$PROBE_URL" -o "$DIR/j16probe.py"
fi
chmod 700 "$DIR/j16probe.py"

PANEL="$PANEL" TOKEN="$TOKEN" INTERVAL="$INTERVAL" DIR="$DIR" python3 - <<'PY'
import json, os
path = os.path.join(os.environ["DIR"], "config.json")
with open(path, "w", encoding="utf-8") as handle:
    json.dump({
        "panel": os.environ["PANEL"].rstrip("/"),
        "token": os.environ["TOKEN"],
        "interval": int(os.environ["INTERVAL"]),
        "route_interval": 1800,
        "timeout": 5,
    }, handle)
os.chmod(path, 0o600)
PY

if [[ -f "$DIR/probe.pid" ]] && kill -0 "$(cat "$DIR/probe.pid")" 2>/dev/null; then
  echo "探针已在运行，pid $(cat "$DIR/probe.pid")"
  exit 0
fi

nohup python3 "$DIR/j16probe.py" --config "$DIR/config.json" >>"$DIR/probe.log" 2>&1 &
echo $! >"$DIR/probe.pid"
echo "探针已在后台运行。日志: $DIR/probe.log"
echo "停止: kill \$(cat $DIR/probe.pid)"
