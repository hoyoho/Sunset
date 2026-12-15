# Sunset

本地优先的人机协同工程文档工作台，内置 Streamable HTTP **MCP（Model Context Protocol）** 服务，将需求分解、设计评审、结构化条目管理、版本冻结与项目记忆统一在一个基于本地目录与 SQLite 的工作区中。

## 核心特性

- **12 类工程目录与类型治理**：初始化工作区自动生成 `01_原始需求` 至 `12_综合目录`（及 `09_问题跟踪` 下的 `需求变更 / 缺陷记录 / 综合问题`），按目录自动匹配自由文本或结构化 Markdown 表格模式。
- **版本迭代与单向状态机**：版本化文档按 `*_v0.1.md`、`*_v0.2.md` 管理，状态仅允许单向流转 `editable（编辑） → review（评审） → baseline（基线）`；历史版本自动标记为 `stale（已陈旧）`，仅允许对最新版本迭代新版本。
- **行级评审与版本对比**：在评审状态下可对正文/条目添加行级评论（`node:sqlite` 持久化），带评论时锁定编辑以防行号漂移；多版本文档支持直接在工具栏切换**版本对比**视图或通过 MCP `diff_versions` 核查改动。
- **工程追溯与影响面分析**：通过 `check_traceability` 自动扫描 `SR → AR → TC → Commit` 及问题单的引用链，识别未拆解/未测试需求与断链，并支持按 `entryId` 分析上下游影响范围。
- **本地持久化与安全防护**：`.sunset/sunset.db`（WAL 模式）保存文档状态、行级评论与 MCP 配置；删除走回收站阶段状态机与交互确认；MCP 绑定非本机地址时自动启用 Bearer Token 鉴权。

## 目录与编辑模式

| 分类 | 编辑模式 | 版本化 | 说明 |
| --- | --- | --- | --- |
| `01_原始需求`、`02_初始需求`、`04_架构设计`、`06_详细设计` | 自由文本 | 是 | 支持全文/局部替换、评论与版本迭代 |
| `03_系统需求`、`05_分配需求`、`08_测试用例` | 结构化条目 | 是 | 基于 `## 标题` + 两列表格管理条目、乐观锁 `expectHash` |
| `07_代码提交`、`09_问题跟踪` | 结构化条目 | 否 | 单文件管理上库记录、需求变更、缺陷与综合问题 |
| `10_项目记忆` | 结构化条目 | 否 | 支持相似标题查重，删除条目需人工确认 |
| `11_规范文件`、`12_综合目录` | 自由文本 | 否 | 支持创建多级子目录 |

## MCP 服务接入

默认在打开工作区后于 `http://127.0.0.1:3927/mcp` 启动：

- **本机监听（`127.0.0.1`）**：仅校验本机来源，无需 Token；可直接配合 `opencode.json` 等本地 MCP 客户端使用。
- **非本机监听（`0.0.0.0` 或局域网 IP）**：自动生成并持久化 Bearer Token，可在「设置 → MCP 服务」中查看、复制或重置；请求头需携带 `Authorization: Bearer <token>`。

常用 MCP 工具：
- 浏览与检索：`get_file_view`、`get_info`、`get_outline`、`search_project`、`read_source`、`search_source`、`get_entries`
- 版本与追溯：`diff_versions`、`check_traceability`、`iterate_document`、`set_status`
- 写入与评审：`patch_entry`、`patch_source`、`write_source`、`manage_comments`
- 附件管理：`save_asset`、`list_assets`、`read_asset`、`delete_asset`
- 项目记忆：`get_context_brief`、`search_memory`、`save_memory`、`save_checkpoint`、`get_checkpoint`、`audit_memory`

## 开发与验证

```bash
# 准备前端 vendor 资源并启动应用
npm start

# 运行单元测试与集成测试（node --test）
npm test

# 验证 Markdown / KaTeX / Mermaid 预览渲染与布局
npx electron scripts/check-markdown-preview.cjs

# 构建 Windows 安装包与便携版（输出至 dist/）
npm run build
```
