#!/usr/bin/env python3
"""TCP-ping shared panel targets from this machine and report IPpure.

Uses the Python 3 standard library only. Latency is a TCP connect to the
target port, not ICMP. IPpure is queried from this host so the score is the
VPS egress address, not the panel's.
"""

import argparse
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

PURITY_URL = "https://my.ippure.com/v1/info"
USER_AGENT = "j16tanzhen-probe/1"


def main():
    parser = argparse.ArgumentParser(description="j16tanzhen TCP probe")
    parser.add_argument("--config", help="JSON file with panel, token, interval, timeout")
    parser.add_argument("--panel", help="Panel origin, for example https://example.workers.dev")
    parser.add_argument("--token", help="This machine's ingest token")
    parser.add_argument("--interval", type=float, default=10, help="Seconds between rounds; minimum 10")
    parser.add_argument("--timeout", type=float, default=5, help="TCP and HTTP timeout in seconds")
    parser.add_argument("--route-interval", type=float, default=1800, help="Seconds between TCP traceroute rounds")
    parser.add_argument("--once", action="store_true", help="Run one round and exit")
    args = parser.parse_args()
    config = load_config(args)
    panel = config["panel"].rstrip("/")
    token = config["token"]
    timeout = float(config.get("timeout", args.timeout))
    route_interval = float(config.get("route_interval", args.route_interval))
    if not panel.startswith(("http://", "https://")) or not token:
        raise SystemExit("需要 --panel 和 --token，或写入 config JSON。")
    traceroute_path = config.get("traceroute") or os.environ.get("J16_TRACEROUTE") or ""
    next_route = 0.0
    while True:
        interval = probe_interval(read_interval(args))
        try:
            paused, next_route = run_once(panel, token, timeout, route_interval, next_route, traceroute_path)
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


def run_once(panel, token, timeout, route_interval, next_route, traceroute_path=""):
    config = request_json(f"{panel}/api/probe/config", token, timeout=timeout)
    if config.get("paused"):
        print("probe paused")
        return True, next_route
    targets = config.get("targets") or []
    results = []
    for target in targets:
        ok, latency, probed = tcp_ping(target["host"], int(target.get("port") or 80), timeout)
        item = {"target_id": target["id"], "ok": ok, "method": "tcp"}
        if ok:
            item["latency_ms"] = round(latency, 3)
        if probed:
            item["probed_ip"] = probed
        results.append(item)
        state = f"{latency:.1f} ms" if ok else "fail"
        print(f"{target.get('isp')} {target['host']}:{target.get('port') or 80} {state}")
    payload = {}
    if results:
        payload["results"] = results
    purity = fetch_purity(timeout)
    if purity:
        payload["purity"] = purity
        print(f"ippure fraudScore={purity.get('fraudScore')} ip={purity.get('ip')}")
    else:
        print("ippure unavailable; latency report continues", file=sys.stderr)
    if payload:
        response = request_json(f"{panel}/api/ingest", token, payload, timeout=max(timeout, 10))
        print(f"ingest accepted={response.get('accepted')}")
    else:
        print("nothing to report", file=sys.stderr)
    if route_interval > 0 and time.time() >= next_route:
        status, routes = collect_routes(targets, timeout, traceroute_path)
        body = {"route_status": status}
        if routes:
            body["routes"] = routes
        route_response = request_json(f"{panel}/api/ingest", token, body, timeout=max(timeout, 20))
        print(f"route status={status} stored={route_response.get('routes')}")
        next_route = time.time() + max(60, route_interval)
    return False, next_route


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


_route_warned = False
TRACEROUTE_PATHS = ("/usr/sbin/traceroute", "/usr/bin/traceroute", "/sbin/traceroute", "/bin/traceroute")


def collect_routes(targets, timeout, traceroute_path=""):
    global _route_warned
    if not targets:
        return "empty", []
    binary, detected = locate_traceroute(traceroute_path)
    if detected != "ok":
        warn_route(detected)
        return detected, []
    routes = []
    modes = []
    for target in targets:
        hops, mode = tcp_trace(binary, target["host"], int(target.get("port") or 80), timeout)
        modes.append(mode)
        if not hops:
            continue
        routes.append({"target_id": target["id"], "hops": hops})
        print(f"route {target.get('isp')} hops={len(hops)}")
    if routes:
        return "ok", routes
    for status in ("permission", "unsupported", "missing_tool", "failed"):
        if status in modes:
            warn_route(status)
            return status, []
    return "empty", []


