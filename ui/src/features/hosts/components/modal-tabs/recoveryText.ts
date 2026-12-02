// Translate display text only; Docker states and recovery decisions remain unchanged on the API.
const states: Record<string, string> = {
  running: '运行中', exited: '已退出', created: '已创建', restarting: '重启中',
  paused: '已暂停', dead: '已终止', removing: '删除中', missing: '不存在', unknown: '未知',
}

const sources: Record<string, string> = {
  Default: '默认规则', 'Config file': '配置文件', 'Container labels': '容器标签',
}

const messages: Record<string, string> = {
  'Ordered recovery requires a local Unix Docker host': '顺序恢复目前支持通过 Unix socket 连接的本机 Docker。',
  'Configure exactly one matching local Docker host before enabling ordered recovery': '同一个本机 Docker 连接只能配置一个主机。',
  'Ordered recovery is configured for another host': '顺序恢复已绑定其他主机，当前版本支持一个本机 Docker 主机。',
  'Local Docker host is disconnected': '本机 Docker 未连接，请先恢复主机连接。',
  'Host boot information is unavailable; mount /proc at /host/proc read-only': '无法读取宿主机启动信息，请启用原项目的 /proc:/host/proc:ro 挂载。',
  'Host Docker metadata is unavailable or mismatched; mount / at /hostfs read-only': '无法核对 Docker 停止状态，请启用原项目的 /:/hostfs:ro 挂载，并确认连接的是本机 Docker。',
  'Docker engine identity changed; disable and re-enable recovery': 'Docker 引擎已变更，请关闭后重新启用顺序恢复，以重新确认当前运行的容器。',
  'Recovery prerequisites are not satisfied': '运行条件未满足，请处理下方列出的项目后再开启。',
  'Recovery state changed in another session. Reload and retry.': '启用状态已被其他会话更改，请刷新后重试。',
  'Docker data directory could not be identified': '无法识别 Docker 数据目录，恢复已暂停。',
  'Could not change recovery state. Check host connectivity and data storage, then retry.': '无法切换恢复状态，请检查主机连接和数据目录后重试。',
  Running: '运行中',
  Excluded: '已排除',
  'Manually stopped': '已手动停止',
  'Native restart policy; outside ordered recovery': '使用 Docker 原生重启策略，未纳入顺序恢复',
  'Kept stopped; start manually to enable recovery': '保持停止；手动启动后重新纳入自动恢复',
  'Queued for recovery': '等待自动恢复',
  'Exited or readiness timed out': '容器已退出或就绪检查超时',
  'Exited before becoming ready': '容器在就绪前退出',
  'Event history incomplete; manual start required': '事件记录不完整，请手动启动',
  'Unobserved exit while controller was offline; manual start required': '控制器离线期间容器退出，原因无法确认，请手动启动',
  'Docker event replay reached its limit; stopped containers require a manual start': 'Docker 事件回放已达上限，已停止的容器需要手动启动',
  'Invalid inherited rule; save a valid rule here or fix the container labels.': '继承的规则无效，请在此处保存有效规则或修正容器标签。',
  'Recovery rules changed in another session. Reload the rules before saving.': '规则已在其他会话中更改，请重新加载后再保存。',
  'Recovery is frozen for host shutdown. Save after the host is available.': '主机正在关闭，自动恢复已冻结，请等待主机恢复后再保存。',
  'A container is starting. Wait for its readiness check before saving.': '有容器正在启动，请等待就绪检查结束后再保存。',
  'Ordered recovery is not enabled for this host': '此主机尚未启用顺序恢复',
  'Each container can have only one saved rule': '每个容器只能保存一条规则',
  'Container names must be nonempty and have no surrounding whitespace': '容器名称不能为空或包含首尾空白',
  'Dependency names must be nonempty and have no surrounding whitespace': '依赖容器名称不能为空或包含首尾空白',
  'Invalid value': '无效的值',
  'Input should be a valid integer': '请输入有效整数',
  'Input should be a valid number': '请输入有效数字',
  'Input should be a finite number': '请输入有限数值',
  'Field required': '此项必填',
  'HTTP checker unavailable': 'HTTP 检查服务暂不可用。',
  'HTTP check missing or disabled': '尚未配置或启用 HTTP 健康检查。',
  'HTTP check must run from DockMon': '顺序恢复需要由 DockMon 执行 HTTP 检查，不支持 Agent 检查结果。',
  'Waiting for HTTP check from this container start': '等待本次容器启动后的 HTTP 检查',
  'HTTP check result expired': 'HTTP 检查结果已过期，等待新的检查',
  'Waiting for running container': '等待容器运行',
  'Waiting for minimum uptime': '等待达到最短运行时长',
  'Docker HEALTHCHECK is not configured': '尚未配置 Docker HEALTHCHECK',
}

export function readinessLabel(mode: string): string {
  return ({ docker: 'Docker 原生', http: 'DockMon HTTP', auto: '兼容模式' } as Record<string, string>)[mode] ?? '兼容模式'
}

export function containerState(state: string): string {
  return states[state] ?? state
}

export function recoverySource(source: string): string {
  return sources[source] ?? source
}

export function recoveryMessage(message: string): string {
  if (messages[message]) return messages[message]
  if (message.startsWith('Value error, ')) return recoveryMessage(message.slice(13))
  if (message.startsWith('Retry limit reached: ')) return `已达重试上限，已跳过：${recoveryMessage(message.slice(21))}`
  if (message.startsWith('Waiting for: ')) return `正在等待：${message.slice(13)}`
  if (message.startsWith('Readiness timed out; continuing queue: ')) return `就绪检查超时，已跳过：${recoveryMessage(message.slice('Readiness timed out; continuing queue: '.length))}`
  if (message.startsWith('Waiting for Docker health: ')) {
    const status = message.slice('Waiting for Docker health: '.length)
    return `等待 Docker 健康检查：${({ starting: '检查中', unhealthy: '不健康' } as Record<string, string>)[status] ?? status}`
  }
  if (message.startsWith('Waiting for HTTP successes: ')) return `等待 HTTP 检查连续成功：${message.slice('Waiting for HTTP successes: '.length)}`
  if (message.startsWith('Invalid recovery labels: ')) return `恢复标签无效：${message.slice(25)}`
  if (message.startsWith('Docker recovery evidence is unavailable or inconsistent for ')) return `无法核对容器的停止状态，恢复已暂停：${message.slice('Docker recovery evidence is unavailable or inconsistent for '.length)}`
  const patterns: Array<[RegExp, (match: RegExpMatchArray) => string]> = [
    [/^Circular dependency involving (.+)$/, match => `存在循环依赖，涉及容器 ${match[1]}`],
    [/^Container (.+) is no longer available\. Reload the rules\.$/, match => `容器 ${match[1]} 已不存在，请重新加载规则。`],
    [/^(.+): unknown dependencies: (.+)$/, match => `${match[1]}：未知依赖容器 ${match[2]}`],
    [/^(.+) cannot depend on itself$/, match => `${match[1]} 不能依赖自身`],
    [/^(.+) has duplicate dependencies$/, match => `${match[1]} 包含重复依赖`],
    [/^(.+): ready timeout must be at least the minimum uptime$/, match => `${match[1]}：就绪超时不能小于最短运行时长`],
    [/^Input should be greater than or equal to (.+)$/, match => `数值不能小于 ${match[1]}`],
    [/^Input should be less than or equal to (.+)$/, match => `数值不能大于 ${match[1]}`],
  ]
  for (const [pattern, translate] of patterns) {
    const match = message.match(pattern)
    if (match) return translate(match)
  }
  return message
}
