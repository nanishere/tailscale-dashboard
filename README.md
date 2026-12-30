# TailMesh — 原创 Tailscale 遥测与管理面板

独立设计的 **Tailscale 只读监控 + Taildrop 文件互传面板**（深色深墨炭黑 `#090C10` / 亮色暖灰 `#F4F5F7` + 青碧 `#14B8A6` 配色），单容器部署、零数据库、零构建前端。

- **概览（双区 Bento）**：左侧本机大号 IP、一键复制 IP / MagicDNS、直连/中继/离线统计；右侧实时上下行速率、**60 秒实时 SVG 折线图**与 ACL 自定义 STUN 速览；下方紧凑节点卡片网格。
- **设备**：按「本机 / 在线延迟升序 / 离线」排序，显示 Tailscale Machine Name、一键复制 IP / DNS、信号格色阶、搜索与 ACL 自定义 STUN 探测卡片。
- **拓扑（精密雷达遥测）**：HiDPI Canvas 极细同心圆刻度环、十字方位准星、外圈罗盘刻度与 45° 延迟标尺，胶囊节点按延迟对数径向分布，区分直连 / 经中继 / 对等中继 / 离线。
- **文件（Taildrop，唯一受控可写功能）**：拖拽/选择发送（临时中转文件发完即删）与收件箱下载 / 可选 `TAILDROP_SAVE_DIR` 保存到 NAS。
- **日志（只读事件流）**：内存环形缓冲最近 200 条事件（健康告警、上下线与链路切换、测速/STUN/Taildrop 事件），**不挂载 `docker.sock`、零落盘**。
- **设置**：三态主题（跟随系统 / 明亮 / 暗色）、自定义测速策略（`auto` 每 `X` 秒/分/时 或 `manual`）与自定义 STUN 探测。

## 双数据源支持

| 模式 | 触发环境变量 | 支持能力 |
| --- | --- | --- |
| **本机 Socket（推荐）** | 默认，挂载 `tailscaled.sock` | 完整功能（实时速率、disco ping、Taildrop、STUN、日志） |
| **Cloud API v2** | `TS_API_KEY`（可选 `TS_TAILNET`、`TS_SELF_HOSTNAME`） | 只读设备总览、搜索、一键复制 IP / MagicDNS、静态拓扑与同步事件日志（自动隐藏/降级实时速率、ping、STUN、Taildrop） |
| **Mock 演示** | `TS_MOCK=1` | 内置脱敏样例数据，全功能本地体验 |

## 只读与安全约束

- 监控接口仅调用本机 `tailscaled` Unix Socket 的只读接口：`GET /localapi/v0/status`、`POST /localapi/v0/ping?ip=<peer>&type=disco`（仅测速诊断，不修改任何 tailnet 配置）。
- 文件页仅调用 Taildrop 专用 LocalAPI（`GET /localapi/v0/file-targets`、`PUT /localapi/v0/file-put/...`、`GET/DELETE /localapi/v0/files/...`），只允许本 tailnet 内设备互传，不做通用文件管理器、不支持任意路径浏览。
- 不调用 Tailscale 云端 API，不使用 Auth Key，不记录或外发设备数据。
- 返回给前端的 JSON 已脱敏，不暴露 socket 路径、宿主机保存目录路径、AuthURL、MachineKey/NodeKey 或内部错误路径。
- `docker-compose.yml` 默认以 `:ro` 只读挂载 socket、`read_only: true`、`cap_drop: [ALL]`、`/tmp` 挂载 `tmpfs`（发送完即删）、非 root (`1000:1000`) 运行。

## 群晖 NAS 部署步骤

### 1. 确认 `tailscaled.sock` 的实际路径

由于 Tailscale 运行在名为 `tailscale` 的 Docker 容器中，先通过 SSH 登录群晖确认 socket 在宿主机上的真实位置：

```bash
# 查看容器挂载卷
docker inspect tailscale --format '{{json .Mounts}}'

# 常见路径检查（任一存在即可）
ls -la /var/run/tailscale/tailscaled.sock
ls -la /volume1/docker/tailscale/tailscaled.sock
```

