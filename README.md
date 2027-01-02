# TailMesh

TailMesh 是一个单容器部署的 Tailscale 监控面板，附带 Taildrop 文件收发功能。后端用 Go 标准库编写，前端为静态资源内嵌进二进制，不需要数据库，也不需要额外构建步骤。

它只负责查看状态和收发 Taildrop 文件，不会修改任何 tailnet 配置（子网、出口节点、MagicDNS、SSH 和 ACL 都不动）。

## 界面与功能

顶栏保留 4 个主视图：概览、设备、拓扑、文件。右上角只有一个菜单按钮（`☰`），里面放了日志、设置、隐私打码和主题切换（跟随系统、明亮、暗色）。

- 概览：左侧显示本机 Tailscale IP、Machine Name、一键复制 IP/MagicDNS 和节点数量统计；右侧显示实时上下行速率、最近 60 秒 SVG 折线图以及 ACL 自定义 STUN 延迟；下方是设备卡片网格。
- 设备：按本机、在线（延迟升序）、离线排序，带搜索框、信号格、一键复制 IP/MagicDNS，以及 ACL 自定义 STUN 节点探测入口。
- 拓扑：用 HiDPI Canvas 画同心圆刻度环和 45° 延迟标尺，设备按延迟对数分布在半径上，用颜色和线型区分直连、经中继、对等中继和离线。
- 文件：唯一的可写页面，走 Tailscale Taildrop 在本 tailnet 设备间传文件。支持拖拽或点击选择文件发送（中转文件写入 `/tmp`，发完即删），以及查看待接收列表并下载到本地浏览器；可选配置 `TAILDROP_SAVE_DIR` 后会出现"保存到 NAS"按钮。
- 日志：内存环形缓冲保存最近 200 条事件（健康告警、上下线与链路变化、测速、STUN 和 Taildrop 记录），不挂载 `docker.sock`，也不落盘。
- 设置：切换主题，设置自动测速周期（每 X 秒、分钟或小时）或改为手动测速，也可以单独触发自定义 STUN 探测。

## 三种运行模式

| 模式 | 触发方式 | 可用功能 |
| --- | --- | --- |
| 本机 Socket（默认） | 挂载 `tailscaled.sock` 所在目录 | 全部功能（实时速率、disco ping、Taildrop、STUN、事件日志） |
| Cloud API v2 | 设置 `TS_API_KEY`（可选 `TS_TAILNET`、`TS_SELF_HOSTNAME`） | 设备列表、搜索、一键复制、静态拓扑、定时同步事件日志；自动关闭实时速率、ping、STUN 和 Taildrop |
| Mock 演示 | 设置 `TS_MOCK=1` 或 `TS_MOCK_FILE` | 使用内置或指定的脱敏 JSON 在本地预览完整界面 |

默认本机 Socket 模式下不调用 Tailscale 云端 API，也不需要任何 API Key。只有你主动填写 `TS_API_KEY` 时，后端才会请求 Tailscale Cloud API v2。

## 只读接口与安全边界

本机 Socket 模式下，监控和拓扑只调用以下只读或诊断接口：

- `GET /localapi/v0/status`：读取本机和各节点状态、连接方式与收发字节数。
- `GET /localapi/v0/derpmap`：发现 ACL 中配置的自定义 STUN/DERP 区域。
- `POST /localapi/v0/ping?ip=<peer>&type=disco`：对在线节点做 disco 测速，不改配置。

文件页只调用 Taildrop 专用接口：`GET /localapi/v0/file-targets`、`PUT /localapi/v0/file-put/<target>/<name>`、`GET /localapi/v0/files/`、`GET /localapi/v0/files/<name>` 和 `DELETE /localapi/v0/files/<name>`。它只允许和自己 tailnet 内的设备互传，不支持任意路径浏览。

其他安全措施：

