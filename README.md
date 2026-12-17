# Sunset

**本地优先的人机协同工程文档工作台** —— 基于本地文件系统与 SQLite（`node:sqlite`），内置 **Streamable HTTP MCP（Model Context Protocol）** 服务、多角色项目记忆引擎、双层会话归档与 **OpenCode V2** 记忆闭环插件，将需求分析、架构设计、结构化条目管理、版本冻结、行级评审与 AI Agent 长记忆统一在同一套工程工作区中。

---

## 第一次使用

1. 启动后选择「新建工程」初始化 13 个分类，或「打开工程」选择已有目录。打开空目录后也可以直接初始化。欢迎页保留最近打开的 5 个工程。
2. 想先试用时，选「创建示例工程」。Sunset 会在选定位置新建独立的示例目录，并打开一份可编辑的架构设计。
3. 修改文档后按 `Ctrl+S` 保存。提交评审后可右键点击正文添加评论。评审结束后可确认基线，需要继续修改则迭代新版本。
4. 同时处理多个工程时，选择「文件 → 新建窗口」或按 `Ctrl+Shift+N`。新窗口从欢迎页开始，原窗口保留未保存的草稿。选择已在其他窗口打开的工程会切回对应窗口。
5. 命令行或快捷方式可使用 `Sunset.exe --directory="D:\Projects\工程 A"` 指定工程。启动时优先打开指定目录。Sunset 已运行时，已有窗口会被激活，尚未打开的工程会使用新窗口。路径不存在、不可访问或指向普通文件时，Sunset 会忽略该参数，按常规方式启动。

编辑期间，如果 AI 或外部编辑器改了同一文件，桌面端保存时会对照打开时的原文，按行合并互不重叠的改动。冲突时文件保持原样，可以复制草稿、继续编辑、载入磁盘版或明确选择用草稿覆盖全文。继续编辑会在当前窗口保留草稿。

## 整体架构与协同闭环

```mermaid
flowchart LR
  User["开发者 / 评审人"] <-->|"所见即所得 & 源码编辑 / 行级评审"| Desktop["Sunset 桌面端 (Electron)"]
  Agent["AI Agent / OpenCode V2"] <-->|"Streamable HTTP MCP (29 个可见工具)"| MCP["内置 MCP 服务 (:3927/mcp)"]
  Plugin["OpenCode 记忆闭环插件"] -->|"冷启动 / 压缩镜像 / 双层 JSONL / 附件去重"| MCP
  Desktop <--> FS["本地工程目录 (01–13 分类 + _vX.Y 版本隔离)"]
  Desktop <--> DB[".sunset/sunset.db (状态 / 评论 / 索引 / 密钥)"]
  MCP <--> FS
  MCP <--> DB
```

---

## 核心能力

### 1. 13 类工程目录与类型治理
- 初始化工作区自动生成 `01_原始需求` 至 `13_会话历史`，同时初始化 `09_问题跟踪`（`需求变更`、`缺陷记录`、`综合问题`）与 `10_项目记忆/共享`。
- 按目录规则自动绑定编辑模式（**自由文本 Markdown** / **结构化表格条目** / **只读 `.jsonl` 日志**）、是否版本化、状态流转与可用 MCP 工具集。

### 2. 物理版本隔离、单向状态机与附件管理
- **物理版本目录**：版本化文档存于 `_v0.1/`、`_v0.2/` 子目录中（如 `04_架构设计/认证方案/_v0.1/认证方案_v0.1.md`），迭代新版本时自动继承同级非 `.md`/`.jsonl` 附件，相对引用 `./arch.png` 无需改名且不串版本。
- **单向状态机**。版本化文档依次进入编辑、评审、基线状态。评审和基线的正文在源码与所见即所得模式下均为只读，基线同时锁定评论。只能从最新评审或基线版本迭代，历史版本标为已陈旧。
- **通用附件管理**：支持单文件最大 `10MB` 的位图（`.png` / `.jpg` / `.jpeg` / `.webp` / `.gif` / `.bmp`）、矢量与图表源码（`.svg` / `.drawio` / `.excalidraw` / `.puml` / `.plantuml`）、`.pdf` 与文本数据（`.csv` / `.tsv` / `.json` / `.yaml` / `.yml` / `.xml` / `.txt` / `.log`）；通过 `read_asset` 读取位图时可直接返回原生 MCP image 块供多模态模型识图。

