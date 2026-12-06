#!/usr/bin/env python3
"""TCP-ping shared panel targets from this machine and report IPpure.

Uses the Python 3 standard library only. Latency is a TCP connect to the
target port, not ICMP. IPpure is queried from this host so the score is the
VPS egress address, not the panel's.

Measurement is role-based (2026-12-02): only direct machines run the
60-second latency series. Landing skips latency and the route, relay
skips latency and purity; both send a 10-minute heartbeat instead.
Purity is daily for direct + landing, re-measured at once if the
egress IP changes. Interconnect keeps its weekly 4-daypart cadence
for every role.
"""

import argparse
import http.client
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

PURITY_URL = "https://my.ippure.com/v1/info"
USER_AGENT = "j16tanzhen-probe/1"
SGT = timezone(timedelta(hours=8))
# Once per ISO week, and only inside these Asia/Singapore windows.
# Evening matches the panel shade. The other three are the quiet and daytime samples.
DAYPARTS = (
    ("morning", 8, 10),
    ("afternoon", 13, 15),
    ("evening", 19, 23),
    ("late", 1, 4),
)
BURST_COUNT = 12
PROBE_VERSION = 3
HEARTBEAT_INTERVAL = 600
PURITY_INTERVAL = 86400

# Health (attack detection, direct machines only, 2026-12-07): the probe
# samples the machine itself every 1 s (cheap /proc reads, in-memory
# only) and piggybacks a window summary on the existing 10 s POST.
# No extra requests, no extra D1 rows. Thresholds are starting values.
HEALTH_CPU_THRESHOLD = 90.0  # percent
HEALTH_NET_BPS_THRESHOLD = 100_000_000  # 100 Mbps in or out
HEALTH_TCP_CONNS_THRESHOLD = 1000
HEALTH_FAILED_LOGINS_THRESHOLD = 50  # in a 5-minute window
HEALTH_ALERT_MIN_SAMPLES = 3  # of 10 one-second samples (Nezha 30% rule)
HEALTH_FAILED_LOGINS_WINDOW = 300  # 5 minutes
HEALTH_AUTH_LOG = "/var/log/auth.log"

# Role-based measurement (2026-12-02): only direct measures the
# 60-second latency series. Landing skips latency + route; relay skips
# latency + purity. All roles measure interconnect weekly; landing and
# relay send a 10-minute heartbeat instead of latency rounds.
ROLE_SCHEDULE = {
    "direct": {"latency": True, "purity": True, "route": True, "heartbeat": False, "health": True},
    "landing": {"latency": False, "purity": True, "route": False, "heartbeat": True, "health": False},
    "relay": {"latency": False, "purity": False, "route": True, "heartbeat": True, "health": False},
}


def role_schedule(role):
    return ROLE_SCHEDULE.get(role or "direct", ROLE_SCHEDULE["direct"])


def _read_cpu_times():
    # Returns (idle, total) from /proc/stat, or None.
    try:
        with open("/proc/stat", encoding="utf-8") as handle:
            for line in handle:
                if line.startswith("cpu "):
                    parts = [float(v) for v in line.split()[1:]]
                    total = sum(parts)
                    idle = parts[3] + (parts[4] if len(parts) > 4 else 0.0)
                    return idle, total
    except (OSError, ValueError, IndexError):
        return None
    return None


def _read_net_bytes():
    # Returns (rx_bytes, tx_bytes) summed over non-loopback NICs, or None.
    rx = tx = 0
    try:
        with open("/proc/net/dev", encoding="utf-8") as handle:
            for line in handle:
                if ":" not in line:
                    continue
                name, rest = line.split(":", 1)
                if name.strip() == "lo":
                    continue
                fields = rest.split()
                if len(fields) < 16:
                    continue
                rx += int(fields[0])
                tx += int(fields[8])
        return rx, tx
    except (OSError, ValueError, IndexError):
        return None


def _read_load1():
    try:
        with open("/proc/loadavg", encoding="utf-8") as handle:
            return float(handle.read().split()[0])
    except (OSError, ValueError, IndexError):
        return None


def _load_threshold():
    return float((os.cpu_count() or 1) * 2)


