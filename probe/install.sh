#!/usr/bin/env bash
# Install and start the j16tanzhen TCP probe. The curl|bash line stays one
# command. backtrace v1.0.8 is downloaded here into the probe directory.
set -euo pipefail

PANEL=""
TOKEN=""
INTERVAL="10"
PROBE_URL="${J16_PROBE_URL:-https://raw.githubusercontent.com/no00see123/j16tanzhen/main/probe/j16probe.py}"
DIR="${J16_PROBE_DIR:-${HOME}/.j16tanzhen}"
BACKTRACE_VERSION="v1.0.8"

backtrace_arch() {
  local machine="${J16_MACHINE_ARCH:-$(uname -m)}"
  case "$machine" in
    x86_64|amd64) echo amd64 ;;
    aarch64|arm64) echo arm64 ;;
    *) return 1 ;;
  esac
}

backtrace_tarball_url() {
  echo "https://github.com/zhanghanyun/backtrace/releases/download/${BACKTRACE_VERSION}/backtrace-linux-${1}.tar.gz"
}

manual_backtrace_line() {
  local arch="$1"
  local url
  url="$(backtrace_tarball_url "$arch")"
  echo "curl -fsSL '$url' -o backtrace-linux-${arch}.tar.gz && tar -xzf backtrace-linux-${arch}.tar.gz"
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

file_md5() {
  if command -v md5sum >/dev/null 2>&1; then
    md5sum "$1" | awk '{print $1}'
    return 0
  fi
  if command -v md5 >/dev/null 2>&1; then
    md5 -q "$1"
    return 0
  fi
  return 1
}

ensure_backtrace() {
  local arch url tmp archive sum expected actual extracted
  arch="$(backtrace_arch || true)"
  if [[ -z "$arch" ]]; then
    echo "backtrace ${BACKTRACE_VERSION} 只有 linux amd64 和 arm64。延迟探针仍会启动。" >&2
    return 1
  fi
  url="$(backtrace_tarball_url "$arch")"
  if [[ "${J16_SKIP_BACKTRACE:-}" == "1" ]]; then
    echo "没能下载 backtrace。延迟探针仍会启动。可另外执行这一条：" >&2
    manual_backtrace_line "$arch" >&2
    return 1
  fi
  tmp="$(mktemp -d)"
  archive="$tmp/backtrace.tar.gz"
  if ! curl -fsSL "$url" -o "$archive"; then
    rm -rf "$tmp"
    echo "没能下载 backtrace。延迟探针仍会启动。可另外执行这一条：" >&2
    manual_backtrace_line "$arch" >&2
    return 1
  fi
  if curl -fsSL "${url}.md5" -o "$tmp/sum"; then
    expected="$(tr -d '[:space:]' < "$tmp/sum")"
    actual="$(file_md5 "$archive" || true)"
    if [[ -z "$actual" || "$expected" != "$actual" ]]; then
      rm -rf "$tmp"
      echo "backtrace 校验和不符，未安装这个压缩包。" >&2
      return 1
    fi
  else
    echo "没有拿到 backtrace 的 .md5，继续使用已下载的压缩包。" >&2
  fi
  tar -xzf "$archive" -C "$tmp"
  extracted="$tmp/backtrace"
  if [[ ! -f "$extracted" ]]; then
    extracted="$(find "$tmp" -type f -name 'backtrace*' ! -name '*.tar.gz' ! -name 'sum' | head -n 1 || true)"
  fi
  if [[ -z "$extracted" || ! -f "$extracted" ]]; then
    rm -rf "$tmp"
    echo "压缩包里没有 backtrace 可执行文件。" >&2
    return 1
  fi
  mkdir -p "$DIR"
  install -m 755 "$extracted" "$DIR/backtrace"
  rm -rf "$tmp"
  printf '%s\n' "$DIR/backtrace"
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

# Autostart (2026-12-26): the probe keeps running as long as the
# machine is up. It must survive reboot (e.g. expiry shutdown, then
# renewal) and crashes without anyone re-running this installer.
# Package expiry dates are display-only inventory in the panel;
# nothing here stops the probe at expiry.
start_with_systemd() {
  [[ "$(id -u)" -eq 0 ]] || return 1
  command -v systemctl >/dev/null 2>&1 || return 1
  [[ -d /run/systemd/system ]] || return 1
  local python_bin
  python_bin="$(command -v python3)" || return 1
  systemctl stop j16probe.service >/dev/null 2>&1 || true
  stop_old_probe
  cat > /etc/systemd/system/j16probe.service <<EOF
[Unit]
Description=j16tanzhen latency probe
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/bin/sh -c "exec $python_bin $DIR/j16probe.py --config $DIR/config.json >> $DIR/probe.log 2>&1"
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
  if ! systemctl daemon-reload || ! systemctl restart j16probe.service; then
    systemctl disable j16probe.service >/dev/null 2>&1 || true
    rm -f /etc/systemd/system/j16probe.service
    systemctl daemon-reload >/dev/null 2>&1 || true
    return 1
  fi
  systemctl enable j16probe.service >/dev/null 2>&1 || echo "警告: j16probe 服务已启动，但开机自启 enable 失败，请手动检查 systemctl status j16probe。" >&2
  rm -f "$DIR/probe.pid"
  echo "探针已装为 systemd 服务 j16probe：开机自启，崩了自动重启。日志: $DIR/probe.log"
}

install_cron_autostart() {
  command -v crontab >/dev/null 2>&1 || return 1
  local python_bin
  python_bin="$(command -v python3)" || return 1
  local line="@reboot nohup $python_bin $DIR/j16probe.py --config $DIR/config.json >>$DIR/probe.log 2>&1 &"
  local existing
  existing="$(crontab -l 2>/dev/null | grep -v 'j16probe\.py' || true)"
  if [[ -n "$existing" ]]; then
    printf '%s\n%s\n' "$existing" "$line" | crontab - || return 1
  else
    printf '%s\n' "$line" | crontab - || return 1
  fi
  echo "探针已加 @reboot 开机自启（无 systemd 时的兜底）。"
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

  local backtrace_bin=""
  backtrace_bin="$(ensure_backtrace || true)"
  if [[ -n "$backtrace_bin" && "$(id -u)" -ne 0 ]] && command -v setcap >/dev/null 2>&1; then
    as_root setcap cap_net_raw+ep "$backtrace_bin" || echo "backtrace 使用 ICMP。当前用户可能没有权限，需要 root 或 cap_net_raw。" >&2
  fi

  PANEL="$PANEL" TOKEN="$TOKEN" INTERVAL="$INTERVAL" DIR="$DIR" BACKTRACE_BIN="$backtrace_bin" python3 - <<'PY'
import json, os
path = os.path.join(os.environ["DIR"], "config.json")
data = {
    "panel": os.environ["PANEL"].rstrip("/"),
    "token": os.environ["TOKEN"],
    "interval": int(os.environ["INTERVAL"]),
    "route_interval": 1800,
    "timeout": 5,
}
binary = os.environ.get("BACKTRACE_BIN") or ""
if binary:
    data["backtrace"] = binary
with open(path, "w", encoding="utf-8") as handle:
    json.dump(data, handle)
os.chmod(path, 0o600)
PY

  export PATH="/usr/sbin:/sbin:/usr/bin:/bin:${PATH:-}"
  if start_with_systemd; then
    :
  else
    stop_old_probe
    nohup python3 "$DIR/j16probe.py" --config "$DIR/config.json" >>"$DIR/probe.log" 2>&1 &
    echo $! >"$DIR/probe.pid"
    install_cron_autostart || true
    echo "探针已用当前代码在后台运行。日志: $DIR/probe.log"
  fi
  echo "再次执行安装命令会停掉旧进程并启动新代码。"
  if [[ -n "$backtrace_bin" ]]; then
    echo "回程使用 $backtrace_bin。第一次运行就会执行 backtrace ${BACKTRACE_VERSION}。"
  fi
}

# curl|bash reads stdin, so BASH_SOURCE is unset. Defaulting it to $0 lets
# main run under set -u; a sourced file still has a different path.
if [[ "${BASH_SOURCE[0]:-$0}" == "$0" ]]; then
  main "$@"
fi