### 3. 双模桌面编辑与阅读体验
- **侧栏与专注模式**。编辑时自动收起空评论栏，评审时展开。用「视图」菜单或 `Ctrl+Shift+B` 切换侧栏、`Ctrl+Shift+Y` 切换评论栏、`F8` 切换专注模式。拖动分隔线后自动记住宽度，双击恢复默认宽度。
- **双模编辑**：内置 **ProseMirror 所见即所得**与 **CodeMirror 6 源码**两种编辑模式（`Ctrl+/` 快速切换），支持中文标点紧邻汉字（CJK 强调）双向无损解析、`KaTeX` 数学公式与表格单元格 `<br>` 往返。
- **图表与媒体查看**：支持 `Mermaid` 渲染与 HTML 标签 SVG 净化；正文图片与 Mermaid 图表均支持右键「放大查看」悬浮查看器（滚轮/`Ctrl`+滚轮缩放、拖拽与快捷键重置）。
- **编辑器视图设置**：菜单栏「设置 → 编辑器」提供格式工具栏开关、**代码折行**（同时控制代码块、源码视图与 `13_会话历史` `.jsonl` 日志）、**单行换行**与**面板宽度**（`标准` `860px` / `宽屏` `1120px` / `超宽` `1440px` / `全宽` `100%`）四档预设。
- **行级评审、Diff 与工程追溯**：`review` 状态下支持行级评论，存在评论时自动锁定正文/条目修改以防行号漂移；多版本支持一键切换**版本对比**；`check_traceability` 自动检查 `SR → AR → TC → Commit` 追溯覆盖率、孤儿条目、断链与环引用。

### 4. 多角色项目记忆与本地混合语义检索
- **角色分目录 + 共享加权**：支持按角色建档（如 `10_项目记忆/架构师/...`、`10_项目记忆/开发/...`）并与 `10_项目记忆/共享` 协同检索；`save_memory` 自动查重并返回质量告警，支持 `supersedes` 淘汰旧结论与 `source` 证据路径锚定。
- **混合语义检索**：内置中英文分词 + 概念向量词表 + RRF 融合排序，支持零字面重叠同义词召回；同时可在「设置 → Embedding 服务」配置外部兼容向量模型（失败自动离线降级）。
- **记忆体检与压缩恢复**：`audit_memory` 确定性扫描重复、陈旧与失效 `source` 引用；`save_checkpoint` / `get_checkpoint` / `get_context_brief` 为会话压缩提供结构化现场恢复。

### 5. `13_会话历史` 双层 JSONL 归档与 OpenCode V2 闭环
- 每轮对话增量归档至 `13_会话历史/<sessionId>/transcript/transcript.jsonl`（精简版，超长工具输出按阈值折叠截断）与 `transcript_full/transcript_full.jsonl`（完整原文与 Thinking），两层文件保持严格 `1:1` 行号对齐。
- 自动提取用户粘贴图片与 `read` 工具读取图片，按内容哈希去重写入对应会话附件目录并在 JSONL 记录中锚定相对引用；支持 Rewind / Compaction 同步回退；桌面端自动将 `13_会话历史` 锁定为只读等宽查看视图，并默认将其隔离在普通 `search_project` 之外。

### 6. 本地持久化与安全边界
- 所有写入强制校验工作区根路径、拒绝路径穿越与符号链接逃逸，采用临时文件原子替换（`atomic`）与写队列超时中止保护。
- 文档状态、行级评论与 MCP 服务配置保存在 `.sunset/sunset.db`（WAL 模式）；删除文档进入回收站状态机；非本机监听自动生成并持久化 Bearer Token 到 `sunset.db`。

---

## 目录规范与工作区布局

### 13 类工程目录

| 分类 | 编辑模式 | 版本化 | 说明 |
| --- | --- | --- | --- |
| `01_原始需求`、`02_初始需求` | 自由文本 | 是 | 支持全文/局部补丁替换、评论与 `_vX.Y/` 版本迭代 |
| `03_系统需求`、`05_分配需求`、`08_测试用例` | 结构化条目 | 是 | 按 `## 标题` + 两列表格管理条目、乐观锁 `expectHash` 与版本迭代 |
| `04_架构设计`、`06_详细设计` | 自由文本 | 是 | 支持全文/局部补丁、Mermaid/公式、版本化附件与迭代 |
| `07_代码提交` | 结构化条目 | 否 | 单文件记录代码上库与提交关联 |
| `09_问题跟踪` | 结构化条目 | 否 | 初始化含 `需求变更`、`缺陷记录`、`综合问题` 三个子目录 |
| `10_项目记忆` | 结构化条目 | 否 | 初始化含 `共享` 目录，支持多角色子目录与 `save_memory` / `search_memory` / `audit_memory` |
| `11_规范文件`、`12_综合目录` | 自由文本 | 否 | 支持多级子目录；`12_综合目录` 支持评审评论 |
| `13_会话历史` | 只读 `.jsonl` | 否 | 按 `<sessionId>/transcript/` 与 `transcript_full/` 存储，默认隔离于全局搜索 |

### 典型目录树示例

```text
<工作区根目录>/
├── .sunset/
│   └── sunset.db                              # 状态、行级评论、Checkpoint、MCP 鉴权密钥
├── 04_架构设计/
│   └── 认证方案/
│       └── _v0.1/
│           ├── 认证方案_v0.1.md
│           └── arch.png                       # 随版本隔离并自动继承的附件
├── 09_问题跟踪/
│   ├── 需求变更/需求变更.md
│   ├── 缺陷记录/缺陷记录.md
│   └── 综合问题/综合问题.md
├── 10_项目记忆/
│   ├── 共享/
│   └── DEV/
└── 13_会话历史/
    └── ses_xxxx/
        ├── transcript/
        │   ├── transcript.jsonl
        │   └── paste-xxxx.png                 # 会话归档去重图片附件
        └── transcript_full/
            └── transcript_full.jsonl
```