class HealthSampler:
    """1-second local sampler. Runs in a daemon thread; keeps only the
    current 10 s window's peaks in memory. drain() returns the window
    summary and resets it."""

    def __init__(self):
        self.lock = threading.Lock()
        self.window = self._empty_window()
        self.prev_cpu = None
        self.prev_net = None
        self.prev_ts = None
        self.thread = None

    @staticmethod
    def _empty_window():
        return {
            "peak_cpu": 0.0,
            "peak_net_in_bps": 0,
            "peak_net_out_bps": 0,
            "peak_load1": 0.0,
            "over_threshold": 0,
            "first_crossing_ts": None,
            "samples": 0,
        }

    def start(self):
        if self.thread is not None:
            return
        self.thread = threading.Thread(target=self._loop, daemon=True, name="health-sampler")
        self.thread.start()

    def _loop(self):
        while True:
            try:
                self._sample()
            except Exception:
                pass
            time.sleep(1)

    def _sample(self):
        now = time.time()
        cpu = None
        times = _read_cpu_times()
        if times is not None and self.prev_cpu is not None and self.prev_ts is not None:
            prev_idle, prev_total = self.prev_cpu
            idle, total = times
            d_total = total - prev_total
            d_idle = idle - prev_idle
            if d_total > 0:
                cpu = max(0.0, min(100.0, 100.0 * (1.0 - d_idle / d_total)))
        if times is not None:
            self.prev_cpu = times
        net_in_bps = net_out_bps = None
        net = _read_net_bytes()
        if net is not None and self.prev_net is not None and self.prev_ts is not None:
            dt = now - self.prev_ts
            if dt > 0:
                net_in_bps = max(0, int((net[0] - self.prev_net[0]) / dt))
                net_out_bps = max(0, int((net[1] - self.prev_net[1]) / dt))
        if net is not None:
            self.prev_net = net
        load1 = _read_load1()
        self.prev_ts = now
        over = False
        if cpu is not None and cpu > HEALTH_CPU_THRESHOLD:
            over = True
        if net_in_bps is not None and net_in_bps > HEALTH_NET_BPS_THRESHOLD:
            over = True
        if net_out_bps is not None and net_out_bps > HEALTH_NET_BPS_THRESHOLD:
            over = True
        if load1 is not None and load1 > _load_threshold():
            over = True
        with self.lock:
            w = self.window
            if cpu is not None:
                w["peak_cpu"] = max(w["peak_cpu"], cpu)
            if net_in_bps is not None:
                w["peak_net_in_bps"] = max(w["peak_net_in_bps"], net_in_bps)
            if net_out_bps is not None:
                w["peak_net_out_bps"] = max(w["peak_net_out_bps"], net_out_bps)
            if load1 is not None:
                w["peak_load1"] = max(w["peak_load1"], load1)
            w["samples"] += 1
            if over:
                w["over_threshold"] += 1
                if w["first_crossing_ts"] is None:
                    w["first_crossing_ts"] = now

    def drain(self):
        with self.lock:
            window = self.window
            self.window = self._empty_window()
        return window


def count_tcp_connections():
    # Count ESTABLISHED (01) + SYN-RECV (03) sockets from /proc.
    # Cheap file read, done once per round (not per second).
    total = 0
    for path in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            with open(path, encoding="utf-8") as handle:
                for i, line in enumerate(handle):
                    if i == 0:
                        continue
                    parts = line.split()
                    if len(parts) > 3 and parts[3] in ("01", "03"):
                        total += 1
        except OSError:
            return None
    return total


def count_failed_logins_5min(state, now):
    # Incremental tail of /var/log/auth.log: read only new lines since
    # the last round, count "Failed password", keep a 5-minute window.
    # Returns the 5-minute total, or None if the log is unreadable.
    path = HEALTH_AUTH_LOG
    try:
        st = os.stat(path)
    except OSError:
        return None
    offset = state.get("auth_log_offset")
    inode = state.get("auth_log_inode")
    # Log rotated or truncated: skip to the end (do not re-read history).
    if inode != st.st_ino or offset is None or offset > st.st_size:
        offset = st.st_size
    count = 0
    try:
        with open(path, encoding="utf-8", errors="ignore") as handle:
            handle.seek(offset)
            for line in handle:
                if "Failed password" in line:
                    count += 1
            offset = handle.tell()
    except OSError:
        return None
    state["auth_log_offset"] = offset
    state["auth_log_inode"] = st.st_ino
    window = state.setdefault("failed_logins_window", [])
    window.append((now, count))
    cutoff = now - HEALTH_FAILED_LOGINS_WINDOW
    while window and window[0][0] < cutoff:
        window.pop(0)
    return sum(c for _, c in window)


