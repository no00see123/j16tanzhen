# j16tanzhen
轻量自托管的 VPS 三网延迟监控。各机探针上报电信、联通、移动延迟，面板展示近 3 天曲线，并识别回程线路（163/CN2、4837/9929、CMI/CMIN2）

这一版是面板骨架：每台机器的三条运营商曲线各自缩放，添加机器后可以直接复制安装命令，探测目标收成华南、华东、华北三个入口。延迟仍是 TCP 连接耗时，不是 ICMP。没有地图，也不会编造没有测到的线路。

## 页面

登录后可以：

- 添加机器：名称、公网 IPv4、检测端口（默认 443）、角色（直连 / 中转 / 落地）。创建后显示一条已经填好 `--panel` 和 `--token` 的安装命令，点一次即可复制。令牌只在这次创建时出现，库里仍然只存 SHA-256。
- 角色只改变页面侧重。直连突出延迟、抖动和新加坡晚间；中转同时看实测线路；落地先看纯净度和 ASN。智能 ASN 判断还没做，落地页只留说明。
- 共用 TCP 目标用一个入口下拉框：华南走广东，华东走上海，华北走北京，都是 `zstaticcdn.com` 的 TCP 名、端口 80。也可以改成自己的 `host:port`。
- 每台机器三张分车道曲线，共用时间轴和时间条。纵轴按这条线自己的常见延迟，尖峰单独标出，不会把稳定的线压扁。滚轮缩放，拖动平移，拖下面的时间条选择区间，双击回到近 3 天。阴影是新加坡时间 19:00–23:00。没有采样就留空，不画成 0 ms。
- ITDOG 链接仍是 `https://www.itdog.cn/tcping/公网IP:检测端口`。
- 回程线路只显示探针上报的跳点。能从跳点名称或 ASN 认出 163、CN2、4837、9929、CMI、CMIN2 才标出来，否则是未知。

纯净度仍由探针在 VPS 上请求 `https://my.ippure.com/v1/info` 后上报。Worker 不调用这个接口。还没有上报时显示「安装探针并上报后显示」。

## 部署后要设置的 Secret

在 Cloudflare 控制台打开这个 Worker 的 **Settings > Variables and Secrets**，新增 Secret：

| 名称 | 用途 |
| --- | --- |
| `PANEL_SECRET` | 面板登录和管理接口的口令。至少 16 个字符，请换成随机字符串。 |

不要把口令放进 `wrangler.jsonc`、前端或 Git。本地开发把 `.dev.vars.example` 复制为 `.dev.vars`。

## 迁移和 Git 部署

`0001` 是基础表，`0002` 加上公网地址、检测端口、纯净度和目标端口，`0003` 给已有机器补上角色（默认直连）并新增线路采样表。都是追加，不重建旧表。

Git 部署命令：

```bash
npx wrangler d1 migrations apply j16tanzhen --remote && npx wrangler deploy
```

本地：

```bash
npx wrangler d1 migrations apply j16tanzhen --local
npx wrangler dev
```

## 探针

`probe/j16probe.py` 只用 Python 3 标准库。默认每 60 秒对共用目标做 TCP 连接计时，并上报 IPpure。大约每 30 分钟，如果系统里已有 `traceroute`，再用 TCP 模式（`-T -p 端口`）采一次跳点。没有 traceroute，或它不支持 TCP 模式时，只跳过线路，延迟继续上报。安装命令本身不执行 apt。

需要线路采样时另行安装：

```bash
sudo apt-get install traceroute
```

添加机器后，页面上的安装命令类似：

```bash
curl -fsSL https://raw.githubusercontent.com/no00see123/j16tanzhen/main/probe/install.sh | bash -s -- \
  --panel https://<your-worker>.workers.dev \
  --token 'j16_...'
```

只跑一轮：

```bash
python3 probe/j16probe.py --panel https://<your-worker>.workers.dev --token 'j16_...' --once
```

这个仓库不会替你把探针装到某台 VPS 上。
