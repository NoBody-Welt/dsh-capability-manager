# 能力管理（@nobody-welt/dsh-capability-manager）

在 DeepSeek Harness 中为 **Skill 与 MCP** 提供统一的三级可用性管理。用户入口只为三层没有新增概念：

- **全局**：侧栏「能力管理」。
- **工作区**：工作区行的「…」菜单 →带图标的「能力管理」。
- **对话**：原版模式选择之后的「能力管理」入口（已有对话在页头，空白新对话在新对话行），样式与原生模式选择一致（图标＋文字，不使用胶囊）；对话的「…」菜单也提供「能力管理」。

0.5.0 起，自动同步是**插件设置**中的 profile 级全局总开关（默认开启），不再逐项配置。开启时，未锚定的工作区自动跟随全局，未锚定的对话自动跟随所属工作区；已锚定的项由本层决定，永远不会被自动覆盖。关闭后，所有未锚定的工作区与普通对话冻结为“暂停自动同步”的快照，上级修改不再自动影响下级，并可在上级卡片上手动“同步”或“强制同步”。

三个级别仍然共用同一套卡片和开关。工作区／对话拨动开关或点击“跟随”会写入一个**本层锚定值**；把开关拨回与上级相同的值也不会自动清除锚定。卡片底部使用同款小按钮：可下发的上级卡片显示“同步”；工作区／对话卡片上，跟随中显示“跟随”，点击后立即锚定当前值并显示“锚定”，再点一次即恢复跟随上级。自动同步总开关位于 **插件 → 能力管理 → 设置**。

0.3.x 起，三个控制面板中的每个 Skill／MCP 都使用独立的半透明卡片。点击卡片正文可查看详情：Skill 的 `SKILL.md` 按安全 Markdown 渲染，MCP 展示脱敏后的状态与配置摘要。满足条件的来源可进入 DSH 内的大尺寸编辑窗，Skill 提供源码与实时预览，MCP 提供受支持字段与实时摘要。**开关仍只修改可用性；内容／配置只有在编辑窗显式点击保存才改变。**

## 安装与本机构建

```bash
pnpm install --ignore-scripts
pnpm run build
```

（`esbuild` 的预编译二进制随可选依赖安装，无需执行其 postinstall；若不使用 `--ignore-scripts`，pnpm 会提示有被忽略的构建脚本，但构建仍可使用。）

发布版可在 DSH 的 **插件 → 添加插件** 中安装 `@nobody-welt/dsh-capability-manager@0.5.7`。本地开发时也可以选择本目录（或把目录作为本地包安装）。插件的 Host 入口是 `index.js`，浏览器入口是已经构建好的 `lib/client.js`。

## DSH 0.4 兼容更新

本版本面向 DSH `0.4.0-rc.1`，兼容声明已更新为 `engines.dsh: ^0.4.0-rc.1`，Node 要求与 DSH 一致（`^24.22.3 || >=26.13.1`）。

DSH 0.4 的工作区不再有单一的 `workspace.path`，而是通过 `workspaceRegistry.environments` 读取默认环境中的一组目录。本插件已改为从默认环境读取目录：工作区级清单、全局清单和工作区详情的 Skill 扫描会覆盖该环境的所有目录，同一同名 Skill 只保留一个生效版本；保存与打开文件仍由 Host 通过目标 ID 校验真实路径。无需清除已有可用性策略。

会话级扫描和 Skill 门禁也改为优先读取 `ctx.workingDirectory.get(session)` 的当前工作目录，不再只依赖创建时的 `SessionHeader.cwd`（没有 live Session 或服务不可用时仍回退 header）。项目 Skill 根目录判定与 DSH 0.4 一致：只认最近的 `.git` 祖先，没有 `.git` 时使用当前目录。

如果 DSH 启动时已经因旧兼容声明跳过了本插件，更新后请完全退出并重新打开 DSH（或在插件管理中重新启用）；仅刷新页面不一定足以让 Host 重新执行兼容性检查。

## 从旧版 `capability-center` 升级

本版本已迁移到包名 `@nobody-welt/dsh-capability-manager`，数据目录仍保持 `capability-manager`。首次加载新版时，如果新数据目录不存在而旧目录存在，会把整个 `$DSH_HOME/capability-center/` 移动到 `$DSH_HOME/capability-manager/`，保留所有 profile 的策略；跨卷或直接移动失败时会先复制到临时目录，再切换为新目录。如果新目录已经存在，则不会覆盖，也不会删除旧目录。

由于 npm 包名变更，旧的 `dsh-capability-manager` 本地安装不会被自动替换：请在 DSH 的插件管理中移除旧条目，再安装 `@nobody-welt/dsh-capability-manager@0.5.7`（或重新选择本目录）。已有三级策略数据继续沿用，并按下述 v1→v2 规则惰性升级无需手动迁移。