def purity_due(last_reported, now):
    # last_reported: epoch seconds of the last purity report, or None.
    if last_reported is None:
        return True
    return now - last_reported >= PURITY_INTERVAL


def heartbeat_due(next_heartbeat, now):
    return now >= next_heartbeat


def egress_ip_changed(current_ip, known_ip):
    if not current_ip or not known_ip:
        return False
    return current_ip != known_ip


def main():
    parser = argparse.ArgumentParser(description="j16tanzhen TCP probe")
    parser.add_argument("--config", help="JSON file with panel, token, interval, timeout")
    parser.add_argument("--panel", help="Panel origin, for example https://example.workers.dev")
    parser.add_argument("--token", help="This machine's ingest token")
    parser.add_argument("--interval", type=float, default=10, help="Seconds between rounds; minimum 10")
    parser.add_argument("--timeout", type=float, default=5, help="TCP and HTTP timeout in seconds")
    parser.add_argument("--route-interval", type=float, default=1800, help="Seconds between backtrace rounds")
    parser.add_argument("--once", action="store_true", help="Run one round and exit")
    args = parser.parse_args()
    config = load_config(args)
    panel = config["panel"].rstrip("/")
    token = config["token"]
    timeout = float(config.get("timeout", args.timeout))
    route_interval = float(config.get("route_interval", args.route_interval))
    if not panel.startswith(("http://", "https://")) or not token:
        raise SystemExit("需要 --panel 和 --token，或写入 config JSON。")
    backtrace_path = config.get("backtrace") or os.environ.get("J16_BACKTRACE") or default_backtrace_path()
    state = {
        "next_route": 0.0,
        "next_heartbeat": 0.0,
        "last_ip": None,
        "last_purity": None,
        "interconnect": {},
        "version_warned": False,
    }
    while True:
        interval = probe_interval(read_interval(args))
        try:
            paused = run_once(panel, token, timeout, route_interval, state, backtrace_path)
        except Exception as exc:
            print(f"probe round failed: {exc}", file=sys.stderr)
            paused = False
        if args.once:
            return
        time.sleep(60 if paused else interval)


def load_config(args):
    data = {}
    if args.config:
        with open(args.config, encoding="utf-8") as handle:
            loaded = json.load(handle)
        if isinstance(loaded, dict):
            data.update(loaded)
    if args.panel:
        data["panel"] = args.panel
    if args.token:
        data["token"] = args.token
    if args.interval is not None and "interval" not in data:
        data["interval"] = args.interval
    if "timeout" not in data:
        data["timeout"] = args.timeout
    if "route_interval" not in data:
        data["route_interval"] = args.route_interval
    return data


def read_interval(args):
    if args.config:
        try:
            with open(args.config, encoding="utf-8") as handle:
                loaded = json.load(handle)
            if isinstance(loaded, dict) and loaded.get("interval") is not None:
                return float(loaded["interval"])
        except (OSError, json.JSONDecodeError, TypeError, ValueError):
            pass
    return float(args.interval)


def probe_interval(value):
    if value < 10:
        print("间隔小于 10 秒会很快用完 Cloudflare Workers 免费额度，已改用 10 秒。", file=sys.stderr)
        return 10
    return value


def purity_is_due(config, state, now):
    # The server knows the last stored purity report, so its answer is
    # authoritative when present. An older server has no such field;
    # then the probe falls back to its own last fetch.
    if isinstance(config.get("purity_due"), bool):
        return config["purity_due"]
    return purity_due(state.get("last_purity"), now)


