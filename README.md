# DockMon

本仓库是基于 [darthnorse/dockmon](https://github.com/darthnorse/dockmon) v2.5.0 的非官方二开分支，主要增加 **简体中文适配** 和 **容器顺序启动与异常恢复**，适用于希望继续使用原生 Docker 命令管理容器的家庭服务器场景。

## 本分支的改动

- **简体中文适配**：整合 [YHDSL 的中文翻译](https://github.com/yhdsl/dockmon)，覆盖界面、告警通知及中文标签、用户组支持，并补齐本分支新增页面的翻译。当前界面固定为简体中文，尚无中英切换选项；已有自定义通知模板和历史事件不会被覆盖。
- **顺序启动与持续恢复**：开机后按顺序值逐个恢复应运行的容器，正常运行期间也会持续观察并恢复异常退出的容器。支持依赖容器、就绪超时和最短运行时长。每个容器可选择 Docker 原生或 DockMon HTTP 健康检查，等待检查通过后继续；最长等待 300 秒，超时或启动重试耗尽后跳过，继续处理后续依赖条件已满足的容器。已有规则保留兼容模式。
- **动态发现容器**：符合条件的新运行容器会自动纳入恢复管理，无需固定完整启动名单。可以在界面中设置特殊顺序和依赖，其余容器使用默认规则。
- **保留原生命令操作**：继续使用 `docker compose up -d`、`docker compose down` 和 `docker start/stop/restart`。控制器观察容器事件并保存运行意图，手动停止的容器保持停止，`compose down` 删除的容器不会被重新创建。事件记录的边界见下文。

中文翻译来源：[yhdsl/dockmon，提交 `7c58270`](https://github.com/yhdsl/dockmon/commit/7c582701854c16134525a2fc59a1fc081a64fbfa)。本分支保留原有更新源；上游发布镜像不包含这些改动。可使用本分支发布到 Docker Hub 的镜像 **`julienzeng/dockmon:ordered-recovery`**，也可自行构建本分支代码。下方的部署示例使用该镜像。

## 顺序恢复如何部署和启用

**顺序恢复为实验性功能，默认关闭。** 在 **主机 → 主机详情 → 顺序恢复** 中编辑规则并打开“启用顺序恢复”。开关、规则和运行意图保存在 DockMon 数据目录的 SQLite 数据库中，切换无需重建或重启 DockMon。关闭状态下也能编辑规则。

DockMon 与需要管理的容器部署在同一台主机即可，启动关系如下：

```text
主机开机 → Docker 服务启动 → DockMon 自动启动 → 按规则逐个恢复业务容器
```

| 对象 | 重启策略 | 启动与恢复由谁负责 |
| --- | --- | --- |
| DockMon 自身 | `restart: unless-stopped` | Docker 原生重启机制；DockMon 自身不参与排序 |
| 参与顺序恢复的业务容器 | `restart: "no"` | DockMon 顺序恢复控制器 |
| 保留其他原生重启策略的容器 | 原有策略 | Docker；不纳入顺序恢复，可能提前启动 |

DockMon 不会自动修改业务容器或 Compose 文件中的重启策略。参与排序的容器改用 `restart: "no"` 后，异常恢复也由 DockMon 负责。若手动停止 DockMon，`unless-stopped` 会让它在下次开机时继续保持停止，需要手动启动。

当前新增的顺序恢复功能仅支持 **本机 Unix Docker socket 上的单个主机**，尚不支持通过远程 Agent 或 TCP 连接执行顺序恢复。部署沿用原项目的 Docker socket、数据目录，以及 `/proc:/host/proc:ro` 和 `/:/hostfs:ro` 两个已有的可选挂载。顺序恢复需要这两个只读挂载来核对宿主机启动信息和 Docker 保存的停止状态；页面会检查可用性。无需专用环境变量、单独的规则文件挂载或宿主机 systemd 服务。

在 **主机 → 主机详情 → 顺序恢复 → 编辑规则** 中设置：

- **启动顺序**：数值越小越先启动，相同值按容器名称排序。
- **等待这些容器就绪**：搜索并勾选依赖容器，支持多选。
- **就绪检查方式**：选择 Docker 原生或 DockMon HTTP 检查。HTTP 模式复用容器“健康检查”页面的配置，检查位置须为 DockMon；只接受本次容器启动后的检查结果，达到连续成功次数后继续。检查缺失或失败时等待至就绪超时，然后跳过当前容器。
- **就绪超时、最短运行时长**：默认和最大就绪超时为 300 秒，可设置更短时间。超时后不重启运行中的容器，继续处理后续队列；启动重试耗尽也会跳过。
- **新容器的默认顺序**：为后续自动发现的容器提供默认规则。

保存规则无需重启 DockMon，也不会立即启停容器。完整的启用、迁移、配置优先级和停用方法见 [顺序恢复说明](docs/ordered-recovery.md)，配套部署文件位于 [deploy/ordered-recovery](deploy/ordered-recovery/)。

已有及未配置的规则使用“兼容模式”：有 Docker HEALTHCHECK 时等待健康，没有时仅等待最短运行时长。需要检查健康状态时，请明确选择 Docker 或 HTTP 模式。超时或重试耗尽后，继续启动其他依赖条件已满足的容器；显式依赖它的容器仍需等它就绪。旧规则中更短的超时保留，超过 300 秒的旧值按 300 秒执行。

### 首次启用

1. 将目标业务容器的实际重启策略设为 `no`，并在对应 Compose 文件中保留 `restart: "no"`，避免日后重建时恢复其他策略。仅修改 Compose 文件不会立即改变已有容器的策略。
2. 配置启动顺序、依赖和就绪检查；选择 HTTP 模式时，先在容器详情中配置并启用对应的 HTTP 检查。
3. 打开“启用顺序恢复”。控制器会接纳当时正在运行的容器；对需要恢复但当前已停止的容器，再使用正常的 Docker 启动命令启动，让控制器记录运行意图。
4. 确认目标容器健康、运行意图已记录后，再进行系统重启验证。以后开机时由 DockMon 自动按保存的规则恢复。

**打开开关不会立即启动所有停止的容器，包括以前运行过但目前已停止的容器。** 为停止的容器保存排序规则或设置“始终运行”，也不会将它自动拉起。如果首次启动也需要严格按序，应逐项启动并等待对应的健康检查通过；手动批量启动命令会立即执行。

### 正常运行期间的守护与界面开关

顺序恢复开启后会持续工作，不需要等到系统重启才生效。已纳入管理的容器意外退出时，会按顺序、依赖和重试规则尝试拉起；默认最多连续尝试 3 次（包含首次），重试间隔 15 秒，恢复稳定后重置预算。手动停止的容器保持停止，手动启动后重新纳入管理。

| 界面设置 | 实际作用 | 启用顺序恢复时 |
| --- | --- | --- |
| 主机的“启用顺序恢复” | 开机顺序恢复及运行期间的异常退出恢复 | 保持开启即可持续守护符合条件的容器 |
| 容器的“自动重启”复选框 | DockMon 原有的容器退出自动重启功能 | 无需勾选；原有调度暂停，后端阻止单独修改该开关 |
| HTTP 健康检查的“失败自动重启” | 原有的 HTTP 检查失败重启功能 | 重启动作暂停，HTTP 检查与告警继续工作 |
| 期望状态“始终运行” | 停止时显示警告，并可用于筛选和告警规则 | 不执行启动操作，也不替代顺序恢复的运行意图 |

顺序恢复不会仅因健康检查失败就重启一个仍在运行的容器。DockMon 原有的两类自动重启动作在启用期间持续暂停，开机队列完成后也不会自动恢复。

### 健康检查的配置与显示

Docker 原生检查由镜像的 `HEALTHCHECK` 或业务 Compose 的 `healthcheck` 定义，选择这种就绪方式不会自动创建检查。DockMon HTTP 检查保存在应用数据库中，适合能够从 DockMon 访问的 HTTP 服务；应选择能代表目标服务就绪状态的接口，页面返回成功不一定代表所有业务功能正常。

当前容器详情中的“健康检查”页签和列表健康图标只展示 DockMon 的 HTTP 检查。Docker 原生健康结果已用于顺序恢复，但尚未在该页签展示状态、检查命令和执行日志；可通过 `docker ps` 或 `docker inspect` 查看。因此，原生检查健康的容器在该页签显示“未启用”，表示 HTTP 检查未启用。

## 当前边界

- 顺序控制作用于自动恢复；用户显式执行的 Docker 启动、重启命令立即生效，可以绕过自动队列。
- 停止的容器不会仅因启用开关或保存规则被拉起；控制器记录运行意图后，才会在后续开机或异常退出时恢复它。
- 镜像自动更新在恢复队列未完成或恢复因运行条件缺失而暂停时推迟。
- 手动停止判断同时核对 Docker 保存的停止标记。该文件属于 Docker 内部格式；目录、引擎身份、字段类型或容器状态不匹配时暂停恢复并在页面报错。断电时尚未落盘的操作仍有观察窗口，具体情形见 [兼容性与边界](docs/ordered-recovery.md#兼容性与边界)。
- 关闭顺序恢复保留规则和容器当前状态，不会修改其原生重启策略；重新开启只接纳当时正在运行的容器。DockMon 原有 Auto-Restart 等功能恢复按各自设置执行。
- 已在运行于 Hyper-V 的 Ubuntu 主机上验证正常系统重启后的顺序恢复；Hyper-V 强制关机和断电场景仍未完成验收。

---

## 上游项目介绍

A comprehensive Docker container monitoring and management platform with real-time monitoring, intelligent auto-restart, multi-channel alerting, and complete event logging.

![DockMon](https://img.shields.io/badge/DockMon-v2.5.0-blue.svg)
![Docker](https://img.shields.io/badge/Docker-Ready-2496ED?logo=docker&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.13-3776AB?logo=python&logoColor=white)
![React](https://img.shields.io/badge/React-18.3-61DAFB?logo=react&logoColor=white)
![Go](https://img.shields.io/badge/Go-1.25-00ADD8?logo=go&logoColor=white)
![License](https://img.shields.io/badge/license-BSL%201.1-blue.svg)
[![Buy Me A Coffee](https://img.shields.io/badge/Buy%20Me%20A%20Coffee-Support-FFDD00?logo=buy-me-a-coffee&logoColor=black)](https://buymeacoffee.com/darthnorse)

<p align="center">
  <img src="screenshots/dashboard.png" alt="DockMon Dashboard" width="800">
</p>

## Key Features

- **Multi-Host Monitoring** - Monitor containers across unlimited Docker hosts (local and remote)
- **Agent-Based Remote Monitoring** - Lightweight Go agent for secure remote Docker monitoring without exposing Docker ports. Runs as a container or systemd service
- **Real-Time Dashboard** - Drag-and-drop customizable widgets with WebSocket updates
- **Real-Time Statistics** - Live CPU, memory, network metrics
- **Historical Stats** - Optional time-series persistence for CPU, memory, and network metrics with retention up to 90 days. Browse historical charts in host and container modals via a time-range selector (5m / 1h / 24h / 7d / 30d / 60d / 90d). Disabled by default (privacy); opt in from Settings → System
- **Real-Time Container Logs** - View logs from multiple containers simultaneously with live updates
- **Event Viewer** - Comprehensive audit trail with filtering, search, and real-time updates
- **Intelligent Auto-Restart** - Per-container auto-restart with configurable retry logic
- **Advanced Alerting** - Discord, Slack, Telegram, Pushover, Gotify, SMTP with customizable templates
- **Container Tagging** - Automatic tag derivation from Docker labels with user-defined tags
- **Bulk Operations** - Start, stop, restart multiple containers simultaneously with progress tracking
- **Stack Management** - Create, edit, and deploy Docker Compose stacks to local and remote hosts. Import existing stacks from running containers or host filesystems, with real-time deployment progress and layer-by-layer image pull tracking
- **Automatic Updates** - Detect and execute container image updates on schedule
- **HTTP/HTTPS Health Checks** - Custom endpoint monitoring with auto-restart on failure
- **Blackout Windows** - Schedule maintenance periods to suppress alerts
- **Multi-User Support** - Group-based RBAC with custom groups, granular capabilities, and user management
- **OIDC/SSO Integration** - Single sign-on with any OIDC provider (Authentik, Keycloak, Okta, Entra ID, Auth0), automatic group sync, and optional user approval workflow
- **API Keys** - Programmatic access with group-based permissions, optional IP restrictions, and expiration
- **Secure by Design** - Session-based auth, rate limiting, mTLS for remote hosts, Alpine Linux base

## Documentation

- **[Complete User Guide](https://github.com/darthnorse/dockmon/wiki)** - Full documentation
- **[Quick Start](https://github.com/darthnorse/dockmon/wiki/Quick-Start)** - Get started in 5 minutes
- **[Installation](https://github.com/darthnorse/dockmon/wiki/Installation)** - Docker, unRAID, Synology, QNAP
- **[Configuration](https://github.com/darthnorse/dockmon/wiki/Notifications)** - Alerts, notifications, settings
- **[Multi-User & OIDC](https://github.com/darthnorse/dockmon/wiki/Multi-User-and-OIDC)** - Users, groups, SSO setup
- **[Security](https://github.com/darthnorse/dockmon/wiki/Security-Guide)** - Best practices and mTLS setup
- **[Remote Monitoring](https://github.com/darthnorse/dockmon/wiki/Remote-Docker-Setup)** - Monitor remote Docker hosts
- **[Event Viewer](https://github.com/darthnorse/dockmon/wiki/Event-Viewer)** - Comprehensive audit trail with filtering
- **[Container Logs](https://github.com/darthnorse/dockmon/wiki/Container-Logs)** - Real-time multi-container log viewer
- **[API Reference](https://github.com/darthnorse/dockmon/wiki/API-Reference)** - REST and WebSocket APIs
- **[FAQ](https://github.com/darthnorse/dockmon/wiki/FAQ)** - Frequently asked questions
- **[Troubleshooting](https://github.com/darthnorse/dockmon/wiki/Troubleshooting)** - Common issues

## Support & Community

- **[Discord Server](https://discord.gg/wEZxeet2N3)** - Join the community, get help, share tips
- **[Report Issues](https://github.com/darthnorse/dockmon/issues)** - Found a bug?
- **[Discussions](https://github.com/darthnorse/dockmon/discussions)** - Ask questions, share ideas
- **[Wiki](https://github.com/darthnorse/dockmon/wiki)** - Complete documentation
- **[Star on GitHub](https://github.com/darthnorse/dockmon)** - Show your support!
- **[Buy Me A Coffee](https://buymeacoffee.com/darthnorse)** - Support the project

## Technology Stack

### Backend
- **Python 3.13** with FastAPI and async/await
- **Alpine Linux 3.x** container base (reduced attack surface)
- **OpenSSL 3.x** for modern cryptography
- **SQLAlchemy 2.0** with Alembic migrations
- **Go 1.23** stats service for real-time metrics streaming

### Frontend
- **React 18.3** with TypeScript (strict mode, zero `any`)
- **Vite** for fast development builds
- **TanStack Table** for data tables
- **React Grid Layout** for dashboard customization
- **Tailwind CSS** for styling

### Infrastructure
- **Multi-stage Docker build** - Go stats + React frontend + Python backend
- **Supervisor** for process management
- **Nginx** reverse proxy with SSL/TLS
- **WebSocket** for real-time updates
- **Health checks** for all services

## Upgrading from v1 to v2

### Breaking Changes
- **Alert Rules**: Old alert rules must be recreated using the new alert system
- **mTLS Certificates**: Regenerate certificates due to Alpine's stricter OpenSSL 3.x requirements
- **Database Schema**: Automatic one-time migration from v1.1.3 to v2.0.0

### Data Preserved
- ✅ Hosts and their configurations
- ✅ Containers and container history
- ✅ Event logs and audit trail
- ✅ User accounts and preferences

### Post-Upgrade Steps
1. Regenerate mTLS certificates for remote hosts (see [mTLS Setup Guide](https://github.com/darthnorse/dockmon/wiki/Security-Guide#mtls-setup))
2. Recreate alert rules using the new alert system
3. Verify host connections after upgrade

See the [Migration Guide](https://github.com/darthnorse/dockmon/wiki/Migration-Guide) for detailed instructions.

## Contributing

Contributions are welcome! **No CLA required** - just submit a PR!

- Report bugs via [GitHub Issues](https://github.com/darthnorse/dockmon/issues)
- Suggest features in [Discussions](https://github.com/darthnorse/dockmon/discussions)
- Improve documentation (edit the [Wiki](https://github.com/darthnorse/dockmon/wiki))
- Submit pull requests (see [Contributing Guide](https://github.com/darthnorse/dockmon/wiki/Contributing))

By contributing, you agree your contributions are licensed under the same BSL 1.1 terms as the project.

## Development

Want to contribute code or run DockMon in development mode?

See [Development Setup](https://github.com/darthnorse/dockmon/wiki/Development-Setup) for:
- Local development environment setup
- Architecture overview
- Running tests
- Building from source

## License

**Business Source License 1.1** - see [LICENSE](LICENSE) file for full details.

### What this means:

✅ **You can use DockMon:**
- For internal use in your company (any size)
- For personal projects
- To monitor your clients' infrastructure as part of consulting/MSP services
- Fork, modify, and customize for your own use
- Contribute improvements back to the project

❌ **You cannot:**
- Offer DockMon as a SaaS product to third parties
- Embed DockMon in a commercial monitoring platform sold to others
- Provide DockMon hosting as a standalone commercial service

### Future Open Source:
After 2 years (Change Date: 2027-01-01), each version automatically converts to **Apache License 2.0**, becoming fully permissive open source with explicit patent grants.

### Commercial Licensing:
Need to use DockMon in a way not permitted by BSL? Contact us for commercial licensing:
- [Open an Issue](https://github.com/darthnorse/dockmon/issues)
- Describe your use case
- We'll work with you on licensing terms

### Why BSL?
BSL protects the project from direct commercial competition while remaining contributor-friendly:
- **No CLAs required** - standard GitHub workflow
- **Eventually becomes open source** - builds community trust
- **Allows all legitimate uses** - only blocks competitive SaaS offerings
- Used successfully by Sentry, CockroachDB, MariaDB, and other major projects

## Author

Created by [darthnorse](https://github.com/darthnorse)

## Acknowledgments

This project has been developed with **vibe coding** and **AI assistance** using Claude Code. The codebase includes clean, well-documented code with proper error handling, comprehensive testing considerations, modern async/await patterns, robust database design, and production-ready deployment configurations.

---

<p align="center">
  <strong>If DockMon helps you, please consider giving it a star or supporting the project!</strong>
</p>

<p align="center">
  <a href="https://buymeacoffee.com/darthnorse" target="_blank">
    <img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" style="height: 60px !important;width: 217px !important;" >
  </a>
</p>

<p align="center">
  <a href="https://github.com/darthnorse/dockmon/wiki">Documentation</a> •
  <a href="https://github.com/darthnorse/dockmon/issues">Issues</a> •
  <a href="https://github.com/darthnorse/dockmon/discussions">Discussions</a>
</p>