- 返回给前端的 JSON 不包含 socket 路径、宿主机保存目录、AuthURL、MachineKey/NodeKey 或内部报错路径。
- `docker-compose.yml` 默认以 `:ro` 只读挂载 socket 所在目录，`read_only: true`，`cap_drop: [ALL]`，开启 `no-new-privileges:true`，`/tmp` 使用 `tmpfs` 内存盘，进程以非 root（`1000:1000`）运行。
- 上传并发限制为 2 路，超过返回 HTTP 429，磁盘或内存盘空间不足时返回 HTTP 507。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LISTEN_ADDR` | `:5253` | 服务监听地址和端口 |
| `TS_SOCKET` | `/var/run/tailscale/tailscaled.sock` | 本机 `tailscaled.sock` 在容器内的路径 |
| `TS_API_KEY` | 空 | 填入后切换为 Cloud API v2 模式（不需要挂载 socket） |
| `TS_TAILNET` | `-` | Cloud API 模式下指定的 tailnet 名称 |
| `TS_SELF_HOSTNAME` | 空 | Cloud API 模式下用于标记本机节点的主机名 |
| `MAX_UPLOAD_BYTES` | `2147483648` | Taildrop 单文件上传上限（字节，默认 2 GiB） |
| `TAILDROP_SAVE_DIR` | 空 | 容器内保存目录，留空时隐藏"保存到 NAS"按钮 |
| `CONFIG_DIR` | `/config` | 配置持久化目录（保存 `prefs.json`），设为空可关闭落盘；未挂载可写卷时仍会从浏览器缓存自动恢复 |
| `PING_MODE` | `auto` | 默认测速模式：`auto` 或 `manual` |
| `PING_INTERVAL` | `60s` | 默认自动测速间隔，例如 `60s`、`5m`、`1h` |
| `TS_MOCK` | 空 | 设为 `1` 时启用内置脱敏演示数据 |
| `TS_MOCK_FILE` | 空 | 指定本地脱敏 JSON 文件作为演示数据 |

## Docker 部署

### 1. 确认 `tailscaled.sock` 所在目录

- 宿主机直接安装的 Tailscale，socket 目录通常是 `/var/run/tailscale`。
- Docker 容器运行的 Tailscale，可以先查看它的挂载点：

```bash
docker inspect tailscale --format '{{json .Mounts}}'
```

确认宿主机上包含 `tailscaled.sock` 的目录（例如 `/var/run/tailscale` 或容器映射到宿主机的 run 目录）。`docker-compose.yml` 挂载的是父目录而不是单个 `.sock` 文件，这样 `tailscale` 重启导致 inode 变化后，面板不会断连。如果 `tailscale` 容器没有把 socket 目录映射到宿主机，先在它的 compose 文件里加上对应 volume 并重启。

使用 Cloud API v2 模式时，可以直接跳过 socket 目录和权限检查，在 `.env` 里填写 `TS_API_KEY`，并注释掉 `docker-compose.yml` 中挂载 socket 目录的那一行。

### 2. 检查目录与 socket 权限

镜像默认以 `UID 1000 / GID 1000` 运行。查看目标目录和 socket 的权限：

```bash
ls -la /var/run/tailscale/
```

如果 `tailscaled.sock` 是 `srw------- root:root`，可以先尝试用 `group_add` 授予读权限；实在不行再在仅只读挂载（`:ro`）的前提下取消 `docker-compose.yml` 中 `user: "0:0"` 的注释。在群晖等带 ACL 的 NAS 上，如果 `tailscaled.sock` 本身是 `srw-rw-rw-` 但父目录显示为 `d---------+`，执行 `chmod 755 <socket目录>` 放开遍历权限即可。

### 3. 启动服务

仓库配置了 `.github/workflows/docker-publish.yml`，代码推送到 `main` 或打 `v*` 标签会自动构建 `linux/amd64` 和 `linux/arm64` 镜像到 Docker Hub（仅修改文档或示例配置不会触发构建）。复制 `.env.example` 为 `.env`，按需修改 `TS_DASHBOARD_IMAGE` 和 `TS_SOCKET_DIR` 后启动：

```bash
cp .env.example .env
# 编辑 .env，设置 TS_DASHBOARD_IMAGE 和 TS_SOCKET_DIR

docker compose pull
docker compose up -d
docker compose logs -f
```

如果想从源码本地构建，取消 `docker-compose.yml` 中 `build: .` 的注释，再执行：

```bash
docker compose up -d --build
```

启动后验证健康检查：

```bash
curl http://127.0.0.1:5253/healthz
```

## Lucky 反向代理与访问安全

TailMesh 本身没有登录功能，而文件页可以直接通过 Taildrop 收发文件，风险比纯只读监控高得多。不要把 `5253` 端口直接暴露在公网（`0.0.0.0:5253`），也不要在没有鉴权的情况下反代出去。

默认 `docker-compose.yml` 只绑定 `127.0.0.1:5253:5253`：

- Lucky 跑在 `host` 网络模式时，后端地址填 `http://127.0.0.1:5253`。
- Lucky 跑在桥接容器或其他主机时，把端口映射改成 NAS 内网地址，例如 `"192.168.1.10:5253:5253"`。

在 Lucky 的 Web 服务子规则里：

- 前端域名填你的内网或公网域名，例如 `ts.nas`。
- 后端地址填 `http://127.0.0.1:5253`（或对应的内网地址）。
- 启用 HTTPS 和 Basic Auth（或你自己的登录验证）。
- 需要传大文件时，把反代超时和请求体上限调大（应用默认上限为 2 GiB）。

## 本地预览与测试

不需要真实 `tailscaled`，可以直接用内置脱敏数据跑起来：

```bash
TS_MOCK=1 LISTEN_ADDR=127.0.0.1:5253 go run ./cmd/server
```

也可以指定自定义样例文件：

```bash
TS_MOCK_FILE=./mock/status.sample.json go run ./cmd/server
```

常用检查和交叉编译命令：

```bash
node --check web/assets/app.js && node --check web/assets/topology.js
go vet ./...
go test -race -v ./...
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o /tmp/tailscale-dashboard ./cmd/server
```

## License

MIT，见 [LICENSE](LICENSE)。