def send_heartbeat_if_due(panel, token, timeout, config, schedule, state):
    # Landing/relay only, every 10 minutes, including while paused so
    # paused is never mistaken for offline. The heartbeat itself only
    # updates last_seen_at on the server (1 row write). It also fetches
    # the current egress IP: if the IP changed, the fresh purity report
    # goes out immediately instead of waiting for the daily check.
    if not schedule.get("heartbeat"):
        return
    now = time.time()
    if not heartbeat_due(state.get("next_heartbeat") or 0.0, now):
        return
    state["next_heartbeat"] = now + HEARTBEAT_INTERVAL
    payload = {"heartbeat": True}
    known_ip = config.get("purity_ip") or state.get("last_ip")
    current = fetch_purity(timeout)
    if current and current.get("ip"):
        payload["egress_ip"] = current["ip"]
        if schedule.get("purity") and egress_ip_changed(current["ip"], known_ip):
            payload["purity"] = current
            state["last_purity"] = now
            print(f"egress ip changed {known_ip} -> {current['ip']}; purity re-measured")
        state["last_ip"] = current["ip"]
    try:
        response = request_json(f"{panel}/api/ingest", token, payload, timeout=max(timeout, 10))
    except Exception as exc:
        print(f"heartbeat: {exc}", file=sys.stderr)
        return
    print(f"heartbeat ok={response.get('ok')}")


def run_once(panel, token, timeout, route_interval, state, backtrace_path=""):
    if state is None:
        state = {}
    state.setdefault("interconnect", {})
    state.setdefault("next_heartbeat", 0.0)
    state.setdefault("next_route", 0.0)
    config = request_json(f"{panel}/api/probe/config", token, timeout=timeout)
    role = config.get("role") or "direct"
    schedule = role_schedule(role)
    min_version = config.get("min_probe_version")
    if min_version and PROBE_VERSION < min_version and not state.get("version_warned"):
        state["version_warned"] = True
        print(f"探针版本 {PROBE_VERSION} 低于面板要求的 {min_version}，请重新执行安装命令更新探针。", file=sys.stderr)
    if config.get("paused"):
        send_heartbeat_if_due(panel, token, timeout, config, schedule, state)
        print("probe paused")
        return True
    now = time.time()
    results = []
    if schedule["latency"]:
        targets = config.get("targets") or []
        for target in targets:
            ok, latency, probed = tcp_ping(target["host"], int(target.get("port") or 80), timeout)
            item = {"target_id": target["id"], "ok": ok, "method": "tcp"}
            if ok:
                item["latency_ms"] = round(latency, 3)
            if probed:
                item["probed_ip"] = probed
            results.append(item)
            state_text = f"{latency:.1f} ms" if ok else "fail"
            print(f"{target.get('isp')} {target['host']}:{target.get('port') or 80} {state_text}")
    payload = {}
    if results:
        payload["results"] = results
    # Health (direct only): 1 s local sampling, piggybacked on this
    # 10 s POST. No extra requests. The sampler runs in a daemon
    # thread; drain() returns this window's peaks and resets it.
    if schedule.get("health"):
        sampler = state.get("health_sampler")
        if sampler is None:
            sampler = HealthSampler()
            sampler.start()
            state["health_sampler"] = sampler
        window = sampler.drain()
        tcp_conns = count_tcp_connections()
        failed_logins = count_failed_logins_5min(state, now)
        alert = window["over_threshold"] >= HEALTH_ALERT_MIN_SAMPLES
        if tcp_conns is not None and tcp_conns > HEALTH_TCP_CONNS_THRESHOLD:
            alert = True
        payload["health"] = {
            "peak_cpu": round(window["peak_cpu"], 1),
            "peak_net_in_bps": window["peak_net_in_bps"],
            "peak_net_out_bps": window["peak_net_out_bps"],
            "peak_load1": round(window["peak_load1"], 2),
            "peak_tcp_conns": tcp_conns,
            "failed_logins_5min": failed_logins,
            "over_threshold": window["over_threshold"],
            "samples": window["samples"],
            "first_crossing_ts": window["first_crossing_ts"],
            "alert": alert,
        }
    # Purity is daily for direct + landing, only when due; relay never
    # measures it. (Before this change it was fetched and stored every
    # 60 seconds on every machine — 1440 writes a day each.)
    if schedule["purity"] and purity_is_due(config, state, now):
        purity = fetch_purity(timeout)
        if purity:
            payload["purity"] = purity
            state["last_purity"] = now
            if purity.get("ip"):
                state["last_ip"] = purity["ip"]
            print(f"ippure fraudScore={purity.get('fraudScore')} ip={purity.get('ip')}")
        else:
            print("ippure unavailable; latency report continues", file=sys.stderr)
    if payload:
        response = request_json(f"{panel}/api/ingest", token, payload, timeout=max(timeout, 10))
        print(f"ingest accepted={response.get('accepted')}")
    elif not schedule["heartbeat"]:
        print("nothing to report", file=sys.stderr)
    send_heartbeat_if_due(panel, token, timeout, config, schedule, state)
    maybe_interconnect(panel, token, timeout, config, state["interconnect"])
    if schedule["route"] and route_interval > 0 and now >= state["next_route"]:
        status, rows = collect_backtrace(backtrace_path)
        body = {"route_status": status}
        if rows:
            body["backtrace"] = rows
        route_response = request_json(f"{panel}/api/ingest", token, body, timeout=max(timeout, 30))
        print(f"backtrace status={status} rows={route_response.get('backtrace')}")
        state["next_route"] = time.time() + max(60, route_interval)
    return False


