# j16tanzhen
轻量自托管的 VPS 三网延迟监控。各机探针上报电信、联通、移动延迟，面板展示近 3 天曲线，并识别回程线路（163/CN2、4837/9929、CMI/CMIN2）

这一版可以在页面上登录、添加机器、选择地区 TCP 探测目标，并看到机器列表。延迟是 TCP 连接耗时，不是 ICMP。还没有自定义域名、traceroute、回程线路识别或地图。

## 页面

登录后可以：

- 添加机器：名称、公网 IPv4、本机检测端口（默认 443）。上报令牌只在添加成功时显示一次，带复制按钮。库里只存 SHA-256。
- 删除机器。测量记录和令牌一起删除。
- 设置三家运营商共用的 TCP 目标。点省份会一次填入该省的电信、联通、移动主机，端口 80；也可以自己改 `host:port` 再保存。
- 每台机器列出公网地址、ITDOG TCP Ping 链接、纯净度，以及近 3 天曲线或空状态。没有采样时留空，不画成 0 ms。
- ITDOG 链接是 `https://www.itdog.cn/tcping/公网IP:检测端口`，在新标签打开。

地区按钮按华南、华东、华北、华中、西南、西北、东北和直辖市分组。主机只用 `zstaticcdn.com` 的 TCP 探测名，格式是 `{省份代码}-{ct|cu|cm}-v4.ip.zstaticcdn.com:80`。这些节点只做 TCP，不要对它们发 ICMP。广东是 `gd-ct` / `gd-cu` / `gd-cm`。

纯净度不由 Worker 自己去查。探针在 VPS 上请求官方接口 `https://my.ippure.com/v1/info`，再把 `fraudScore`、`isResidential`、`isBroadcast`、`ip`、`asn`、`asOrganization` 随上报写入。分数越低越干净，0–25 记为较干净。还没有上报时显示「安装探针并上报后显示」，不会编造分数。

## 部署后要设置的 Secret

在 Cloudflare 控制台打开这个 Worker 的 **Settings > Variables and Secrets**，新增 Secret：

| 名称 | 用途 |
| --- | --- |
| `PANEL_SECRET` | 面板登录和管理接口的口令。至少 16 个字符，请换成随机字符串。 |

不要把口令或上报令牌放进 `wrangler.jsonc`、前端或 Git。本地开发把 `.dev.vars.example` 复制为 `.dev.vars` 后填写，`.dev.vars` 已被 gitignore。

## 迁移和 Git 部署

迁移文件在 `migrations/`。`0001` 是原来的表，`0002` 给机器加上公网地址、检测端口和纯净度字段，给目标加上端口（默认 80）。已有表不会删掉重建。

Cloudflare Git 部署命令如果仍是 `npx wrangler deploy`，它会发布 Worker、页面和 Cron，但不会执行 D1 SQL。要在同一次部署里应用迁移，把部署命令改成：

```bash
npx wrangler d1 migrations apply j16tanzhen --remote && npx wrangler deploy
```

如果暂时不改部署命令，合并后在已登录 Wrangler 的机器上执行一次：

```bash
npx wrangler d1 migrations apply j16tanzhen --remote
```

本地：

```bash
npx wrangler d1 migrations apply j16tanzhen --local
npx wrangler dev
```

## 探针

探针是 `probe/j16probe.py`，只用 Python 3 标准库。它读取面板上的共用目标，对每个 `host:port` 做 TCP 连接计时，再从本机调用 IPpure 官方「我的 IP」接口，最后 POST `/api/ingest`。令牌只能给对应的那一台机器写数据。

合并进 `main` 之后，在 VPS 上安装并后台运行：

```bash
curl -fsSL https://raw.githubusercontent.com/no00see123/j16tanzhen/main/probe/install.sh | bash -s -- \
  --panel https://<your-worker>.workers.dev \
  --token 'j16_...'
```

令牌是添加机器时显示的那一串。脚本把配置写到 `~/.j16tanzhen/config.json`（权限 600），不额外安装依赖。日志在 `~/.j16tanzhen/probe.log`。停止：

```bash
kill "$(cat ~/.j16tanzhen/probe.pid)"
```

只跑一轮可以：

```bash
python3 probe/j16probe.py --panel https://<your-worker>.workers.dev --token 'j16_...' --once
```

这个仓库不会替你把探针装到某台 VPS 上。
