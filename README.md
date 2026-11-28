# j16tanzhen
轻量自托管的 VPS 三网延迟监控。各机探针上报电信、联通、移动延迟，面板展示近 3 天曲线，并识别回程线路（163/CN2、4837/9929、CMI/CMIN2）

这一版是面板骨架：每台机器一张三网曲线，纵轴跟着常见延迟，安装命令收在机器上的折叠栏里，探测目标收成华南、华东、华北三个入口。延迟仍是 TCP 连接耗时，不是 ICMP。没有地图，也不会编造没有测到的线路。

## 页面

登录后可以：

- 添加机器：名称、公网 IPv4、检测端口（默认 443）、角色（直连 / 中转 / 落地）。每台机器有一个折叠的「安装命令」，里面是同一条已经填好 `--panel` 和 `--token` 的命令，可以之后再复制。上报校验仍用 SHA-256；明文只给已登录的面板用来重现这条命令。更早添加、当时没留下明文的机器，折叠栏里可以重新生成，那会换掉旧令牌，正在运行的探针要再用新命令安装。
- 角色决定 IP、回程和国际互联是否出现，延迟图三种角色都保留。直连显示 IP 纯净度、回程，以及国际互联。中转只显示回程，不显示 IP。落地只显示 IP 纯净度，不显示回程。国际互联还没有实测，所以只在直连上写明「还没有测量」，不编造线路或跳点。
- 共用 TCP 目标用一个入口下拉框：华南走广东，华东走上海，华北走北京，都是 `zstaticcdn.com` 的 TCP 名、端口 80。也可以改成自己的 `host:port`。
- 每台机器一张图，电信、联通、移动是三条连续的线。横轴从已有采样长出来，最长 3 天，时间刻度按间隔标在图下，不会叠成一团。纵轴跟着常见延迟，大约到较高那条线中位数的两倍，所以两百毫秒附近和更低的稳定线仍然有高度。超出这个范围的尖峰标在顶边，只写出少数几个实际数值，不把整张图拉到峰值。需要看全部高度时点「完整纵轴」。滚轮缩放，拖动平移，下方时间条选择区间。阴影是新加坡时间 19:00–23:00。没有采样就留空，不画成 0 ms。
- 每台机器可以暂停探测，之后再继续。暂停后探针不再上报，也不再做纯净度和线路测试。
- ITDOG 链接仍是 `https://www.itdog.cn/tcping/公网IP:检测端口`。
- 回程用 [backtrace](https://github.com/zhanghanyun/backtrace) v1.0.8 的 12 行结果：北京、上海、广州、成都，各看电信、联通、移动。页面照程序输出的目标 IP 和线路文字显示，包括「测试超时」。不编造跳点。没有 ICMP 权限时会说明，不会写成「没有 traceroute」。

纯净度仍由探针在 VPS 上请求官方接口 `https://my.ippure.com/v1/info` 后上报。探针一启动就会做第一次查询。Worker 不调用这个接口，也不使用非官方的按 IP 查询接口。页面显示 IP、欺诈分数、住宅/广播、ASN，以及国家和城市。不显示邮编、时区或省州。这个接口没有人机分数，页面也不编造。

## 部署后要设置的 Secret

`PANEL_SECRET` 必须是生产环境的 **Runtime Secret（密钥）**，加在 Worker 的 Settings → Variables and Secrets 里。不要把它建成明文变量，也不要建成只在构建时可见的 Build variable。

| 名称 | 用途 |
| --- | --- |
| `PANEL_SECRET` | 面板登录和管理接口的口令。至少 16 个字符，请换成随机字符串。 |

`wrangler.jsonc` 里写了 `keep_vars: true` 和 `secrets.required` 里的 `PANEL_SECRET`。明文的仪表盘变量会在 `npx wrangler deploy` 时被保留；密钥本身部署不会删掉。如果生产环境还没有这个密钥，部署会直接失败，而不会发布一个打开就报 `secret_not_configured` 的 Worker。设成密钥之后，以后的生产构建会继续用它，不用每次合并再填一次。

不要把口令的值写进 `wrangler.jsonc`、前端、Git 或说明文档。本地开发把 `.dev.vars.example` 复制为 `.dev.vars`。

## 迁移和 Git 部署

`0001` 到 `0003` 是已有的表。`0004` 给机器加上暂停开关、纯净度原文和线路探测状态。`0005` 给上报令牌加一列明文，方便面板再次显示同一条安装命令。都是追加，不重建旧表，也不清历史数据。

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

`probe/j16probe.py` 只用 Python 3 标准库。默认每 10 秒对共用目标做 TCP 连接计时，并上报 IPpure。第一次运行就会做纯净度查询，并运行一次本地的 backtrace；之后大约每 30 分钟再测一次回程。延迟继续上报。

页面上的安装命令仍是一条 curl|bash，不会把 apt 或上游 `install.sh` 拼进这一行。`install.sh` 按机器架构下载 [backtrace](https://github.com/zhanghanyun/backtrace) v1.0.8（2025-06-10，MIT）的官方压缩包，校验附带的 `.md5`，把可执行文件放在 `~/.j16tanzhen/backtrace`，不写到 `/usr/bin`，安装时也不运行它。这个上游程序每次运行会请求 `http://ipinfo.io`，并访问 `https://hitscounter.dev`。它用原始 ICMP，通常需要 root 或 `cap_net_raw`。下载失败时脚本会另外打印一条对应架构的 curl 命令。

Cloudflare Workers 免费额度是账号下所有 Worker 每天 10 万次请求，UTC 午夜重置，超出是 Error 1027。静态页面不算，上报和面板接口算。10 秒间隔适合自己几台机器；不要改成 5 秒。面板大约每 60 秒拉一次数据，避免开着页面把额度打满。自托管时可以在安装命令里加 `--interval 30` 放慢。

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

已经装过探针时，再执行同一条安装命令会停掉旧进程，再用刚下载的代码启动。不需要先手动 kill。

这个仓库不会替你把探针装到某台 VPS 上。
