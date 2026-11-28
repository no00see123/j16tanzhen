#!/usr/bin/env bash
# Install and start the j16tanzhen TCP probe. The curl|bash line stays free of
# package-manager flags; traceroute is installed here when it is missing.
set -euo pipefail

PANEL=""
TOKEN=""
INTERVAL="10"
PROBE_URL="${J16_PROBE_URL:-https://raw.githubusercontent.com/no00see123/j16tanzhen/main/probe/j16probe.py}"
DIR="${J16_PROBE_DIR:-${HOME}/.j16tanzhen}"

find_tcp_traceroute() {
  local candidate path seen=" "
  local -a candidates=()
  if [[ -n "${J16_TRACEROUTE_PATHS:-}" ]]; then
    local IFS=:
    read -r -a candidates <<< "$J16_TRACEROUTE_PATHS"
  else
    if command -v traceroute >/dev/null 2>&1; then
      candidates+=("$(command -v traceroute)")
    fi
    candidates+=(/usr/sbin/traceroute /usr/bin/traceroute /sbin/traceroute /bin/traceroute)
  fi
  for candidate in "${candidates[@]}"; do
    [[ -n "$candidate" && -x "$candidate" ]] || continue
    path="$candidate"
    if [[ "$seen" == *" $path "* ]]; then
      continue
    fi
    seen+=" $path "
    if traceroute_accepts_tcp "$path"; then
      printf '%s\n' "$path"
      return 0
    fi
  done
  return 1
}

traceroute_accepts_tcp() {
  local bin="$1" out
  if command -v timeout >/dev/null 2>&1; then
    out="$(timeout 3 "$bin" --help 2>&1 || true)"
  else
    out="$("$bin" --help 2>&1 || true)"
  fi
  printf '%s\n' "$out" | grep -Eq '(^|[[:space:]])-T([[:space:]]|,|$)'
}

manual_install_line() {
  if command -v apt-get >/dev/null 2>&1; then
    echo "sudo apt-get update && sudo apt-get install -y traceroute"
  elif command -v apt >/dev/null 2>&1; then
    echo "sudo apt update && sudo apt install -y traceroute"
  elif command -v dnf >/dev/null 2>&1; then
    echo "sudo dnf install -y traceroute"
  elif command -v yum >/dev/null 2>&1; then
    echo "sudo yum install -y traceroute"
  elif command -v apk >/dev/null 2>&1; then
    echo "sudo apk add traceroute"
  elif command -v pacman >/dev/null 2>&1; then
    echo "sudo pacman -Sy --noconfirm traceroute"
  else
    echo ""
  fi
}

as_root() {
  if [[ "$(id -u)" -eq 0 ]]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo -n "$@"
  else
    return 1
  fi
}

try_package_install() {
  if [[ "${J16_SKIP_PKG:-}" == "1" ]]; then
    return 1
  fi
  local manager=""
  if command -v apt-get >/dev/null 2>&1; then
    manager="apt-get"
  elif command -v apt >/dev/null 2>&1; then
    manager="apt"
  elif command -v dnf >/dev/null 2>&1; then
    manager="dnf"
  elif command -v yum >/dev/null 2>&1; then
    manager="yum"
  elif command -v apk >/dev/null 2>&1; then
    manager="apk"
  elif command -v pacman >/dev/null 2>&1; then
    manager="pacman"
  else
    return 1
  fi
  echo "没有可用的 traceroute -T，正在用 ${manager} 安装 traceroute。" >&2
  if [[ "$manager" == apt-get ]]; then
    DEBIAN_FRONTEND=noninteractive as_root apt-get update || return 1
    DEBIAN_FRONTEND=noninteractive as_root apt-get install -y traceroute || return 1
  elif [[ "$manager" == apt ]]; then
    DEBIAN_FRONTEND=noninteractive as_root apt update || return 1
    DEBIAN_FRONTEND=noninteractive as_root apt install -y traceroute || return 1
  elif [[ "$manager" == dnf ]]; then
    as_root dnf install -y traceroute || return 1
  elif [[ "$manager" == yum ]]; then
    as_root yum install -y traceroute || return 1
  elif [[ "$manager" == apk ]]; then
    as_root apk add --no-cache traceroute || return 1
  else
    as_root pacman -Sy --noconfirm traceroute || return 1
  fi
}

