# 能力管理（dsh-capability-manager）

在 DeepSeek Harness 中为 **Skill 与 MCP** 提供统一的三级可用性管理。用户入口只为三层没有新增概念：

- **全局**：侧栏「能力管理」。
- **工作区**：工作区行的「…」菜单 →带图标的「能力管理」。
- **对话**：原版模式选择之后的「能力管理」入口（已有对话在页头，空白新对话在新对话行），样式与原生模式选择一致（图标＋文字，不使用胶囊）；对话的「…」菜单也提供「能力管理」。

三个级别都使用同一种开关显示当前生效状态。工作区与对话级拨动开关会在本层写入显式开启或关闭；未写入显式值前跟随上一级，写入后由本层决定。把工作区或对话的开关拨回与上一级相同的值时，会自动清除本层覆盖，来源重新显示为上一级（单项下不显示继承／恢复继承按钮）。全局是默认值。最终结果按「对话显式 → 工作区显式 → 全局默认」解析，父级修改不会改写子级显式设置。

## 安装与本机构建

```bash
pnpm install --ignore-scripts
pnpm run build
```

（`esbuild` 的预编译二进制随可选依赖安装，无需执行其 postinstall；若不使用 `--ignore-scripts`，pnpm 会提示有被忽略的构建脚本，但构建仍可使用。）

然后在 DSH 的 **插件 → 添加插件** 中选择本目录（或把目录作为本地包安装）。插件的 Host 入口是 `index.js`，浏览器入口是已经构建好的 `lib/client.js`。

## 从旧版 `capability-center` 升级

本版本已彻底改名为 `dsh-capability-manager`。首次加载新版时，如果新数据目录不存在而旧目录存在，会把整个 `$DSH_HOME/capability-center/` 移动到 `$DSH_HOME/capability-manager/`，保留所有 profile 的策略；跨卷或直接移动失败时会先复制到临时目录，再切换为新目录。如果新目录已经存在，则不会覆盖，也不会删除旧目录。

浏览器中的「隐藏只读」偏好会自动从旧 localStorage key 迁移到新 key。HTTP 路由和自定义请求头也改为 `capability-manager` / `x-dsh-capability-manager`。

由于 Desktop 当前安装记录仍引用旧包名，需要在 DSH 的插件管理中**移除旧的能力管理插件，再通过「添加插件」重新选择本目录安装**。重新加载新版后，旧策略目录会自动迁移。

## 当前实现范围

### 已实现

- 三态策略文档、修订号比较、原子写入、冲突错误：`src/core.js`。
- Skill：本地文件来源（`~/.dsh/skills`、`~/.agents/skills`、项目 `.dsh/skills`、项目 `.agents/skills`）的 provider 覆盖；关闭时模型目录与 `/` 技能菜单都不再提供它，不修改 `SKILL.md`。只在每个 live Agent 的技能层注册影子 provider；允许的 Skill 不返回影子，因此不改变原来源胜出者。
- MCP：识别 connectors 管理的 Profile MCP 行；用 `tools.restrict()` 加执行前 guard 控制**直连工具**的可见性。需要连接器服务可用且 `servers.available` 为真；来源 ID 或服务名有歧义时只读。
- 工作区菜单末尾带分隔线与图标的「能力管理」入口；对话「…」菜单（会话行与会话页头）中的「能力管理」入口；原版模式选择后的「能力管理」入口（图标＋文字，不使用胶囊）；全局「能力管理」整页。
- 工作区与对话的能力面板都使用屏幕居中的模态窗口；面板内三级统一使用开关。
- 所有设置面板都有「隐藏只读」开关，隐藏所有只读项；该偏好通过 localStorage 在同页三个面板与多个标签页间同步。
- 中文界面、浅色/深色主题 token、键盘可操作的统一开关。
- 测试：`node --test tests/*.test.mjs`。

### 当前 DSH 版本下的限制

- **MCP 是有限模式**。DSH 0.3.0-rc.4 没有向第三方提供按 Agent 作用域隐藏 MCP 的官方接口；`tools.restrict()` 不影响 on-demand 加载到 Agent 自有作用域的工具，`mcp-resources` 的共享资源工具、服务器名提示和 MCP instructions 也不能由 `restrict()` 完整移除。界面会明确标出「部分生效」。隐藏不会停止 MCP 服务，也不会撤销授权。
- **Skill 只覆盖本地文件来源**。内置、运行时注册、preset 注入且没有本地文件路径来源的 Skill 是只读项，不能在本插件中开/关。`skill:<name>` 是所有同名候选的共享逻辑键；不同工作区的同名本地 Skill 会共用全局默认。
- **`/` 菜单使用兼容过滤器**。能力管理包装当前 `/skill` 输入源（这是 DSH 的内部源表）以过滤隐藏名称；Host 的 provider 影子与 `/` 过滤同时生效。策略改变时 Host 会发出 `plugin-manager/changed`（`dsh-client-ui-skill` 用它清空按 Session 的目录缓存），使恢复开启的 Skill 能重新出现在 `/` 菜单。如果上游源结构或缓存事件改变，模型目录仍由 Host 路径保护，但 `/` 菜单可能需要上游提供正式的失效通道。
- 不修改 Skill 文件、不修改 MCP 配置/凭据、不启停 MCP 进程、不安装/卸载插件。
- `mcpManager` 只治理全局平面；本版本不接入静态 `dsh-mcp-client` 行或 preset 作用域 MCP。没有稳定身份的运行期 MCP 只读。
- 损坏的策略文档不会静默当作继承：运行时会 fail-closed，清单接口返回错误，界面提供「重置本作用域策略」恢复入口。当前没有“沿用上一份有效快照”的降级模式，也不支持一次修复祖先层级的损坏。
- 不包含批量开关、恢复/清理孤立策略、用量统计、内容审计或策略导入导出。

## 工作原理

Host 只在当前 profile 的数据目录下保存策略：

```text
$DSH_HOME/capability-manager/<profile>/v1/
  global.json
  workspaces/<workspaceId>.json
  conversations/<sessionId>.json
```

每个文档有 `version`、`revision` 和 `entries`；缺失条目表示继承（全局缺失表示默认开）。每个 Agent 的 Skill 层注册一个只返回隐藏本地 Skill 的 provider；每次 MCP 刷新只对能唯一归属的直连工具安装 `restrict`/guard。Agent 创建、销毁、工具变更、MCP 状态变更和策略写入都会触发刷新。

HTTP 接口位于 `/api/capability-manager/`：

- `GET inventory?kind=global|workspace|session&id=…`
- `POST decision`，要求 `x-dsh-capability-manager: 1` 和期望修订号
- `POST reset`，只允许重置损坏的本作用域策略文档，并要求同一个自定义请求头
- `GET health`

路由使用 DSH 的 `required` 认证策略，不开放匿名入口。

## 设计文档

完整设计见 [能力管理设计文档](docs/能力管理-Skill与MCP三级可用性设计.md)。
