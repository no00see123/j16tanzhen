# j16tanzhen
轻量自托管的 VPS 三网延迟监控。各机探针上报电信、联通、移动延迟，面板展示近 3 天曲线，并识别回程线路（163/CN2、4837/9929、CMI/CMIN2）

这一版是面板的第一步：D1 表、同源 Worker API，以及一个中文静态页。还没有 VPS 探针安装器，没有自定义域名，也没有路由、traceroute、回程线路识别或地图。

## 这一版做什么

- 同一台 Worker 提供页面和 `/api`。页面每分钟轮询，不使用 WebSocket。
- 机器纵向排列，每台一张图，电信、联通、移动三条曲线。时间范围固定为近 3 天，所有图共用这一段时间和同一个纵轴。
- 可切换总览表。显示失败率、最后更新时间和离线/缺口状态。失败率用失败次数除以总次数。
- 采样按 5 分钟桶存在 D1 里，记录次数、失败次数、最小/平均/最大延迟。最大延迟用来保留短时尖峰。缺失的桶是缺口，不会画成 0 ms。
- 三种情况分开显示：探针上报了但目标 ping 失败；探针超过 15 分钟没有上报；近 3 天没有历史采样。
- 时间以 UTC 存储，页面用浏览器本地时区显示。
- 所有机器共用一组探测目标，存在数据库里，不写死在源码中。上报里如果带了实际探测到的 IP，会记在对应时间桶上。
- 每台机器有自己的上报令牌。库里只存 SHA-256，明文只在登记时返回一次。令牌只能给这台机器写数据，不能登录面板。
- 面板是单人使用的。访问口令是 Worker Secret `PANEL_SECRET`，不会写进仓库或前端文件。
- 每小时第 15 分的 Cron 删除超过 3 天的测量行。

## 部署后要设置的 Secret

在 Cloudflare 控制台打开这个 Worker 的 **Settings > Variables and Secrets**，新增 Secret：

| 名称 | 用途 |
| --- | --- |
| `PANEL_SECRET` | 面板登录和管理接口的口令。至少 16 个字符，请换成随机字符串。 |

不要把口令放进 `wrangler.jsonc`、前端或 Git。本地开发把 `.dev.vars.example` 复制为 `.dev.vars` 后填写，`.dev.vars` 已被 gitignore。

上报令牌不是这个 Secret。登记机器时接口会返回一次，由你自己保存。

## 迁移和 Git 部署

迁移文件在 `migrations/`。`wrangler.jsonc` 里现有的 D1 绑定已加上 `migrations_dir`。

Cloudflare Git 部署命令目前是 `npx wrangler deploy`。它会发布 Worker、静态资源和 Cron，**不会执行 D1 SQL**。要让每次 Git 部署都先应用未执行的迁移，把控制台里的部署命令改成：

```bash
npx wrangler d1 migrations apply j16tanzhen --remote && npx wrangler deploy
```

非交互环境会跳过确认，已经应用过的文件不会再执行。如果暂时不改部署命令，合并后需要在已登录 Wrangler 的机器上执行一次：

```bash
npx wrangler d1 migrations apply j16tanzhen --remote
```

表还没建好时，接口会返回 `database_error`。

本地：

```bash
npx wrangler d1 migrations apply j16tanzhen --local
npx wrangler dev
npx wrangler deploy
```

## 管理接口

先用面板口令换 Cookie。下面的地址换成你自己的 Worker 地址，不要把真实口令写进仓库。

```bash
curl -c panel.txt -H 'content-type: application/json' \
  -d '{"secret":"YOUR_PANEL_SECRET"}' \
  https://<your-worker>.workers.dev/api/session

curl -b panel.txt -H 'content-type: application/json' \
  -d '{"name":"vps-a"}' \
  https://<your-worker>.workers.dev/api/admin/machines
```

登记成功时返回的 `token` 只出现这一次。

共用目标每个运营商最多一个。`host` 由你自己填写，下面的 `example.com` 只是格式示例：

```bash
curl -b panel.txt -X PUT -H 'content-type: application/json' \
  -d '{"targets":[{"isp":"telecom","label":"电信","host":"example.com"},{"isp":"unicom","label":"联通","host":"example.com"},{"isp":"mobile","label":"移动","host":"example.com"}]}' \
  https://<your-worker>.workers.dev/api/admin/targets
```

`isp` 只能是 `telecom`、`unicom` 或 `mobile`。

## 探针上报

探针还不在这个仓库里。以后的探针对本机令牌发：

```bash
curl -H 'authorization: Bearer MACHINE_TOKEN' -H 'content-type: application/json' \
  -d '{"results":[{"target_id":"TARGET_ID","ok":true,"latency_ms":42,"probed_ip":"203.0.113.10"},{"target_id":"OTHER_TARGET_ID","ok":false}]}' \
  https://<your-worker>.workers.dev/api/ingest
```

`203.0.113.10` 是文档用的测试地址，不是预置目标。`ok` 为 false 时不要带 `latency_ms`。一次请求里的结果都算同一次上报；失败会计入失败次数，但不会记成 0 ms。

自定义域名和探针安装留到后面。