浏览器中的「隐藏只读」偏好会自动从旧 localStorage key 迁移到新 key。HTTP 路由和自定义请求头也改为 `capability-manager` / `x-dsh-capability-manager`。

## 当前实现范围

### 已实现

- 策略文档 v2、修订号比较、原子写入、冲突错误：`src/core.js`。非全局条目区分本层锚定（`pin`）与暂停快照（`hold`），缺失表示跟随；旧版 v1 文档读取时等价迁移，下一次成功写入才原子升级为 v2。
- **插件级自动同步总开关**（0.5.0）：在 **插件 → 能力管理 → 设置** 中配置，默认开启；由 `Config.autoSync` 这个 volatile 字段持久化。开启时逐层自动跟随，关闭时所有未锚定项冻结为当前快照并出现手动同步入口；已锚定项在任何自动同步中都不被覆盖。
- **本层锚定与跟随**：在工作区／对话拨开关或点击“跟随”会建立本层锚定；锚定后按钮显示“锚定”，再点一次恢复跟随（或由强制同步移除）。不再因新值等于上级而自动清除记录。
- **手动同步与强制同步**（仅自动同步关闭时）：全局可按“所有工作区”“所有会话”下发，工作区可按“本工作区所有对话”下发。普通“同步”只更新未锚定的 `HOLD` 快照，完全不修改已锚定项；强制同步会把目标范围内所有项改成以当前源值为内容的暂停快照，并清除原有锚定归属；需要二次确认。
- **三个面板实时联动**：策略写入、内容保存和自动同步总开关变化都会广播，同页所有已挂载面板和其他标签页重新读取 inventory；不再只刷新发起操作的面板。插件设置卡片用 `configForms` 直接读写 `autoSync`：开关无弹窗，开启状态用绿色徽标，说明精简为一句话并随开启/关闭实时切换。三个管理面板顶部只保留紧凑的“自动同步 · 已开启/已关闭”状态标签；设置位置与当前效果均在鼠标悬停/键盘聚焦气泡中显示。“同步”与“强制同步”使用同款中性按钮和同款说明气泡；原生 `title` 已统一替换为以 DSH 基础表面色为底的深色自定义气泡。
- Skill：本地文件来源（`~/.dsh/skills`、`~/.agents/skills`、项目 `.dsh/skills`、项目 `.agents/skills`）的 provider 覆盖；关闭时模型目录与 `/` 技能菜单都不再提供它，不修改 `SKILL.md`。只在每个 live Agent 的技能层注册影子 provider；允许的 Skill 不返回影子，因此不改变原来源胜出者。
- Skill 目录更新改为 **surface replace**：会话中切换 Skill 时，新的完整目录会原位替换上一个可见目录节点，而不是作为新消息追加；模型请求里始终只有一份最新目录，append-only 历史日志仍保留所有旧事件。若 DSH 的 surface API 不可用或替换失败，自动回退到 DSH 原来的追加行为。
- MCP：识别 connectors 管理的 Profile MCP 行；用 `tools.restrict()` 加执行前 guard 控制**直连工具**的可见性。需要连接器服务可用且 `servers.available` 为真；来源 ID 或服务名有歧义时只读。
- 性能：MCP 刷新使用 dirty + 单飞合并，并抑制自身 `restrict()`/广播导致的 `tools/change` 回灌；Skill 影子 provider 在隐藏集合为空时直接返回，不扫描磁盘；扫描只读 frontmatter（大文件最多先读 64 KiB，`get()` 时才读完整正文）；纯 Skill 决策不再触发 MCP 刷新或等待它。
- `/` 菜单的隐藏名单改用轻量 `hidden-skills` 接口：只计算本地可控 Skill 的名称，不再拉取完整 inventory（不含官方 Skill 列表、描述、计数与 MCP 目录）。隐藏 Skill 的普通开关不再广播 `plugin-manager/changed`，仅在 Skill 可能重新可见（开启/恢复跟随）时广播以清 `/` 缓存；同浏览器其它标签页通过 localStorage 同步失效。
- 策略读取采用「上一份有效快照」降级：进程内已有有效文档时，后续损坏或瞬时读取失败继续按旧快照执行，界面显示「降级、暂时只读」，禁止写入；无有效快照时仍 fail-closed。显式重置或读取恢复后退出降级。全局/工作区层降级时，读取它的下层作用域也只读并提示到对应作用域修复。
- 策略计数 `counts()` 一次遍历预聚合并只统计显式本层锚定项；清单/决策按需只构建 Skill 或 MCP 一侧，释放本层锚定（`value: null`）时跳过能力清单校验；长列表行使用 `content-visibility: auto` 减少离屏渲染。
- 工作区菜单末尾带分隔线与图标的「能力管理」入口；对话「…」菜单（会话行与会话页头）中的「能力管理」入口；原版模式选择后的「能力管理」入口（图标＋文字，不使用胶囊）；全局「能力管理」整页。
- 工作区与对话的能力面板都使用屏幕居中的模态窗口；面板内三级统一使用开关。
- 三个控制面板统一为半透明卡片网格；点击卡片打开详情，开关与卡片正文是并列控件。Skill 详情显示渲染后的 Markdown 正文；MCP 详情显示连接器行状态、运行时状态和脱敏配置摘要。
- DSH 内大尺寸编辑窗：Skill 可编辑本地 `SKILL.md` 原文（保留 BOM／行尾、不改规范名、不重新序列化 YAML），源码输入后客户端安全渲染实时预览；保存使用 SHA-256 比较并拒绝覆盖外部变更。全局页有多个同名本地文件时必须先选目标。
- Skill 编辑窗显示当前已保存文件的本地路径，可一键复制路径、用系统默认应用打开文件，或调用 Host `desktopFiles` 在系统文件管理器中显示该文件（Windows 文件资源管理器／macOS 访达）。这些操作始终由 Host 重新解析目标 ID 后执行，不接受浏览器提交的路径；外部打开的是磁盘上已保存的版本，不包含未保存草稿。桌面服务不可用时隐藏打开按钮，复制路径仍可用。
- MCP 配置编辑通过 DSH `connectors.saveServer`：只开放当前传输的自由文本子集，服务名／传输／认证／秘密值只读，保留凭据引用；本地 `stdio` 命令保存前必须确认“以用户权限在沙箱外运行”，保存使用打开时的 revision，失败后以权威列表刷新状态。
- 详情与编辑接口：`GET detail`、`POST skill-content`、`POST mcp-config`；详情按需读取，列表不携带正文或 MCP 配置原值。
- 可用性决策接口：`POST decision` 写全局根值或本层锚定值，`value: null` 仅表示显式释放本层锚定并恢复跟随；`POST sync` 接收 `mode: sync | force` 和目标组，返回逐项目标结果与汇总，用于手动同步／强制同步。
- 所有设置面板都有「隐藏只读」开关，隐藏所有只读项；该偏好通过 localStorage 在同页三个面板与多个标签页间同步。
- 中文界面、浅色/深色主题 token、键盘可操作的统一开关。
- 测试：`node --test tests/*.test.mjs`。