def as_sgt(when):
    if isinstance(when, (int, float)):
        when = datetime.fromtimestamp(when, timezone.utc)
    elif when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return when.astimezone(SGT)


def current_daypart(when):
    local = as_sgt(when)
    minutes = local.hour * 60 + local.minute
    for name, start, end in DAYPARTS:
        if start * 60 <= minutes < end * 60:
            return name
    return None


def iso_week_key(when):
    iso = as_sgt(when).date().isocalendar()
    return f"{iso[0]}-W{iso[1]:02d}"


def interconnect_due(now, filled, state):
    daypart = current_daypart(now)
    if not daypart:
        return None
    week = iso_week_key(now)
    if state.get("done") == (week, daypart):
        return None
    if daypart in set(filled or []):
        return None
    if state.get("retry_key") == (week, daypart) and time.time() < state.get("retry_after", 0):
        return None
    return daypart


def burst_average(samples):
    ok = [latency for success, latency in samples if success and latency is not None]
    fail = len(samples) - len(ok)
    if not ok:
        return None, 0, fail
    return sum(ok) / len(ok), len(ok), fail


def maybe_interconnect(panel, token, timeout, config, state):
    block = config.get("interconnect")
    if not isinstance(block, dict) or not block.get("enabled"):
        return
    regions = [
        item for item in (block.get("regions") or [])
        if isinstance(item, dict) and item.get("id") and item.get("host")
    ]
    if not regions:
        return
    filled = [item for item in (block.get("filled") or []) if isinstance(item, str)]
    now = datetime.now(timezone.utc)
    daypart = interconnect_due(now, filled, state)
    if not daypart:
        return
    payload = measure_interconnect(regions, daypart, timeout)
    try:
        response = request_json(
            f"{panel}/api/ingest",
            token,
            {"interconnect": payload},
            timeout=max(float(timeout or 0), 20),
        )
    except Exception as exc:
        print(f"interconnect: {exc}", file=sys.stderr)
        state["retry_key"] = (iso_week_key(now), daypart)
        state["retry_after"] = time.time() + 600
        return
    print(f"interconnect accepted={response.get('interconnect')} daypart={daypart}")
    if response.get("ok"):
        state["done"] = (iso_week_key(now), daypart)


def measure_interconnect(regions, daypart, timeout):
    started = datetime.now(timezone.utc)
    connect_timeout = 2.0 if not timeout else min(float(timeout), 2.0)

    def one(region):
        avg, success, fail = burst_tcp(region["host"], int(region.get("port") or 443), connect_timeout, BURST_COUNT)
        item = {"region": region["id"], "success_count": success, "fail_count": fail}
        if avg is not None:
            item["avg_ms"] = round(avg, 3)
        state = f"{avg:.1f} ms" if avg is not None else "fail"
        print(f"interconnect {daypart} {region.get('label') or region['id']} {state}")
        return item

    workers = min(5, len(regions))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        samples = list(pool.map(one, regions))
    return {
        "daypart": daypart,
        "sampled_at": started.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
        "samples": samples,
    }


