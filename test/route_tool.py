import importlib.util
import json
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


SAMPLE = """\x1b[92m国家: \x1b[0mSG
项目地址: https://github.com/zhanghanyun/backtrace
北京电信 219.141.140.10  \x1b[1;97m电信163  [普通线路]\x1b[0m
北京联通 202.106.195.68  \x1b[1;97m联通4837 [普通线路]\x1b[0m
北京移动 221.179.155.161 \x1b[1;94m移动CMIN2[优质线路]\x1b[0m
上海电信 202.96.209.133  \x1b[1;95m电信CN2  [优质线路]\x1b[0m
上海联通 210.22.97.1     \x1b[1;93m联通9929 [优质线路]\x1b[0m
上海移动 211.136.112.200 \x1b[1;97m移动CMI  [普通线路]\x1b[0m
广州电信 58.60.188.222   \x1b[1;91m测试超时\x1b[0m
广州联通 210.21.196.6    \x1b[1;97m联通4837 [普通线路]\x1b[0m
广州移动 120.196.165.24  \x1b[1;97m移动CMI  [普通线路]\x1b[0m
成都电信 61.139.2.69     \x1b[1;97m电信163  [普通线路]\x1b[0m
成都联通 119.6.6.6       \x1b[1;97m联通4837 [普通线路]\x1b[0m
成都移动 211.137.96.205  \x1b[1;97m移动CMI  [普通线路]\x1b[0m
"""


def write_script(directory, body):
    path = Path(directory) / "backtrace"
    path.write_text("#!/bin/sh\n" + body, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IEXEC)
    return str(path)


class RouteToolTest(unittest.TestCase):
    def test_parse_strips_ansi_and_keeps_twelve_results(self):
        rows = probe.parse_backtrace(SAMPLE)
        self.assertEqual(len(rows), 12)
        self.assertEqual(rows[0], {"city": "北京", "isp": "telecom", "ip": "219.141.140.10", "result": "电信163  [普通线路]"})
        self.assertEqual(rows[3]["result"], "电信CN2  [优质线路]")
        self.assertEqual(rows[6]["result"], "测试超时")
        self.assertTrue(all("hop" not in row for row in rows))
        self.assertNotIn("\x1b", json.dumps(rows))

    def test_parser_does_not_invent_missing_cities(self):
        rows = probe.parse_backtrace("北京电信 219.141.140.10  电信163  [普通线路]\n这不是一行结果\n")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["city"], "北京")

    def test_missing_binary_is_not_called_traceroute(self):
        status, rows = probe.collect_backtrace("/tmp/j16-does-not-exist-backtrace")
        self.assertEqual(status, "missing_tool")
        self.assertEqual(rows, [])

    def test_icmp_permission_is_not_a_line_label(self):
        with tempfile.TemporaryDirectory() as directory:
            binary = write_script(
                directory,
                """echo '北京电信 219.141.140.10  listen ip4:icmp: operation not permitted'
echo '上海联通 210.22.97.1  socket: permission denied'
exit 1
""",
            )
            status, rows = probe.collect_backtrace(binary)
            self.assertEqual(status, "permission")
            self.assertEqual(rows, [])


class InstallScriptTest(unittest.TestCase):
    def test_installer_prints_one_command_without_running_apt(self):
        script = ROOT / "probe" / "install.sh"
        app = (ROOT / "public" / "app.js").read_text(encoding="utf-8")
        command = app.split("function installCommand", 1)[1].split("}", 1)[0]
        self.assertIn("curl -fsSL", command)
        self.assertNotIn("apt", command)
        self.assertNotIn("yum", command)
        self.assertNotIn("backtrace/main/install.sh", command)
        arch = subprocess.check_output(
            ["bash", "-c", 'source "$1"; J16_MACHINE_ARCH=x86_64 backtrace_arch', "bash", str(script)],
            text=True,
        ).strip()
        self.assertEqual(arch, "amd64")
        arm = subprocess.check_output(
            ["bash", "-c", 'source "$1"; J16_MACHINE_ARCH=aarch64 backtrace_arch', "bash", str(script)],
            text=True,
        ).strip()
        self.assertEqual(arm, "arm64")
        result = subprocess.run(
            ["bash", "-c", 'source "$1"; J16_SKIP_BACKTRACE=1 J16_MACHINE_ARCH=x86_64 ensure_backtrace', "bash", str(script)],
            text=True,
            capture_output=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip(), "")
        self.assertNotIn("install.sh", result.stderr)
        self.assertNotIn("apt-get", result.stderr)
        self.assertIn(
            "curl -fsSL 'https://github.com/zhanghanyun/backtrace/releases/download/v1.0.8/backtrace-linux-amd64.tar.gz'",
            result.stderr,
        )

    def test_piped_stdin_reaches_main_and_source_does_not(self):
        script = ROOT / "probe" / "install.sh"
        piped = subprocess.run(
            ["bash", "-c", 'cat "$1" | bash -s -- --help', "bash", str(script)],
            text=True,
            capture_output=True,
        )
        self.assertNotIn("BASH_SOURCE", piped.stderr)
        self.assertNotIn("unbound variable", piped.stderr)
        self.assertIn("未知参数", piped.stderr)
        self.assertNotEqual(piped.returncode, 0)

        direct = subprocess.run(["bash", str(script)], text=True, capture_output=True)
        self.assertIn("用法:", direct.stderr)
        self.assertNotIn("unbound variable", direct.stderr)

        sourced = subprocess.run(
            ["bash", "-c", 'source "$1"; echo SOURCED_OK', "bash", str(script)],
            text=True,
            capture_output=True,
        )
        self.assertEqual(sourced.returncode, 0)
        self.assertIn("SOURCED_OK", sourced.stdout)
        self.assertNotIn("用法:", sourced.stderr)
        self.assertNotIn("未知参数", sourced.stderr)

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