ensure_traceroute() {
  local bin line
  bin="$(find_tcp_traceroute || true)"
  if [[ -z "$bin" ]]; then
    try_package_install || true
    bin="$(find_tcp_traceroute || true)"
  fi
  if [[ -n "$bin" ]]; then
    printf '%s\n' "$bin"
    return 0
  fi
  line="$(manual_install_line)"
  echo "没能自动安装 traceroute。延迟探针仍会启动。回程需要另外执行这一条：" >&2
  if [[ -n "$line" ]]; then
    echo "$line" >&2
  else
    echo "请安装 traceroute，并确认 traceroute -T 可用。" >&2
  fi
  return 1
}

stop_old_probe() {
  local pidfile="$DIR/probe.pid"
  [[ -f "$pidfile" ]] || return 0
  local old_pid
  old_pid="$(tr -d '[:space:]' < "$pidfile" || true)"
  if [[ ! "$old_pid" =~ ^[0-9]+$ ]]; then
    rm -f "$pidfile"
    return 0
  fi
  if ! kill -0 "$old_pid" 2>/dev/null; then
    rm -f "$pidfile"
    return 0
  fi
  local args
  args="$(ps -p "$old_pid" -o args= 2>/dev/null || true)"
  if [[ "$args" != *j16probe.py* ]]; then
    echo "pid $old_pid 不是 j16 探针，未结束该进程。" >&2
    rm -f "$pidfile"
    return 0
  fi
  kill "$old_pid" 2>/dev/null || true
  local _
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 "$old_pid" 2>/dev/null || break
    sleep 0.2
  done
  if kill -0 "$old_pid" 2>/dev/null; then
    kill -9 "$old_pid" 2>/dev/null || true
  fi
  rm -f "$pidfile"
  echo "已停止旧探针 pid $old_pid"
}

main() {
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
    echo "需要 Python 3。" >&2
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

  local trace_bin=""
  trace_bin="$(ensure_traceroute || true)"
  if [[ -n "$trace_bin" && "$(id -u)" -ne 0 ]] && command -v setcap >/dev/null 2>&1; then
    as_root setcap cap_net_raw+ep "$trace_bin" || echo "traceroute -T 可能需要 root 才能发出 TCP 探测。" >&2
  fi

  PANEL="$PANEL" TOKEN="$TOKEN" INTERVAL="$INTERVAL" DIR="$DIR" TRACE_BIN="$trace_bin" python3 - <<'PY'
import json, os
path = os.path.join(os.environ["DIR"], "config.json")
data = {
    "panel": os.environ["PANEL"].rstrip("/"),
    "token": os.environ["TOKEN"],
    "interval": int(os.environ["INTERVAL"]),
    "route_interval": 1800,
    "timeout": 5,
}
trace = os.environ.get("TRACE_BIN") or ""
if trace:
    data["traceroute"] = trace
with open(path, "w", encoding="utf-8") as handle:
    json.dump(data, handle)
os.chmod(path, 0o600)
PY

  stop_old_probe

  export PATH="/usr/sbin:/sbin:/usr/bin:/bin:${PATH:-}"
  nohup python3 "$DIR/j16probe.py" --config "$DIR/config.json" >>"$DIR/probe.log" 2>&1 &
  echo $! >"$DIR/probe.pid"
  echo "探针已用当前代码在后台运行。日志: $DIR/probe.log"
  echo "再次执行安装命令会停掉旧进程并启动新代码。"
  if [[ -n "$trace_bin" ]]; then
    echo "回程使用 $trace_bin。第一次运行就会做 TCP traceroute。"
  fi
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