### 当前 DSH 版本下的限制

- **MCP 是有限模式**。当前 DSH 0.4.0-rc.1 仍未向第三方提供按 Agent 作用域隐藏 MCP 的官方接口；`tools.restrict()` 不影响 on-demand 加载到 Agent 自有作用域的工具，`mcp-resources` 的共享资源工具、服务器名提示和 MCP instructions 也不能由 `restrict()` 完整移除。界面会明确标出「部分生效」。隐藏不会停止 MCP 服务，也不会撤销授权。
- **远程执行主机下的 Skill 覆盖仍有限**。本插件的本地扫描与影子 provider 面向本机文件系统；如果组合启用了远程 execution host 并让 Skill 来自该主机，当前不能在那台主机上精确覆盖。默认 Desktop 本地环境不受影响。
- **Skill 只覆盖本地文件来源**。内置、运行时注册、preset 注入且没有本地文件路径来源的 Skill 是只读项，不能在本插件中开/关。`skill:<name>` 是所有同名候选的共享逻辑键；不同工作区的同名本地 Skill 会共用全局默认。
- **`/` 菜单使用兼容过滤器**。能力管理包装当前 `/skill` 输入源（这是 DSH 的内部源表）以过滤隐藏名称；Host 的 provider 影子与 `/` 过滤同时生效。隐藏时只靠过滤器即可从已缓存的 `/` 列表中移除；恢复开启/继承时 Host 仍会发出 `plugin-manager/changed`（`dsh-client-ui-skill` 用它清空按 Session 的目录缓存），使 Skill 重新出现在 `/` 菜单。如果上游源结构或缓存事件改变，模型目录仍由 Host 路径保护，但 `/` 菜单可能需要上游提供正式的失效通道。
- 可用性开关不修改 Skill 文件、MCP 配置/凭据，也不启停 MCP 进程；只有编辑窗的显式保存会修改 Skill 原文或受支持的 MCP 配置字段。本版本不新增／删除 MCP 服务、不编辑认证方式和凭据，不安装/卸载插件。
- `mcpManager` 只治理全局平面；本版本不接入静态 `dsh-mcp-client` 行或 preset 作用域 MCP。没有稳定身份的运行期 MCP 只读。
- 损坏的策略文档不会静默当作继承：冷启动没有有效快照时 fail-closed，清单接口返回错误，界面提供「重置本作用域策略」恢复入口；已有有效快照时进入降级只读并沿用旧值。祖先层损坏只能在其所属作用域重置，下层只提示不代为修复。
- 不包含批量开关、恢复/清理孤立策略、用量统计、内容审计或策略导入导出。