def burst_tcp(host, port, timeout, count):
    try:
        resolved = socket.getaddrinfo(host, port, socket.AF_INET, socket.SOCK_STREAM)[0][4][0]
    except OSError as exc:
        print(f"dns {host}: {exc}", file=sys.stderr)
        return None, 0, count
    samples = []
    for index in range(count):
        samples.append(tcp_connect(resolved, port, timeout))
        if index + 1 < count:
            time.sleep(0.05)
    return burst_average(samples)


def tcp_connect(ip, port, timeout):
    started = time.perf_counter()
    try:
        with socket.create_connection((ip, int(port)), timeout=timeout):
            return True, (time.perf_counter() - started) * 1000
    except OSError as exc:
        print(f"tcp {ip}:{port}: {exc}", file=sys.stderr)
        return False, None


def tcp_ping(host, port, timeout):
    try:
        resolved = socket.getaddrinfo(host, port, socket.AF_INET, socket.SOCK_STREAM)[0][4][0]
    except OSError as exc:
        print(f"dns {host}: {exc}", file=sys.stderr)
        return False, None, None
    started = time.perf_counter()
    try:
        with socket.create_connection((resolved, int(port)), timeout=timeout):
            elapsed = (time.perf_counter() - started) * 1000
        return True, elapsed, resolved
    except OSError as exc:
        print(f"tcp {resolved}:{port}: {exc}", file=sys.stderr)
        return False, None, resolved


ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
BACKTRACE_NAMES = (
    ("北京", "电信", "telecom"),
    ("北京", "联通", "unicom"),
    ("北京", "移动", "mobile"),
    ("上海", "电信", "telecom"),
    ("上海", "联通", "unicom"),
    ("上海", "移动", "mobile"),
    ("广州", "电信", "telecom"),
    ("广州", "联通", "unicom"),
    ("广州", "移动", "mobile"),
    ("成都", "电信", "telecom"),
    ("成都", "联通", "unicom"),
    ("成都", "移动", "mobile"),
)
_route_warned = False


def default_backtrace_path():
    candidate = os.path.join(os.path.dirname(os.path.abspath(__file__)), "backtrace")
    if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
        return candidate
    return ""