def warn_route(status):
    global _route_warned
    if _route_warned:
        return
    _route_warned = True
    messages = {
        "missing_tool": "traceroute 不存在。TCP 延迟继续上报。重新执行安装命令会尝试安装它。",
        "unsupported": "traceroute 不支持 TCP 模式（-T），没有改用 ICMP。延迟继续上报。",
        "permission": "traceroute 已找到，但没有权限做 TCP 探测。延迟继续上报。",
        "failed": "traceroute 已运行，但这次没有得到回程跳点。延迟继续上报。",
    }
    print(messages.get(status, status), file=sys.stderr)


def locate_traceroute(preferred=""):
    candidates = []
    if preferred:
        candidates.append(preferred)
    found = shutil.which("traceroute")
    if found:
        candidates.append(found)
    candidates.extend(TRACEROUTE_PATHS)
    seen = set()
    existing = []
    for candidate in candidates:
        path = candidate
        if "/" not in candidate:
            path = shutil.which(candidate)
        if not path or path in seen or not os.path.isfile(path) or not os.access(path, os.X_OK):
            continue
        seen.add(path)
        existing.append(path)
        if traceroute_accepts_tcp(path):
            return path, "ok"
    if existing:
        return existing[0], "unsupported"
    return None, "missing_tool"


def traceroute_accepts_tcp(path):
    try:
        completed = subprocess.run(
            [path, "--help"],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    text = f"{completed.stdout or ''}\n{completed.stderr or ''}"
    return re.search(r"(?m)(?:^|\s)-T(?:\s|,|$)", text) is not None


def tcp_trace(binary, host, port, timeout):
    command = [binary, "-T", "-p", str(port), "-w", "1", "-q", "1", "-m", "12", host]
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=max(12, timeout * 4),
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        print(f"traceroute {host}: {exc}", file=sys.stderr)
        return [], "failed"
    except OSError as exc:
        print(f"traceroute {host}: {exc}", file=sys.stderr)
        if exc.errno == 2:
            return [], "missing_tool"
        if exc.errno == 13:
            return [], "permission"
        return [], "failed"
    output = completed.stdout or ""
    lowered = f"{output}\n{completed.stderr or ''}".lower()
    hops = parse_traceroute(output)
    if hops:
        return hops, "ok"
    if "invalid option" in lowered or "unknown option" in lowered or "unrecognized option" in lowered or "illegal option" in lowered:
        print(f"traceroute 不支持 TCP 模式，跳过 {host}", file=sys.stderr)
        return [], "unsupported"
    if "operation not permitted" in lowered or "permission denied" in lowered or "not enough privileges" in lowered or "not superuser" in lowered or "must be root" in lowered:
        print(f"traceroute 没有权限，跳过 {host}", file=sys.stderr)
        return [], "permission"
    return [], "failed"


def parse_traceroute(text):
    hops = []
    for line in text.splitlines():
        match = re.match(r"^\s*(\d+)\s+(.*)$", line)
        if not match:
            continue
        hop = int(match.group(1))
        rest = match.group(2).strip()
        if not rest or set(rest.replace(" ", "")) <= {"*"}:
            hops.append({"hop": hop})
            continue
        asn = None
        asn_match = re.search(r"\[AS(\d+)\]", rest, re.I)
        if asn_match:
            asn = f"AS{asn_match.group(1)}"
            rest = rest.replace(asn_match.group(0), " ")
        rtt = None
        rtt_match = re.search(r"([0-9]+(?:\.[0-9]+)?)\s*ms", rest)
        if rtt_match:
            rtt = float(rtt_match.group(1))
        ip_match = re.search(r"(\d{1,3}(?:\.\d{1,3}){3})", rest)
        ip = ip_match.group(1) if ip_match else None
        name_match = re.match(r"([^\s(]+)", rest.strip())
        name = None
        if name_match and name_match.group(1) not in {ip, "*"}:
            name = name_match.group(1)
        item = {"hop": hop}
        if ip:
            item["ip"] = ip
        if name:
            item["name"] = name
        if asn:
            item["asn"] = asn
        if rtt is not None:
            item["rtt_ms"] = rtt
        hops.append(item)
    return hops


def fetch_purity(timeout):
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