---

## MCP 服务接入

打开工作区后，桌面端默认在 `http://127.0.0.1:3927/mcp` 启动 Streamable HTTP MCP 服务：

- **多窗口**。每个窗口独立连接自己的工程。未配置过端口的工程遇到其他窗口占用默认端口时，会从 `3928` 到 `3977` 依次尝试，全部不可用时由系统分配，并保存实际端口。请在各窗口的「设置 → MCP 服务」中核对地址，分别配置对应工程的 AI 客户端。已保存的端口发生冲突时需要手动调整。
- **本机监听（`127.0.0.1`）**：仅校验本机来源，无需 Bearer Token。
- **非本机监听（`0.0.0.0` 或局域网 IP）**：首次启用时自动生成 Bearer Token 并持久化写入 `.sunset/sunset.db`（工程重启密钥不变），可在「设置 → MCP 服务」中查看、复制配置片段或重置密钥；客户端请求需携带 `Authorization: Bearer <token>`。

### 客户端配置示例（`opencode.json` / `opencode.jsonc`）

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "sunset": {
        "type": "remote",
        "url": "http://127.0.0.1:3927/mcp",
        "enabled": true
        // 非本机监听时添加：
        // "headers": { "Authorization": "Bearer <你的密钥>" }
      }
    }
  }
}
```

### MCP 工具一览（29 个对外可见工具）

| 分组 | 工具名称 |
| --- | --- |
| 浏览与检索 | `get_file_view`、`get_info`、`get_outline`、`search_project`、`read_source`、`search_source`、`get_entries` |
| 写入与版本 | `create_file`、`create_directory`、`patch_entry`、`patch_source`、`write_source`、`iterate_document`、`delete_file`、`delete_directory` |
| 评审、Diff 与追溯 | `manage_comments`、`set_status`、`diff_versions`、`check_traceability` |
| 通用附件 | `save_asset`、`list_assets`、`read_asset`、`delete_asset` |
| 记忆与压缩恢复 | `get_context_brief`、`search_memory`、`save_memory`、`save_checkpoint`、`get_checkpoint`、`audit_memory` |

> 注：另包含 `archive_session` 以及兼容旧工具名（`get_status`、`get_comments`、`add_comment`、`update_comment`、`delete_comment`）共 6 个后台/兼容工具，默认隐藏于 `tools/list` 以节省模型上下文，供插件与兼容客户端直接调用。

---

## OpenCode V2 插件安装与更新

插件源码位于 `integrations/opencode/`，支持编译为独立单文件或生成离线 `.tgz` 部署到其他机器。详细说明见 [integrations/opencode/README.md](integrations/opencode/README.md)。

### 首次安装（编译单文件并全局部署）

在仓库根目录执行（设置 `ELECTRON_SKIP_BINARY_DOWNLOAD=1` 可跳过 ~110MB Electron 二进制下载）：

```powershell
# Windows PowerShell
$env:ELECTRON_SKIP_BINARY_DOWNLOAD="1"
npm install
npm run opencode:build
npm run opencode:install
```

```bash
# macOS / Linux
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install
npm run opencode:build
npm run opencode:install
```

### 已安装机器手动更新

- **源码机器更新**（拉取最新代码后重新编译并覆盖全局插件目录）：

  ```bash
  git pull
  npm run opencode:build
  npm run opencode:install
  ```

- **离线 / 跨机打包分发**：在源码机执行 `npm run opencode:build` 后进入 `integrations/opencode` 执行 `npm pack`，将生成的 `opencode-sunset-memory-compaction-1.0.0.tgz` 拷贝到目标机器执行 `npm install -g ./opencode-sunset-memory-compaction-1.0.0.tgz && sunset-opencode-plugin --global`。

---

## 开发、测试与构建

```bash
# 准备前端 vendor 资源并启动桌面应用
npm start

# 运行单元测试与集成测试（node --test）
npm test

# 使用 Electron 验证 Markdown / KaTeX / Mermaid 实际渲染与布局
npx electron scripts/check-markdown-preview.cjs

# 在隔离的临时工程中验证引导、保存冲突、评审和迭代
npx electron scripts/check-workspace.cjs

# 在多个窗口中验证工程隔离、草稿和本机 MCP 服务
npx electron scripts/check-multi-window.cjs

# 验证启动参数、端口冲突提示、关窗重开和停服异常清理
npx electron scripts/check-window-lifecycle.cjs

# 编译 OpenCode V2 单文件插件
npm run opencode:build

# 构建目录版 / Windows 安装包（dist/） / Linux RPM 包
npm run pack
npm run build
npm run build:rpm
```
