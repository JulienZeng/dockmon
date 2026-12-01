# DockMon 顺序恢复实验分支

基于上游 v2.5.0（`cc6cc13`），保留原项目 BSL 1.1 许可。本功能默认关闭。
这是供隔离验证的开发版，尚未在真实 Hyper-V / Ubuntu 主机上做断电、重启验收。

## 已实现

- 本机 Unix Docker socket 上的单一恢复控制器。自动启动串行执行，等待 Docker
  HEALTHCHECK 成功；没有健康检查时，默认等运行 3 秒。健康等待默认超时 120 秒。
- 数字顺序、显式依赖、默认顺序 500，同序按容器名排序。失败只阻塞其依赖者，
  不阻塞无关服务；启动失败和进程反复退出受持久化重试预算限制。
- 自动发现新运行的容器。无需维护完整名单；只需为需要特殊顺序的容器加规则。
- 观察 Docker 原生 start/stop/restart/kill/destroy 事件。手动停止后保持停止；
  手动启动后恢复守护；Compose down 后不重建容器；同名新 ID 不继承旧停止状态。
- 使用 SQLite FULL 同步事务保存运行意图，强制断电恢复不依赖关机回调。
- 正常关机使用一个 systemd guard，在 Docker 关闭前冻结记录并等待控制器确认，
  避免把关机造成的停止写成手动停止。重启后用内核 boot ID 识别新的开机。
- Hosts → 主机详情 → Recovery 显示顺序、依赖、配置来源、恢复意图及等待原因；
  Edit rules 可编辑顺序、依赖、就绪超时、最短运行时间和默认顺序，保存后生效。
- 接管主机上的原有并行 auto-restart 路径被关闭。HTTP 健康检查仍监测和告警，
  但此开发版暂停其自动 restart 动作；镜像自动更新在恢复队列未完成时推迟。
  原 Auto-Restart 开关会明确提示由新模式管理，避免显示关闭但仍被新控制器恢复。

业务容器必须使用 `restart: "no"`，DockMon 自身使用 `unless-stopped`。
控制器不会替用户修改任何容器或 Compose 的 restart 策略。保留原生策略的容器
显示为不参与排序，Docker 仍可提前拉起它们，所以部署前需要检查所有参与容器。
`--rm` 容器、Swarm 服务、明确排除的容器及 DockMon 自身不参与恢复。

## 与原生命令的边界

不替换 Docker CLI，不代理 Docker socket，不修改容器 entrypoint。
显式手动启动立即执行，因此可以绕过自动开机队列。自动排序与“强行拦截手动
start 直到轮到它”无法同时满足；这里选择尊重用户的显式操作。

Docker 公开事件接口没有持久、无限的操作日志，也没有可靠的“手动停止”查询字段。
因此本实现**不能声称与原生 restart manager 在所有竞态、监控失联期间完全等价**：

- 检测到事件回放达到 256 条时，停止容器进入保守状态，需要手动 start。
- 同一次开机里重启 DockMon，若旧记录为运行、实际已经退出且没有退出事件，
  不猜测是崩溃还是手动停止，保留停止并显示原因。
- 断电恰好发生在原生 stop 执行成功、控制器尚未持久化事件之间，仍存在意图丢失窗口。
  Docker 事件是事后通知，观察窗口只能缓解并发 start/stop，不能提供原子性保证。
- 对已经停止、尚在恢复队列中的容器再次执行 `docker stop`，Docker 可能不产生新事件。
  此时可以使用 DockMon 的 Stop 操作，它会先保存停止意图。
- `docker kill --signal HUP` 等非终止信号不视为停止；SIGTERM、SIGKILL、容器配置的
  StopSignal 和最终 stop 事件视为手动停止。应用自行处理终止信号但不退出时也会暂停守护，
  直到再次收到 start。测试应用崩溃应使应用自行退出，不能用 `docker kill` 代替。

若要求上述窗口也完全无歧义，需在 Docker 请求进入引擎前记录意图（例如额外的
授权插件/代理），或改动引擎；那将引入新的依赖和失效模式，本分支没有做这种接管。

## 配置

启用功能后，在 **Hosts → 主机详情 → Recovery → Edit rules** 设置规则：

- Order 越小越先启动；同序按容器名称排序。
- Wait for containers 搜索并勾选依赖容器，支持多选、取消选择和清空；候选列表排除自身，
  并显示容器状态。已选但暂时不存在的依赖仍显示，可手动移除。依赖需就绪才会放行。
- Ready timeout 为就绪等待上限，Minimum uptime 为至少运行的时间（均为秒）。
  容器有 Docker HEALTHCHECK 时，还必须通过健康检查；超时不能小于最短运行时间。
- Default order 留空时继承配置文件的默认值；它适用于没有明确顺序的容器。
- Save rules 将设置持久化到 DockMon 数据目录的 `ordered-recovery.db`，无需重启。
  后续自动启动使用新设置；保存不会启动、停止或重启容器，也不会改变手动停止意图。
