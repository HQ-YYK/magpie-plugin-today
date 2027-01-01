<div align="center">

<a href="https://github.com/HQ-YYK/magpie-plugin-today"><img src="https://raw.githubusercontent.com/HQ-YYK/magpie-plugin-today/main/assets/icon.png" width="104" alt="Today AI"></a>

# magpie-plugin-today

### Today AI 国内站 + 国际站，一包双端，原生工具调用。

**把你的 Today AI 国内站（`todayai.cn`）与国际站（`today.ai`）套餐，接入任意 Agent。**<br>
浏览器一键隔离登录、真 WebSocket 流式推送、实时模型目录、`reasoning_content` 思考透传、<br>
以及双站点原生工具调用（`tool_calls`）—— 纯 Node ESM，零运行时依赖。

[![npm](https://img.shields.io/npm/v/magpie-plugin-today?label=npm&color=111111)](https://www.npmjs.com/package/magpie-plugin-today) [![Stars](https://img.shields.io/github/stars/HQ-YYK/magpie-plugin-today?style=flat&color=111111)](https://github.com/HQ-YYK/magpie-plugin-today/stargazers) [![Node](https://img.shields.io/badge/node-%3E%3D22.19-111111)](package.json) [![License](https://img.shields.io/badge/license-MIT-111111)](LICENSE)<br>
![macOS](https://img.shields.io/badge/macOS-000000?logo=apple&logoColor=white) ![Windows](https://img.shields.io/badge/Windows-0078D4?logo=windows&logoColor=white) ![Linux](https://img.shields.io/badge/Linux-FCC624?logo=linux&logoColor=black) ![OpenCode](https://img.shields.io/badge/OpenCode-1.x%20%2F%202.x-111111)

**[快速开始](#快速开始)** &nbsp;·&nbsp; **[双端供应商](#双端供应商)** &nbsp;·&nbsp; **[核心能力](#核心能力)** &nbsp;·&nbsp; **[隐私与安全](#隐私与安全)** &nbsp;·&nbsp; **[更新日志](CHANGELOG.md)** &nbsp;·&nbsp; [English](README.md) · **简体中文**

</div>

<br>

> [!WARNING]
> **非官方插件，存在限流与封号风险（`BANNED_USER`），风险自负。** 本插件通过模拟 Today AI 客户端协议接入，上游协议与风控策略随时可能变更，自动化或高并发调用可能违反服务条款。实测国际站（`today.ai`）免费号在共享代理 IP、频繁切换节点或高频并发场景下较易触发封号。仅供个人自用，建议使用备用号、固定单一干净网络节点并控制使用频率，请勿用于批量或滥用场景。若同时启用了 `magpie-providers-hub` 的 `hub-today` / `hub-today-intl`，两端共用同一 Today 账号额度池。

## 快速开始

**1 · 安装插件。** 打开 **[magpie](https://usemagpie.ai/zh/)** → **插件 → 发现** → 搜索 **`Today AI`**（或输入 `magpie-plugin-today`）→ 点击 **安装**。

也可以在终端里装：

```sh
magpie plugin add magpie-plugin-today
```

**2 · 登录账号。** 进入 **供应商 → 添加供应商**，选择 **Today AI**（国内站 `today`）或 **Today AI Global**（国际站 `today-global`），点击 **浏览器一键登录** —— 自动弹出独立临时 Chrome / Edge 窗口完成官方登录（国际站可直接 Google / Apple），登完自动关窗并保存可自动续期的会话 Cookie。

```sh
magpie plugin login today         # 国内站（todayai.cn）
magpie plugin login today-global  # 国际站（today.ai）
```

<sub>无桌面浏览器（如无头 Linux / SSH）？可直接在登录页选 **手机号短信验证码（国内站）**、**邮箱验证码（国际站）** 或 **粘贴 Cookie / Bearer**。</sub>

**3 · 给 Agent 选模型。** 打开 **Agent** 页，选择你的客户端（Claude Code / Codex / OpenCode / Cursor / ZCode 等），选中账号实时拉取的 `today/<模型>` 或 `today-global/<模型>` 即可开始使用。

## 双端供应商

一包双端，两个站点拥有完全独立的 provider ID、鉴权域名、会话隔离、模型目录与 connector 设备：

| Provider ID | 站点 | API / Auth 域名 | 登录方式 |
| :-- | :-- | :-- | :-- |
| `today` | Today AI 国内站（`todayai.cn`） | `api.todayai.cn` / `auth.todayai.cn` | **浏览器一键登录**、手机号短信验证码、粘贴 Cookie / Bearer |
| `today-global` | Today AI 国际站（`today.ai`） | `api.today.ai` / `auth.today.ai` | **浏览器一键登录**（Google / Apple / 邮箱）、邮箱验证码、粘贴 Cookie / Bearer |

## 工作原理

```mermaid
flowchart LR
  A["任意 Agent<br/>Claude Code · Codex · OpenCode"] --> M["magpie 网关<br/>127.0.0.1:3425"]
  M --> P["magpie-plugin-today<br/>today · today-global"]
  P -- "WebSocket + Device Tools<br/>invocation.request / result" --> T["Today AI 官方 API<br/>todayai.cn · today.ai"]
  P -. "HTTP 轮询兜底" .-> T
```

## 核心能力

| | |
| :-- | :-- |
| **双站点原生工具调用** | 请求携带 OpenAI `tools[]` 时，按 `(站点, 账号)` 幂等复用 connector 设备并在 WS 握手后上报工具目录；收到 `invocation.request` 挂起当前 run 并返回标准 `tool_calls`（流式、非流式及多步链式工具调用全支持），Agent 回传 `role: "tool"` 后沿同一条 WebSocket 续跑完成回答。 |
| **真 WebSocket 流式推送** | 直连 Today canonical WebSocket（`event.push`）实时逐段输出，断线或受代理阻断时自动降级 HTTP 轮询补齐。 |
| **实时模型目录（v2 + v1）** | 优先从 `/v1/model-services/catalog` 与 `/v1/model-services/selection` 拉取账号全部官方及 BYOK 自定义模型（无缝兼容国际站 `today.ai`），不可用时自动回退 `/v1/pricing/status`；按账号持锁串行完成「切档 `PUT` → 发消息 `POST`」，杜绝并发串模，切档被拒直接报错不静默顶替。 |
| **思考透传与首轮 `system`** | 将 Today 思考过程透传为标准 `reasoning_content`（流式与非流式均支持），并在每个新建任务会话首轮自动保留 `system` / `developer` 指令。 |
| **按会话任务隔离** | 默认每个 magpie session 映射独立的 Today task conversation，不污染主会话，也绝不调用 `message-deletions` 抹除历史记录。 |
| **图片附件（防 SSRF）** | 仅接受 `data:image/*;base64,...` 数据 URL 上传至 `/v1/files`，拒绝拉取任何远程或局域网 HTTP 地址。 |
| **额度面板与限流透传** | 完整映射套餐额度与重置窗口：月度「用量」窗口带 `resetsAt`，`复杂任务 / 定时任务 / 每日简报 / 记忆更新 / 云电脑` 是同一套餐额度的消耗分类，按 `aside` 明细展示；`/v1/pricing/resets` 的重置卡（手动重置机会）按当前 `items + totalCount` 形状计数并列出真实到期时间（`2199-12-31` 哨兵不算）；只有 `subscriptionState` 为 `active/trialing/renewing` 才报 `renew: auto`，`none`/取消/过期报 `off`。上游 `429` 自动透传 `Retry-After`，`TokenKeeper` 并发换票自动去重。 |

## 支持平台与宿主

纯 Node ESM 实现，**0 运行时依赖**，无原生二进制与平台绑定命令：

| 平台 / 宿主 | 支持情况 | 浏览器一键登录自动检测 |
| :-- | :-- | :-- |
| **macOS**（Apple Silicon / Intel） | 支持 | Chrome、Edge、Chromium、Brave（`/Applications`、`~/Applications`） |
| **Windows** | 支持（已实机验证） | Chrome、Edge、Brave（`Program Files`、`LocalAppData`） |
| **Linux** | 支持 | `google-chrome`、`chromium`、`microsoft-edge`、`brave-browser` |
| **magpie 桌面版 & CLI** | 支持 | 插件发现页一键安装，或 `magpie plugin add magpie-plugin-today` |
| **OpenCode 1.x / 2.x** | 支持 | 独立兼容入口 `opencode.mjs`（1.x）与 `opencode2.mjs`（2.x） |

## 隐私与安全

| | |
| :-- | :-- |
| **不碰钥匙串与日常浏览器** | 浏览器一键登录始终使用全新临时 `--user-data-dir`，完成或取消后立即关窗并删除临时目录，绝不读取日常浏览器 Cookie 数据库、OS Keychain 或 Windows DPAPI。 |
| **仅限本机回环 + 严域白名单** | CDP 调试端口仅绑定 `127.0.0.1` 随机端口，严格校验目标站点域白名单，仅提取官方会话 Cookie。 |
| **不隐藏对话历史** | 绝不调用 `message-deletions` 删记录，所有隔离任务会话在账号内清晰可查。 |
| **零第三方请求** | 除 `todayai.cn` 与 `today.ai` 官方域名外，不向任何第三方发送数据。 |

## 选项与环境变量

```sh
magpie plugin options today '{"isolation":"task","attachments":true,"reasoning":true,"tools":true,"contextWindow":200000}'
magpie plugin options today-global '{"isolation":"task","attachments":true,"reasoning":true,"tools":true,"contextWindow":200000}'
```

| 选项 | 默认值 | 说明 |
| :-- | :-- | :-- |
| `isolation` | `"task"` | `"task"` 为每 session 独立任务会话（首轮保留 `system` 指令）；`"main"` 共用账号主会话 |
| `tools` | `true` | 是否开启双站点原生设备工具调用（`capabilities.toolcall: true`） |
| `reasoning` | `true` | 是否将思考过程透传为标准 `reasoning_content` |
| `attachments` | `true` | 是否上传 `data:image/*` 附件并声明图片输入能力 |
| `contextWindow` | `200000` | 声明给 Agent 的上下文窗口（Today 单条消息硬限 1 MiB） |

<sub>可选环境变量：`TODAY_BROWSER`（自定义 Chrome / Edge 路径）、`TODAY_BROWSER_PROFILE`（可选持久隔离配置目录，默认留空即用完即删）、`TODAY_CN_{API,WEB,AUTH}_BASE`、`TODAY_GLOBAL_{API,WEB,AUTH}_BASE`。</sub>

## 开发与测试

```sh
npm test       # 43 项离线单元、契约、双端端到端与工具调用测试
npm run probe  # 对 todayai.cn 与 today.ai 真 API 探测端点与验证码字段语义（无需账号）
```

## 致谢

本项目的协议梳理、双端组织、设备工具调用与社区规范参考并致敬以下开源项目：

- [Souitou-iop/magpie-plugin-today-auth](https://github.com/Souitou-iop/magpie-plugin-today-auth)：Today AI（`todayai.cn`）canonical 消息协议、设备注册、任务会话隔离、图片附件上传、额度窗口映射与手机号验证码登录实现。
- [Cheyenne-xu/magpie-plugin-today-auth](https://github.com/Cheyenne-xu/magpie-plugin-today-auth)：Today AI connector 设备侧工具调用协议（`/registry/devices/{id}/tools` 与 WebSocket `invocation.request` / `invocation.result` 挂起续跑机制）。
- [magpie-community/plugins · workbuddy](https://github.com/magpie-community/plugins/tree/main/packages/workbuddy)：Magpie 社区一包双端（国内站 + 国际站）插件架构、OpenCode 1.x / 2.x 兼容入口及社区合规实践。

## 许可证

[MIT](LICENSE)
