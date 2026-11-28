import importlib.util
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("j16probe", ROOT / "probe" / "j16probe.py")
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)


def write_traceroute(directory, body):
    path = Path(directory) / "traceroute"
    path.write_text("#!/bin/sh\n" + body, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IEXEC)
    return str(path)


class RouteToolTest(unittest.TestCase):
    def test_missing_tool_is_not_confused_with_other_failures(self):
        binary, status = probe.locate_traceroute("/tmp/j16-does-not-exist-traceroute")
        self.assertIsNone(binary)
        self.assertEqual(status, "missing_tool")
        status, routes = probe.collect_routes([{"id": "t", "host": "203.0.113.10", "port": 80, "isp": "telecom"}], 1, "/tmp/j16-does-not-exist-traceroute")
        self.assertEqual(status, "missing_tool")
        self.assertEqual(routes, [])

    def test_unsupported_flag_is_not_reported_as_missing(self):
        with tempfile.TemporaryDirectory() as directory:
            binary = write_traceroute(directory, 'echo "Usage: traceroute [-t ttl] host"\nexit 0\n')
            found, status = probe.locate_traceroute(binary)
            self.assertEqual(found, binary)
            self.assertEqual(status, "unsupported")
            reported, routes = probe.collect_routes([{"id": "t", "host": "203.0.113.10", "port": 80, "isp": "telecom"}], 1, binary)
            self.assertEqual(reported, "unsupported")
            self.assertEqual(routes, [])

    def test_permission_failure_stays_permission_and_invents_no_hops(self):
        with tempfile.TemporaryDirectory() as directory:
            binary = write_traceroute(
                directory,
                """if [ "$1" = "--help" ]; then echo "  -T  Use TCP SYN for probes"; exit 0; fi
echo "traceroute: socket: Operation not permitted" >&2
exit 1
""",
            )
            reported, routes = probe.collect_routes([{"id": "t", "host": "203.0.113.10", "port": 80, "isp": "telecom"}], 1, binary)
            self.assertEqual(reported, "permission")
            self.assertEqual(routes, [])
            hops = probe.parse_traceroute("traceroute: socket: Operation not permitted\n")
            self.assertEqual(hops, [])

    def test_real_hops_are_kept_and_not_padded(self):
        with tempfile.TemporaryDirectory() as directory:
            binary = write_traceroute(
                directory,
                """if [ "$1" = "--help" ]; then echo "  -T  Use TCP SYN for probes"; exit 0; fi
printf '%s\\n' 'traceroute to example (203.0.113.10), 12 hops max' ' 1  10.0.0.1  1.5 ms' ' 2  *'
""",
            )
            reported, routes = probe.collect_routes([{"id": "t", "host": "203.0.113.10", "port": 80, "isp": "telecom"}], 1, binary)
            self.assertEqual(reported, "ok")
            self.assertEqual(len(routes), 1)
            hops = routes[0]["hops"]
            self.assertEqual([hop["hop"] for hop in hops], [1, 2])
            self.assertEqual(hops[0]["ip"], "10.0.0.1")
            self.assertNotIn("ip", hops[1])


class InstallScriptTest(unittest.TestCase):
    def test_installer_prints_one_command_without_running_apt(self):
        script = ROOT / "probe" / "install.sh"
        app = (ROOT / "public" / "app.js").read_text(encoding="utf-8")
        command = app.split("function installCommand", 1)[1].split("}", 1)[0]
        self.assertIn("curl -fsSL", command)
        self.assertNotIn("apt", command)
        self.assertNotIn("yum", command)
        with tempfile.TemporaryDirectory() as directory:
            good = Path(directory) / "good"
            good.mkdir()
            write_traceroute(good, 'if [ "$1" = "--help" ]; then echo "  -T  Use TCP SYN"; exit 0; fi\nexit 0\n')
            found = subprocess.check_output(
                ["bash", "-c", 'source "$1"; J16_TRACEROUTE_PATHS="$2" find_tcp_traceroute', "bash", str(script), str(good / "traceroute")],
                text=True,
            ).strip()
            self.assertEqual(found, str(good / "traceroute"))
            result = subprocess.run(
                ["bash", "-c", 'source "$1"; J16_SKIP_PKG=1 J16_TRACEROUTE_PATHS="$2" ensure_traceroute', "bash", str(script), str(directory) + "/missing"],
                text=True,
                capture_output=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout.strip(), "")
            lines = [line for line in result.stderr.splitlines() if line.startswith("sudo ")]
            self.assertEqual(lines, ["sudo apt-get update && sudo apt-get install -y traceroute"])

    def test_purity_display_keeps_score_and_drops_postal_timezone_region(self):
        app = (ROOT / "public" / "app.js").read_text(encoding="utf-8")
        fn = app.split("function purityLines", 1)[1].split("function purityBand", 1)[0]
        self.assertIn("fraud_score", fn)
        self.assertIn("country", fn)
        self.assertIn("city", fn)
        self.assertNotIn("postal", fn)
        self.assertNotIn("timezone", fn)
        self.assertNotIn("region", fn)
        self.assertNotIn("人机", fn)

    def test_role_visibility(self):
        app = (ROOT / "public" / "app.js").read_text(encoding="utf-8")
        card = app.split("function machineCard", 1)[1].split("function showsPurity", 1)[0]
        self.assertIn("showsPurity", card)
        self.assertIn("showsRoute", card)
        self.assertIn("showsInterconnect", card)
        rules = app.split("function showsPurity", 1)[1].split("function interconnectHtml", 1)[0]
        self.assertIn('role !== "relay"', rules)
        self.assertIn('role !== "landing"', rules)
        self.assertIn('role === "direct"', rules)
        placeholder = app.split("function interconnectHtml", 1)[1].split("function routeHtml", 1)[0]
        self.assertIn("还没有国际互联测量", placeholder)
        self.assertNotIn("人机", placeholder)


if __name__ == "__main__":
    unittest.main()
