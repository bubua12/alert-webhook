<h1 align="center">Alertmanager Webhook Notifier</h1>
<p align="center">一站式 Prometheus 告警路由转发中心：并发推送企业微信 / 钉钉 / 飞书，支持多维过滤、大流量与 Kafka 积压巡检，内置零依赖 Web 控制台</p>
<p align="center">
  <img src="https://img.shields.io/badge/Version-v1.3.1-brightgreen.svg" alt="Version">
  <img src="https://img.shields.io/badge/Go-1.24-blue.svg" alt="Go Version">
  <img src="https://img.shields.io/badge/Platform-Linux%20%7C%20Windows%20%7C%20macOS%20%7C%20Docker-lightgrey.svg" alt="Platform">
  <img src="https://img.shields.io/badge/License-MIT-green.svg" alt="License">
  <img src="https://img.shields.io/github/downloads/bubua12/alert-webhook/total.svg" alt="Releases">
</p>

---

## 1. 概述与架构

- **单一静态二进制**：基于 Go 1.24 + Gin，前端 Web 控制台直接通过 `go:embed` 内嵌，开箱即用、零外部 CDN 依赖。
- **三路告警接入**：统一接收 Prometheus Alertmanager Webhook（`POST /webhook-alert`），并可选开启 ClickHouse Nginx 大流量巡检、Kafka UI 消费积压巡检。
- **多维过滤与风暴防护**：支持按状态（`firing` / `resolved`）、级别、名称、标签与描述组合过滤，内置并发上限、异步削峰队列、平台限流冷却与大批量消息折叠。
- **多渠道并发与热更新**：企业微信、钉钉、飞书均支持配置多个 Webhook 目标并发推送；修改渠道、过滤规则与监控参数保存即热生效，无需重启。

```mermaid
flowchart LR
    AM["Alertmanager Webhook"] --> Engine["接收与多维过滤引擎"]
    CH["ClickHouse 大流量巡检"] --> Engine
    KF["Kafka UI 积压巡检"] --> Engine
    Engine -- "拦截" --> Store["告警审计存储 (alerts.jsonl)"]
    Engine -- "放行" --> Sender["消息渲染与并发推送 (限流/分批/校验)"]
    Sender --> WC["企业微信 / 钉钉 / 飞书"]
    Sender --> Store
    UI["内置 Web 控制台"] <--> Store
    UI <--> Cfg["config.yaml / .env 热重载"]
    Cfg -.-> Engine
    Cfg -.-> Sender
```

---

## 2. 核心功能与效果展示

### 告警消息排版（企业微信 / 钉钉 / 飞书）

- **企业微信分级高亮**：`P0` / `P1` 红色、`P2` 橙黄、`P3` 灰色，已恢复使用绿色（`info`），全面适配深色模式，自动省略冗余的「项目」字段。
- **结构化详情与恢复时长**：K8s `对象`（`namespace/pod`）与 `服务` 以行内代码高亮，`描述` 以引用块内 Markdown 代码块展示，已恢复告警自动计算中文持续时长（如 `9分20秒`）。
- **可靠性保障**：企微超长消息按 4000B 自动分批，全平台校验 HTTP 200 响应体中的业务错误码（`errcode` / `code`）。

![企业微信告警样式展示](docs/images/wechat-cards.png)

### 监控总览与告警审计

- 总览页展示核心 KPI、24 小时告警趋势堆叠图、级别分布环形图与各渠道投递健康度 / 平均延迟。
- 告警记录支持按状态、投递结果、来源、级别与关键词筛选，展示逐目标推送回执，支持查看全量标签/注解、导出 JSON 与一键创建屏蔽规则。

![监控总览](docs/images/dashboard.png)

![告警记录](docs/images/alerts.png)

### 多渠道多目标并发推送

- 每个渠道支持配置多个 Webhook 目标，支持自定义备注名、独立启停开关、密钥显隐以及未保存前的单目标 / 批量测连。

![通知渠道配置](docs/images/channels.png)

### 多维告警过滤与后台巡检

- 内置可视化多维过滤规则引擎，支持按状态（仅告警中 / 仅已恢复 / 全部）与任意字段/标签/注解组合放行或屏蔽，并提供常用快捷模板。
- 可选启用 ClickHouse 大流量异常检测与 Kafka UI 消费者组积压监控（配置中心支持在线测试连接与拉取消费组列表）。

![过滤规则引擎](docs/images/filter.png)

### 调试沙箱（在线预览与测试）

- 内置多种告警场景模板，一键 **Dry Run 预览**企微、钉钉、飞书排版与过滤判定结果（不污染统计），也支持真实发送测试并查看逐目标回执。

![调试沙箱](docs/images/simulator.png)

---

## 3. 快速部署与配置

