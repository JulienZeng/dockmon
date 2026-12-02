# DockMon 顺序启动与恢复

本功能默认关闭，目前支持一个通过本机 Unix Docker socket 连接的 Linux Docker 主机。
控制开关、规则和运行意图持久化在 `/app/data/ordered-recovery.db`，无需专用环境变量或宿主机服务。

## 部署

沿用原项目的挂载：

```yaml
volumes:
  - ./data:/app/data
  - /var/run/docker.sock:/var/run/docker.sock
  - /proc:/host/proc:ro
  - /:/hostfs:ro
```

后两项是上游已有的可选挂载，启用顺序恢复时需要它们。`/host/proc` 提供宿主机启动标识；
`/hostfs` 用于只读核对 Docker 引擎身份和容器的手动停止标记。程序不会写 Docker 的数据文件。
宿主机根目录挂载会向容器暴露宿主机文件；保持只读，勿改成可写或增加 privileged 权限。

DockMon 自身使用 `restart: unless-stopped`，参与排序的业务容器使用 `restart: "no"`。
DockMon 不修改容器的 restart 策略或业务 Compose 文件。保留其他策略的容器不纳入排序，可能被 Docker 提前启动。
`--rm`、Swarm 服务、DockMon 自身及明确排除的容器不参与恢复。
完整部署示例见 `deploy/ordered-recovery/compose.yaml`。

## 界面操作

进入 **主机 → 主机详情 → 顺序恢复**：

1. 查看运行条件：本机连接、启动信息、Docker 停止状态。缺失条件会列出原因，不能启用。
2. 点击“编辑规则”设置顺序、依赖、就绪超时和最短运行时间。关闭状态也可保存规则。
3. 让希望自动恢复的业务容器正常运行，然后打开“启用顺序恢复”。已经停止的容器保持停止。

顺序值越小越先启动，同序按名称排序。依赖需就绪才放行；Docker HEALTHCHECK 必须健康，
同时满足最短运行时间。失败只阻塞依赖者，无关服务仍可启动。默认顺序为 500，默认就绪超时 120 秒、最短运行时间 3 秒。

开关即时生效，无需重启 DockMon。关闭会等待已经发出的 Docker 启动请求结束，再停止后续调度；
不会停止正在运行的容器，也不会恢复其原生重启策略。规则保留，重新开启只接纳当时正在运行的容器。
Docker 原生策略、上游 Auto-Restart 和 HTTP 检查自动重启按各自设置执行，因此关闭顺序恢复不等于关闭所有守护。

开启期间，原有 Auto-Restart 和 HTTP 健康检查自动重启暂停，避免并行调度；HTTP 检查和告警继续工作。
恢复队列未完成或因证据缺失而暂停时，镜像自动更新推迟。

## 配置持久化

规则优先级：**界面规则 > 容器标签 > 默认值**。已有 SQLite 中的界面规则继续保留。
“恢复继承”清除该容器的界面规则，保存后使用标签或默认值。

可选标签：

```yaml
labels:
  dockmon.recovery.order: "30"
  dockmon.recovery.after: "database,gateway"
  dockmon.recovery.timeout: "120"
  dockmon.recovery.settle: "3"
```

`dockmon.recovery.enabled: "false"` 排除一个容器。新运行的容器会自动发现，不需要维护完整名单。
规则按容器名称持久化；运行意图按完整容器 ID 记录，同名重建不会继承旧容器的停止意图。
Compose down 不会被控制器撤销，也不会自动创建容器。

规则编辑与开关接口均要求主机管理权限和该主机的访问权限；修订号防止多个页面相互覆盖。
保存规则不执行启动、停止或重启操作。关闭后的规则编辑不会启用控制器。

## 开机、异常退出与手动停止

正常重启和断电后，DockMon 依据持久化运行意图逐个恢复容器。它同时只读核对 Docker 的
`HasBeenManuallyStopped` 标记：Docker 的 stop/终止性 kill 会记录手动停止，Docker 守护进程关闭时不设置该标记。
这也用于补充控制器离线期间丢失的事件。数据不一致时暂停，不猜测容器是否应该启动。

容器异常退出后按顺序和依赖重新恢复；每次开机默认最多连续尝试 3 次，重试间隔 15 秒。
稳定运行后重试预算重置。显式手动启动重新纳入管理并重置重试预算。

运行条件在启动和后续观察时核对。启用状态在 DockMon 重启后保留；条件缺失时应用界面仍可访问，
恢复暂停，其他并行自动重启不会接管。恢复连接后重新检查。引擎 ID 改变时需在界面关闭后重新开启，
避免把另一台 Docker 引擎当成原主机。

## 兼容性与边界

- Docker 的停止标记属于内部数据格式，不是稳定的公共 API。本实现核对引擎 ID、完整容器 ID、字段类型、运行状态和启动时间；不兼容或读取失败时停止自动恢复并显示错误。不能只凭旧缓存继续拉起。
- Docker API 状态与磁盘元数据在创建、停止、重建期间可能短暂不一致；当前观察会暂停，下次重试，避免用过期数据作决定。
- 显式手动 start/restart 立即执行，可以绕过开机队列。控制器不代理 Docker socket，不修改 entrypoint，也不限制原生命令。
- Docker 的部分 kill 信号也会设置其内部手动停止标记。容器后来退出且标记仍存在时会保持停止；手动 start 会清除标记并重新纳入恢复。
- 对已经停止但等待恢复的容器执行原生 docker stop，Docker 可能不产生事件或新标记。此时使用 DockMon 的停止操作，它会先保存停止意图。
- 断电发生在操作或状态尚未持久化时仍存在窗口，不承诺与 Docker 原生 restart manager 在所有竞态下完全等价。
- 当前未对真实 Ubuntu / Hyper-V 生产主机执行重启和强制关机验收。

## 从旧实验部署迁移

先关闭旧控制器，备份数据目录，再更新镜像和 Compose，保留数据卷并启用上游的两个只读挂载。
移除 `DOCKMON_ORDERED_RECOVERY_CONFIG` 和独立 recovery.json、boot ID 挂载；旧 systemd guard 可停用。
旧的 JSON 文件不会被当前应用读取；需要保留的 JSON 规则请在新界面中录入。
新开关首次默认关闭，已有数据库中的界面规则仍保留。

`deploy/ordered-recovery` 中的旧 JSON 与 guard 脚本仅保留为旧部署兼容材料；当前 Compose 不引用它们，应用不安装也不依赖它们。

停用功能只需关闭界面开关。若希望恢复 Docker 自身的异常重启或开机启动，另行设置所需 restart 策略。