def collect_backtrace(path):
    if not path or not os.path.isfile(path) or not os.access(path, os.X_OK):
        warn_route("missing_tool")
        return "missing_tool", []
    try:
        completed = subprocess.run(
            [path],
            capture_output=True,
            text=True,
            timeout=25,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        print(f"backtrace: {exc}", file=sys.stderr)
        warn_route("failed")
        return "failed", []
    except OSError as exc:
        print(f"backtrace: {exc}", file=sys.stderr)
        if exc.errno == 13:
            warn_route("permission")
            return "permission", []
        if exc.errno == 2:
            warn_route("missing_tool")
            return "missing_tool", []
        warn_route("failed")
        return "failed", []
    text = strip_ansi(f"{completed.stdout or ''}\n{completed.stderr or ''}")
    rows = parse_backtrace(text)
    if permission_text(text) and not any(is_backtrace_result(row["result"]) for row in rows):
        warn_route("permission")
        return "permission", []
    if rows:
        print(f"backtrace rows={len(rows)}")
        return "ok", rows
    warn_route("failed" if completed.returncode else "empty")
    return ("failed" if completed.returncode else "empty"), []


def warn_route(status):
    global _route_warned
    if _route_warned:
        return
    _route_warned = True
    messages = {
        "missing_tool": "没有 backtrace 程序。TCP 延迟继续上报。重新执行安装命令会下载官方 v1.0.8。",
        "permission": "backtrace 没有权限发送 ICMP。通常需要 root 或 cap_net_raw。延迟继续上报。",
        "failed": "backtrace 已运行，但这次没有得到回程结果。延迟继续上报。",
        "empty": "backtrace 已运行，没有解析到三网回程结果。延迟继续上报。",
    }
    print(messages.get(status, status), file=sys.stderr)


def strip_ansi(text):
    return ANSI.sub("", text or "")


def parse_backtrace(text):
    found = {}
    for raw in strip_ansi(text).splitlines():
        match = re.match(
            r"^(北京|上海|广州|成都)(电信|联通|移动)\s+(\d{1,3}(?:\.\d{1,3}){3})\s+(.+)$",
            raw.strip(),
        )
        if not match:
            continue
        city, isp_name, ip, result = match.groups()
        if not ipv4_ok(ip):
            continue
        result = result.strip()
        if not result:
            continue
        found.setdefault((city, isp_name), {"city": city, "isp": isp_key(isp_name), "ip": ip, "result": result})
    rows = []
    for city, isp_name, isp in BACKTRACE_NAMES:
        row = found.get((city, isp_name))
        if row and row["isp"] == isp:
            rows.append(row)
    return rows


def isp_key(name):
    return {"电信": "telecom", "联通": "unicom", "移动": "mobile"}[name]


def ipv4_ok(value):
    parts = value.split(".")
    if len(parts) != 4:
        return False
    for part in parts:
        if not part.isdigit() or part != str(int(part)) or int(part) > 255:
            return False
    return True


def permission_text(text):
    lowered = text.lower()
    return "operation not permitted" in lowered or "permission denied" in lowered


def is_backtrace_result(result):
    if permission_text(result):
        return False
    return any(token in result for token in ("163", "CN2", "4837", "9929", "CMI", "CMIN2", "测试超时", "普通", "优质"))


class _IPv4HTTPSConnection(http.client.HTTPSConnection):
    """HTTPS connection that resolves the host to IPv4 only.

    IPpure does not score IPv6, so on a dual-stack host the default
    route can return an IPv6 address with fraudScore None. Forcing
    IPv4 makes the score the machine's IPv4 egress address.
    """

    def connect(self):
        infos = socket.getaddrinfo(self.host, self.port, socket.AF_INET, socket.SOCK_STREAM)
        if not infos:
            raise OSError(f"no IPv4 address for {self.host}")
        self.sock = socket.create_connection(infos[0][4], self.timeout, self.source_address)
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        if self._tunnel_host:
            self._tunnel()
        server_hostname = self._tunnel_host if self._tunnel_host else self.host
        self.sock = self._context.wrap_socket(self.sock, server_hostname=server_hostname)


def _fetch_purity_over_ipv4(timeout):
    parsed = urllib.parse.urlparse(PURITY_URL)
    conn = _IPv4HTTPSConnection(parsed.hostname, parsed.port or 443, timeout=timeout)
    try:
        conn.request(
            "GET",
            parsed.path or "/",
            headers={"user-agent": USER_AGENT, "accept": "application/json"},
        )
        response = conn.getresponse()
        if response.status != 200:
            raise OSError(f"ippure ipv4 http {response.status}")
        return json.load(response)
    finally:
        conn.close()


def fetch_purity(timeout):
    try:
        data = _fetch_purity_over_ipv4(timeout)
    except (OSError, urllib.error.URLError, json.JSONDecodeError, TimeoutError, ValueError) as exc:
        print(f"ippure (ipv4): {exc}", file=sys.stderr)
        data = None
    if data is None:
        # IPv6-only host, or IPv4 blocked: fall back to the default route.
        # This may return an IPv6 address with no score.
        request = urllib.request.Request(PURITY_URL, headers={"user-agent": USER_AGENT, "accept": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                data = json.load(response)
        except (OSError, urllib.error.URLError, json.JSONDecodeError, TimeoutError) as exc:
            print(f"ippure: {exc}", file=sys.stderr)
            return None
    if not isinstance(data, dict):
        return None
    kept = {}
    for key in (
        "ip",
        "asn",
        "asOrganization",
        "country",
        "countryCode",
        "region",
        "regionCode",
        "city",
        "timezone",
        "longitude",
        "latitude",
        "postalCode",
        "fraudScore",
        "isResidential",
        "isBroadcast",
    ):
        if data.get(key) is not None:
            kept[key] = data[key]
    return kept or None


def request_json(url, token, payload=None, timeout=10):
    body = None if payload is None else json.dumps(payload).encode("utf-8")
    headers = {"authorization": f"Bearer {token}", "accept": "application/json", "user-agent": USER_AGENT}
    if body is not None:
        headers["content-type"] = "application/json"
    request = urllib.request.Request(url, data=body, headers=headers, method="POST" if body is not None else "GET")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.load(response)
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        raise RuntimeError(f"{url} returned {exc.code}: {detail}") from exc


if __name__ == "__main__":
    main()
