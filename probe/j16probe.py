#!/usr/bin/env python3
"""TCP-ping shared panel targets from this machine and report IPpure.

Uses the Python 3 standard library only. Latency is a TCP connect to the
target port, not ICMP. IPpure is queried from this host so the score is the
VPS egress address, not the panel's.
"""

import argparse
import json
import socket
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
    parser.add_argument("--interval", type=float, default=60, help="Seconds between rounds")
    parser.add_argument("--timeout", type=float, default=5, help="TCP and HTTP timeout in seconds")
    parser.add_argument("--once", action="store_true", help="Run one round and exit")
    args = parser.parse_args()
    config = load_config(args)
    panel = config["panel"].rstrip("/")
    token = config["token"]
    interval = float(config.get("interval", args.interval))
    timeout = float(config.get("timeout", args.timeout))
    if not panel.startswith(("http://", "https://")) or not token:
        raise SystemExit("需要 --panel 和 --token，或写入 config JSON。")
    while True:
        try:
            run_once(panel, token, timeout)
        except Exception as exc:
            print(f"probe round failed: {exc}", file=sys.stderr)
        if args.once:
            return
        time.sleep(max(5, interval))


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
    return data


def run_once(panel, token, timeout):
    config = request_json(f"{panel}/api/probe/config", token, timeout=timeout)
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
    if not payload:
        print("nothing to report", file=sys.stderr)
        return
    response = request_json(f"{panel}/api/ingest", token, payload, timeout=max(timeout, 10))
    print(f"ingest accepted={response.get('accepted')}")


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
    return {
        "ip": data.get("ip"),
        "fraudScore": data.get("fraudScore"),
        "isResidential": data.get("isResidential"),
        "isBroadcast": data.get("isBroadcast"),
        "asn": data.get("asn"),
        "asOrganization": data.get("asOrganization"),
    }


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