如果 `tailscale` 容器内部生成了 socket 但未挂载到宿主机，请在 `tailscale` 容器的挂载配置中将容器内 `/var/run/tailscale` 或 `/tmp` 对应目录共享出来，再把真实宿主机路径写入 `.env` 或直接改 `docker-compose.yml`：

```bash
# 例如在同目录创建 .env
echo "TS_SOCKET_PATH=/volume1/docker/tailscale/tailscaled.sock" > .env
```

### 2. 检查非 root 读取权限

镜像默认以 `UID 1000 / GID 1000` 运行。请检查宿主机 socket 文件权限：

```bash
stat -c '%u:%g %a %n' /var/run/tailscale/tailscaled.sock
```

- 如果权限类似 `0666` 或归属允许 UID `1000` 访问，直接使用默认配置即可。
- 如果权限是 `srw------- 0:0`（仅 root 可读写）且遇到 `无法读取本机 Tailscale 状态`：
  - 优先给宿主机 `tailscaled.sock` 所在组放开对应 `group_add`；
  - 或在确认仅只读挂载 (`:ro`) 的前提下，取消 `docker-compose.yml` 中 `user: "0:0"` 的注释。

### 3. 启动容器

**方式 A：直接拉取 Docker Hub 预构建镜像（推荐）**

仓库已配置 GitHub Actions（`.github/workflows/docker-publish.yml`），推送到 `main` 或打 `v*` 标签会自动构建 `linux/amd64` 与 `linux/arm64` 双架构镜像。在群晖 `.env` 中填入镜像名后启动即可：

```bash
cat <<'EOF' > .env
TS_DASHBOARD_IMAGE=你的DockerHub用户名/tailscale-dashboard:latest
TS_SOCKET_PATH=/volume1/ssd_new/docker/tailscale/run/tailscaled.sock
EOF

docker compose pull
docker compose up -d
docker compose logs -f
```

**方式 B：在群晖本地源码构建**

```bash
docker compose up -d --build
docker compose logs -f
```

验证健康检查：

```bash
curl http://127.0.0.1:5253/healthz
```

## Lucky 反向代理说明（重要）

> **安全提醒**：文件页支持 Taildrop 上传与下载，敏感度明显高于纯只读监控页。**绝不要把 `5253` 端口直接暴露到公网 (`0.0.0.0:5253`)**，也不要在未开启登录验证的情况下反代该服务。本应用本身不含用户系统，必须在 Lucky 反代层强制开启 **Basic Auth / 登录验证** 与 HTTPS。

1. 默认 `docker-compose.yml` 仅绑定 `127.0.0.1:5253:5253`（若 Lucky 运行在 `host` 网络模式，直接反代 `http://127.0.0.1:5253` 即可）。
2. 若 Lucky 运行在桥接容器或其他主机，可将端口改为群晖内网 IP：`"192.168.31.168:5253:5253"`。
3. 在 Lucky 中添加 Web 服务子规则：
   - 前端域名：`ts.nas`（按你的实际域名配置）
   - 后端地址：`http://127.0.0.1:5253`（或 `http://192.168.31.168:5253`）
   - 开启 **Basic Auth / 登录验证** 与 HTTPS，且大文件上传建议调大反代超时与请求体上限（`MAX_UPLOAD_BYTES` 默认 `2147483648` 即 2 GiB）。

## 本地预览（Mock 脱敏数据）

无需真实 `tailscaled`，直接用内置的脱敏样例启动：

```bash
TS_MOCK=1 LISTEN_ADDR=127.0.0.1:5253 go run ./cmd/server
```

也可传入自定义脱敏 JSON：

```bash
TS_MOCK_FILE=./mock/status.sample.json go run ./cmd/server
```

## 常用测试与构建

```bash
go vet ./...
go test -v ./...
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o /tmp/tailscale-dashboard ./cmd/server
```