## 工作原理

Host 只在当前 profile 的数据目录下保存策略：

```text
$DSH_HOME/capability-manager/<profile>/v1/
  global.json
  workspaces/<workspaceId>.json
  conversations/<sessionId>.json
```

策略目录沿用原路径（目录名 `v1` 仅为兼容已有数据），文档版本升级为 2：全局 `entries[key]` 是根布尔值；工作区／对话条目为 `{ mode: 'pin' | 'hold', value, origin? }`，缺失条目表示跟随。`autoSync` 不属于任何作用域条目，而保存在插件设置中。开启自动同步时未锚定项实时取上级有效值；关闭时未锚定项读快照，在上级值改变前 Host 会先冻结仍缺失快照的下级，避免它们继续跟随。每个 Agent 的 Skill 层注册一个只返回隐藏本地 Skill 的 provider；每次 MCP 刷新只对能唯一归属的直连工具安装 `restrict`/guard。Agent 创建、销毁、工具变更、MCP 状态变更和策略写入都会触发刷新。

### Skill 目录更新与上下文

`dsh-tool-skill` 在目录变化时通过 `agent/pre-step` 返回一份完整的替换目录。DSH 原来的做法是把它作为新的 user 消息 append 到会话，旧目录仍留在模型上下文里，因此会话中途反复切换 Skill 会累积 token。

本插件在 `agent/pre-step` 最外层拦截这份更新（`src/catalog.js`）：找到当前可见的上一个 `skill-catalog` 节点后，用 `session.append('user/message', newCatalog, { surfaceOp: { op: 'replace', startSeq: oldSeq, endSeq: oldSeq }, sourceEventSeqs: [oldSeq] })` 原位替换，并把更新消息从 decision 中移除，避免被追加第二次。这样：

- 模型每次请求只看到最新一份目录，切换 N 次不会再累积 N 份；
- 旧目录事件仍在 append-only 日志和用户可见历史中，满足设计 C-05「不改写历史」；
- 首次发布、找不到旧目录（例如压缩后）、surface API 缺失、步骤已取消或追加失败时，保持原 decision 不变，回退到 DSH 的追加行为。

这属于 DSH surface API 的兼容层：只修改本插件，不改动 DSH 安装包。0.3.0-rc.4 引入该层；0.4.0-rc.1 仍提供所用的 `surfaceOp` 替换与消息类型，若之后消息结构或 surface API 变化，会自动回退到原来的追加行为。

HTTP 接口位于 `/api/capability-manager/`：

- `GET inventory?kind=global|workspace|session&id=…`
- `GET hidden-skills?kind=session&id=…`（返回 `{ names }`，供 `/` 过滤使用的轻量接口）
- `POST decision`，要求 `x-dsh-capability-manager: 1` 和期望修订号
- `POST sync`，要求同一请求头；`mode` 为 `sync` 或 `force`，全局可指定 `workspaces` / `conversations`，工作区指定 `conversations`；仅在插件设置自动同步关闭时可用，并要求来源作用域期望修订号
- `POST reset`，只允许重置损坏的本作用域策略文档，并要求同一个自定义请求头
- `GET detail?kind=…&capabilityKey=…[&targetId=…][&forEdit=1]`，按需读取 Skill／MCP 详情（`forEdit` 仅 MCP 使用）
- `POST skill-content`，显式保存 Skill 原文；要求目标 ID、SHA-256 与内容
- `POST mcp-config`，显式保存 connectors MCP 的受支持字段；要求打开时的 expectedRevision
- `POST open-location`，由 Host 重新解析 Skill 目标后用 `desktopFiles` 打开文件或在文件管理器中显示（`action: open | reveal`）
- `GET health`

路由使用 DSH 的 `required` 认证策略，不开放匿名入口。

## 设计文档

当前实现以 [能力管理设计文档 v2.0](docs/能力管理-Skill与MCP三级可用性设计-v2.0.md) 为基础，并由 [三级面板控制联动修正设计 v2.1](docs/能力管理-三级面板控制联动修正设计-v2.1草案.md) 覆盖可用性归属、自动同步与手动同步语义；旧版 [v1.1 设计文档](docs/能力管理-Skill与MCP三级可用性设计.md) 保留为历史依据。