- Restore inherited 移除该容器的界面覆盖规则，重新使用标签、配置文件或默认值；
  点击后仍需 Save rules。Cancel 放弃本次编辑。

优先级为 **界面保存的整条规则 > 容器标签中的对应字段 > 配置文件 > 默认值**。
界面规则按容器名称保存，Compose 重建后仍可使用；容器暂时不存在时规则继续保留，
但不会因此重建或启动容器。配置文件可以保持只读挂载。

保存接口要求 `hosts.manage` 权限及对应主机的访问权限，并校验重复规则、未知依赖、
自依赖和循环依赖。另一会话已保存时，需要 Reload rules 后重新编辑；页面轮询不会
覆盖未保存的内容。容器正在等待就绪或主机关机冻结期间暂不允许保存。

设置 `DOCKMON_ORDERED_RECOVERY_CONFIG` 指向 JSON 配置文件。未设置时保持上游行为。
格式见 `deploy/ordered-recovery/recovery.json`。示例规则：

```json
{
  "host_url": "unix:///var/run/docker.sock",
  "boot_id_path": "/host/boot_id",
  "shutdown_marker": "/app/data/recovery-shutdown",
  "default_order": 500,
  "rules": [
    {"name": "database", "order": 10, "timeout": 180},
    {"name": "chat-gateway", "order": 20},
    {"name": "chat-bot", "order": 30, "after": ["chat-gateway"]},
    {"name": "monitoring", "order": 900}
  ]
}
```

规则按容器名匹配；不写在 rules 中的容器仍可自动发现。JSON 修改后重启 DockMon 生效。
未被界面规则覆盖时，Compose 标签可以覆盖配置文件规则，重建时自然跟随服务：

```yaml
services:
  bot:
    image: example/bot:version
    restart: "no"
    labels:
      dockmon.recovery.order: "30"
      dockmon.recovery.after: "chat-gateway"
      dockmon.recovery.timeout: "120"
      dockmon.recovery.settle: "3"
```

`dockmon.recovery.enabled: "false"` 排除一个容器。未运行过的 created/exited 容器不会
仅因被发现就启动；首次启用时先让需要恢复的服务正常运行，控制器会保存其意图。
依赖引用不存在、停止或不健康的容器时显示 Waiting for；不会擅自创建或启动依赖。

## 集中部署布局（尚未执行）

```text
/dockmon/
  source/                           # 本分支代码
  compose.yaml
  recovery.json
  shutdown_guard.py
  dockmon-recovery-guard.service
  data/                             # DockMon 数据库、恢复状态和关机标记
```

将 `deploy/ordered-recovery/` 的四个部署文件复制到 `/dockmon/`（这里实际包含
compose.yaml、recovery.json、shutdown_guard.py、systemd unit）。systemd 只需要在
`/etc/systemd/system/` 中建立指向该 unit 的链接，主体文件仍集中保存。
示例 compose 已包含宿主 boot ID 的只读挂载及数据绑定目录。

首次部署需要先建立 DockMon 本机 host 配置。若默认本机自动发现不可用，先不设置
功能环境变量，登录添加 Unix socket 主机后，再启用功能。配置不合法、boot ID 缺失、
状态文件被另一进程锁住时，启动失败，不偷偷回退到并行拉起。

迁移时必须先停用旧的容器监督服务，再启用这一控制器，避免两个守护程序竞争。
先备份现有 Compose 策略和 DockMon 数据。准备完成后启用 guard，确认其 active，
再进行人工停止、应用崩溃、正常重启和 Hyper-V 强制关闭验收。
本分支没有安装脚本去自动改动生产服务器。

关闭此功能：停用配置环境变量并重启 DockMon，再恢复所需原生 restart 策略，
最后停用 guard。默认上游 auto-restart 开关也应按预期检查，避免留下并行守护。

## 验证命令

```sh
DOCKMON_DATA_DIR=/tmp/dockmon-tests python -m pytest \
  backend/tests/unit/monitor_tests/test_ordered_recovery.py -q

# 需要本机 Docker、Compose CLI、Python Docker SDK 和 python:3.13-slim 镜像
DOCKMON_DATA_DIR=/tmp/dockmon-tests DOCKMON_TEST_DOCKER=1 python -m pytest \
  backend/tests/integration/test_ordered_recovery_docker.py -q

cd ui
npm ci
npm run build
```

Docker 集成测试只操作随机标签的临时容器，结束时清理。覆盖真实的原生命令、
进程退出恢复、Compose down/up/force-recreate，以及基于持久状态的真实容器启动
顺序与健康等待。该开机测试模拟 boot ID 和事件缓冲区丢失，不等于实际重启宿主机。

2026-12-01 开发验证：本地 Docker 29.8.2，针对性回归合计 **117 passed**，包括
4 项真实 Docker 集成测试；TypeScript 检查、Vite 生产构建、Compose 配置校验通过。
测试临时容器已清理。尚未构建并部署完整发布镜像，尚未执行真实主机断电测试。