服务支持**零配置平滑启动**，启动后直接访问 `http://<server-ip>:18082` 即可在 Web 控制台完成所有可视化配置。

### 3.1 快速启动

**方式一：Docker Compose（推荐）**

```bash
git clone https://github.com/bubua12/alert-webhook.git && cd alert-webhook
cp .env.example .env                    # 可选：配置 API_KEY 或 Webhook URL
mkdir -p conf data logs
docker compose up -d --build
```

**方式二：一键打包 / 二进制运行**

```bash
make package-linux                      # 交叉打包 Linux amd64（ARM64 用 package-linux-arm64）
cd dist/alert-webhook-linux-amd64
cp .env.example .env                    # 按需编辑环境变量
./start.sh                              # 启动服务（停止使用 ./stop.sh）
```

> 离线 / 内网服务器可将编译后的静态二进制搭配 `FROM scratch` Dockerfile 与宿主机 CA 证书运行，无需拉取基础镜像。

### 3.2 核心配置（`config.yaml`）

挂载目录 `./conf/config.yaml`（或通过 `-config` 指定路径）。完整字段说明见 [config-example.yaml](config-example.yaml) 与 [config-kafka-example.yaml](config-kafka-example.yaml)：

```yaml
server:
  port: "0.0.0.0:18082"
  ui_enabled: true                      # false 时仅保留 Webhook 与 API
  auth_token: ""                        # 非空时开启 Web 登录页与 /api/* 鉴权
  data_dir: "./data"
  log_dir: "./logs"

client:
  - wechat
  - dingtalk
  - feishu

notifiers:
  wechat:
    webhooks:
      - name: "运维主群"
        url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=YOUR_KEY"
        enabled: true
      - name: "值班备用群"
        url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=YOUR_KEY_2"
        enabled: true
  dingtalk:
    webhook_url: "https://oapi.dingtalk.com/robot/send?access_token=YOUR_TOKEN"   # 兼容旧版单地址写法
  feishu:
    webhooks:
      - "https://open.feishu.cn/open-apis/bot/v2/hook/YOUR_TOKEN"                # 支持字符串简写

filter:
  rules:                                # 高级多维规则（按顺序命中即停）
    - name: "屏蔽测试 Pod 告警中风暴"
      enabled: true
      action: "drop"                    # drop（拦截）| allow（放行）
      status: "firing"                  # all | firing | resolved
      match_mode: "all"                 # all（AND）| any（OR）
      conditions:
        - field: "alert_name"
          operator: "equals"
          value: "KubePodNotReady"
        - field: "label"
          key: "namespace"
          operator: "equals"
          value: "staging"
  alert_name:
    include: []
    exclude: ["*Test*"]
  severity:
    include: []
    exclude: ["info", "none"]

# 可选后台巡检（按需开启）
traffic_alert:
  enabled: false                        # ClickHouse Nginx 大流量检测
kafka_monitor:
  enabled: false                        # Kafka UI 消费者组积压检测
```

### 3.3 常用环境变量（`.env`）

优先级：`系统环境变量` > `.env` > `config.yaml` > 默认值。完整列表见 [.env.example](.env.example)：

| 环境变量 | 说明 |
| :--- | :--- |
| `API_KEY` | 开启 Web 控制台独立登录页与 `/api/*` 鉴权（请求头 `X-API-Key` 或 `Bearer`） |
| `ALERT_WEBHOOK_HOST_PORT` | Docker Compose 宿主机映射端口（默认 `18082`） |
| `ALERT_WEBHOOK_WECHAT_URL` / `_URLS` | 覆盖企业微信 Webhook（支持英文逗号分隔多个地址） |
| `ALERT_WEBHOOK_DINGTALK_URL` / `_URLS` | 覆盖钉钉 Webhook（支持英文逗号分隔多个地址） |
| `ALERT_WEBHOOK_FEISHU_URL` / `_URLS` | 覆盖飞书 Webhook（支持英文逗号分隔多个地址） |
| `ALERT_WEBHOOK_TRAFFIC_ENABLED` | 是否启用 ClickHouse 大流量告警（`true` / `false`） |
| `ALERT_WEBHOOK_KAFKA_ENABLED` | 是否启用 Kafka 消费积压监控（`true` / `false`） |
| `TZ` | 时区设置（默认 `Asia/Shanghai`） |

### 3.4 接入 Alertmanager

在 `alertmanager.yml` 中配置接收器指向本服务即可：

```yaml
receivers:
  - name: "webhook-notifier"
    webhook_configs:
      - url: "http://alert-webhook:18082/webhook-alert"   # 跨主机请替换为服务器 IP
        send_resolved: true
```

> **提示**：钉钉 / 飞书机器人暂未实现加签校验，如开启了安全设置，请在群机器人中添加**自定义关键字**（如 `Prometheus` 或 `告警`）或配置 **IP 白名单**。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
