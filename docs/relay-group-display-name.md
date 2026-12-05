# 中转站分组显示名：后端需求说明（给 new-api 后端）

## 实施状态（2026-11-02）

**表格版已实现并部署到美国服务器。**入口保持在“设置 → 额外设置 → 分组显示名”。

- 已支持显示名输入、带描述和倍率的分组下拉框、上移/下移、删除、添加一行，以及 GPT / Claude / Gemini / 国模四行模板；模板不预选实际分组。
- 前后端都校验必填、显示名去首尾空格、最多 200 个 Unicode 字符、分组不重复、显示名不重复。保存为有序数组，兼容旧对象及空对象 `{}`，旧对象保留 JSON key 顺序。
- `/api/user/self/groups` 已按约定返回 `display_name` 和从 1 开始的 `display_order`；未配置分组照常返回，原有权限、描述及倍率字段保留，不可用分组的配置行被忽略。
- 源码已在 `Yi-sama/new-api-custom` 的 `feat/group-display-names-20261102` 分支提交并推送。生产授权源码补全提交为 `dbd8bd0`，表格功能提交为 `e0b8a9c77d7c91e6c2706499016880ae4c0c9d62`。
- 发布版本为 `group-display-names-20261102-183449`，从已推送提交的干净源码快照构建，提交号记录在 `build-manifest.json`。`new-api`（32794）和 `new-api-accrual`（32840）均已部署且健康；未更换镜像、数据库或 Nginx 配置，旧发布和逐服务回滚配置保留在服务器发布目录下。
- 本地构建、服务器发布文件及两个运行进程的 SHA256 一致：`2625005af6ce83b5fb127150195a9393ee73183221fe0607b0d3b9b0156f120d`。
- 验证通过：Go 分组配置及接口相关测试、助手登录/授权路由测试、前端 16 项测试、类型检查、Lint、UTF-8 检查；本地生产包模拟保存、排序及保存后的未修改状态恢复正常。
- 公网核验通过：原有分组字段、权限和倍率不变，7 个页面资源与本地构建一致；独立浏览器上下文中模板、分组选择、排序和重置正常，桌面及手机表格截图已检查，手机表格在自身容器内横向滚动。未在生产保存测试映射。
- 发布前后两项价格相关哈希不同，已与独立配置操作记录精确核对：2026-11-02 18:52（北京时间）新增 `seedream-5.0-pro` 定价，并相应增加 `CompletionRatioMeta` 条目。其余选项一致；本次部署未覆盖或回退该价格改动。
- 助手同步问题已补验并处理：首次后台部署时没有更新本机安装副本，旧的两个打包脚本都不含 `display_order`，因此只替换显示名，仍显示未配置分组并沿用旧顺序。仓库源码已有正确逻辑，此次更新的是实际运行副本和安装包，不是再次修改后端。
- 站长已保存四行映射。已在实际 Codex 窗口核对数据、渲染结果和截图，列表仅显示 **GPT → Claude → Gemini → 国模**。助手进程通过更新标记重载，Codex 进程和调试端点未变；Codex 配置、认证文件及助手设置哈希未变。状态刷新期间登录会话正常续期，接口复核仍为原账号。
- 助手版本保持 **1.2.0**，`release/Yisama-Setup-1.2.0.exe` 已重新生成并替换，旧安装包及旧脚本已备份。隔离安装成功，包内两个脚本哈希与本机运行副本一致；相关自动化测试 68 项通过。安装包沿用现有未签名配置，其 SHA256 为 `e1292b3cb7391910a746c73b536b85dd651e1d11263fac15562c373eaa3e9cab`。
- 另一台电脑的诊断确认仍装有 **0.1.8**，原生 Fast 和思考等级适配已加载，但同步失败在 `catalog` 阶段：助手预期 11 个模型，Codex 返回 12 个，预期模型没有缺失。0.1.8 和上一版 1.2.0 使用相同的严格数量校验，不能仅靠升级版本号解决。现改为验证预期模型全部存在，只检查助手配置内模型的能力及更新其会话，不管理 Codex 额外返回的模型；真实缺失模型、Fast 或思考等级时仍报错。
- 跨机修正版仍为 **1.2.0**。核心 39 项、发布及桥接更新 31 项测试通过；Edge 浏览器 19 项中 16 项通过（含本次额外模型同步及面板就绪验证），3 项因 Edge DLL 加载失败跳过。隔离安装后直接运行包内代码，11 个预期模型及 12 个原生模型同步成功，其他模型会话及真实账号配置未改动，包内脚本与当前源码构建一致。新安装包替换前已备份，仍未签名，SHA256 为 `dc53959195b909314f57233f75c5e19376590246f89a607ea4ff3c64d60ac67f`；用户已确认本次修复可用。

### Codex 26.1027 兼容修复（2026-11-03）

- 另一位用户的 1.2.0 在 Codex Windows 包 **26.1027.3384.0** 上报 `native Fast adapter (models)`，与此前的模型数量校验问题不同。从官方发布包提取原生资源并按 MSIX 分块 SHA256 校验，旧适配器可复现相同错误；该包内部应用版本为 `26.1027.30824`。
- 新版模型选择函数增加 `isTeamCatalog` 解构参数和对象展开返回，其压缩变量还与外层 `hostId` 重名。`adaptNativeFastSource` 现兼容两种已检查的结构，在进入选择函数前捕获主机、认证方式和 Ultra 开关，保留团队目录标记；仍拒绝缺失、重复或结构不完整的匹配。
- 核心 40 项及发布、桥接、更新 31 项测试全部通过。隔离安装后，包内脚本与当前源码构建哈希一致，完整 26.1027 菜单模块通过适配及语法检查；提取的原生选择和过滤函数在隔离数据下保留 Ultra、默认模型及团队目录标记，其他主机和认证方式不被接管。真实账号配置及助手状态文件哈希未变。
- 安装包继续为 **1.2.0**，发布目录的旧包已备份后替换，仍沿用未签名配置。新包 SHA256：`a301c9be2b97f026cb76a0725b3221d2ebb1c89c382d2d9870a233724d7e5ede`。本次未变更服务器；对方电脑安装新包后的 Fast 和 Ultra 显示验收仍待确认。
- 后续用户反馈 Ultra 已恢复、GPT 下仍未见 Fast。已用同一官方包中的原生权限、速度档位及服务等级函数执行验证：提供 `priority` 能力的 `gpt-6-astra` 可生成 Fast 选项，未复现菜单过滤错误。本机只读诊断显示 `gpt-6.1-sol` 的权限、模型能力和菜单均正常，`gpt-6.1-terra` 则未列入助手及上次部署的服务端 Fast 模型规则。尚未取得对方当前具体模型、菜单选项及同步阶段，不能据此断言其根因；准备并验证了只读诊断脚本，等待对方运行结果，本轮未再次改包或变更服务端。

### 意外页面刷新排查（2026-11-03）

- 用户反馈测试机偶发自动刷新，本机未观察到。代码及回归测试确认：原生控件需要加载时，旧逻辑会等待草稿清空、会话空闲，然后主动 `Page.reload`；这能造成延后的无提示刷新，但尚无测试机现场日志证明它是对方的唯一原因。
- 原生控件加载改为面板提示“刷新并加载控件”，只有明确点击才检查并执行一次重载。草稿或运行中任务阻止重载后，请求被消费，不会在稍后空闲时自动执行；重新挂载也清除旧点击。旧文档的异步结果不能刷新新文档，适配失败仍显示不兼容而不循环重载。普通模型目录同步和余额轮询保持原有行为。
- 核心、构建、桥接、更新共 73 项通过；界面原有 19 项通过，新增的点击、草稿、运行中会话及重新挂载检查通过，最后改动后相关 3 项再验证通过。桌面及窄视口截图已检查。隔离安装后运行包内同步代码，确认无点击不刷新、被阻止的点击不会延后执行；26.1027 原生模块兼容、Ultra 和团队目录标记检查仍通过。配置、认证及助手状态文件哈希未变。
- 发布包仍为 **1.2.0**，备份旧包后替换 `release/Yisama-Setup-1.2.0.exe`，包内脚本与当前源码构建一致。SHA256：`16259cd7b81551fa1726b0708188788ef80b945292243d1ca5400cf1b712d197`，沿用未签名配置。未热更新本机正在运行的助手，也未变更服务器；测试机换包后的刷新和 Fast 显示验收仍待确认。
- 现有只读诊断脚本已增加 `-WatchSeconds`（默认 0，最多 300）观察顶层页面导航、连接断开及日志计数，不输出聊天、认证令牌或完整错误日志；本机 1 秒观察验证通过。仍需测试机的具体 GPT 型号及诊断结果确认 Fast 缺失原因。

### 1.2.0 主版本（2026-11-03）

- 用户明确将 **1.2.0** 作为本轮完整主版本，不递增到 1.2.1。源码版本、安装包及主下载入口统一使用 1.2.0，保留已验证的分组显示、模型同步、原生控件和显式刷新修复。
- 刚才发布的 1.2.1 测试版本已转回 GitHub 草稿，安装包、标签和提交保留作为历史归档，不再作为当前分发版本。未验收的统一安装向导、启动页及素材改动仍不纳入本次主版本。
- 沿用测试人员已验收的 `release/Yisama-Setup-1.2.0.exe`，SHA256 为 `16259cd7b81551fa1726b0708188788ef80b945292243d1ca5400cf1b712d197`。从提交 `54c9ca9` 的隔离源码快照独立构建后，确认原包内两个运行脚本及启动脚本逐项一致，内嵌版本为 1.2.0；实际安装、包内启动器校验和 43 项定向测试均通过，个人配置、认证文件及卸载登记未改变。
- 本次版本归一没有改动此前完整回归使用的运行源码，仍保留 142 项通过及真实 Codex 条件测试未重跑的验证边界。安装包仍未签名，不以版本归一替代代码签名或实际提速验收。

### 1.2.1 临时发布归档（已撤回）

- 用户确认测试机更换正确安装包后，原生控件已显示。本版保留 Codex 26.1027 的模型选择器兼容修复，以及必须明确点击才加载控件、被草稿或任务阻止后不延迟刷新的行为。
- Fast 日志缺失已另行定位到美国服务器 `ConfigureFastMode` 未允许 Sub2API 渠道类型 59，而非再次修改客户端控件。后端于 09:59:23（北京时间）部署；真实请求已在 new-api 和 Sub2API 两层关联，记录 `priority` 和站点 1.5x 倍率，原始 `default` 响应元数据保持不变。这些证据不等同于实际提速测量。
- 安装包版本提升至 **1.2.1**，使用独立文件名，不覆盖测试人员已有的 1.2.0 包。本版沿用已验证的安装流程，不包含尚未验收的统一安装向导、启动页或设计素材改动；安装包未签名，按测试版发布。
- 从提交 `89ffb16` 的隔离源码快照构建。完整默认回归 148 项：142 通过、6 项条件跳过、0 失败；Windows 安装包测试另行通过。实际解包后的两个运行脚本及启动脚本与提交源码的独立构建一致，个人配置、认证文件及已有卸载登记均未改变。5 项真实 Codex 条件集成测试本轮未重跑，不以模拟站点代替其验收。
- `release/Yisama-Setup-1.2.1.exe` 大小为 `26900625` 字节，SHA256 为 `328d2c71a6810bd7008ce5ab0172fa714c5826e9bc5c1cfb267b42ea4e7b10d0`；对应 `.sha256` 校验文件一并归档。后端在 `release/fast-sub2api-20261103` 分支单独归档，原有生产补丁提交为 `7dfebe2`，Fast 修复及发布清单提交为 `9dc4fd2`。

## 背景

yisama 无限助手的 Codex 面板里有一个分组列表，标题是"Models · 模型"。站长希望这里只显示 GPT、Claude、Gemini、国模这样的名字，并且**在后台用表格选择每个名字对应哪个分组**，而不是手写 JSON。

第一版（`GroupDisplayNames`，JSON 编辑框，已部署在 release `group-display-names-20261102-150331`）能用，但要手写分组名，太麻烦。这一版改成表格。

**助手这边已经做完**，只要后端按下面的约定返回字段就行。

## 后台界面：表格

把现在"分组显示名"的 JSON 编辑框换成表格，每一行是助手里显示的一项：

| 列 | 说明 |
|---|---|
| 显示名 | 文本输入框，例如 GPT、Claude、Gemini、国模 |
| 分组 | 下拉框，选项是所有可选分组（`UserUsableGroups` 的 key，加上 `auto`）。每个选项旁边带上描述和倍率，方便辨认 |
| 排序 | 上移 / 下移按钮（能拖拽更好）。表格从上到下的顺序就是助手里的显示顺序 |
| 操作 | 删除这一行 |

表格下面有"添加一行"按钮。表格为空时，可以给一个"填入 GPT / Claude / Gemini / 国模 四行"的快捷按钮，分组留空让站长去选。

保存时校验，不通过就提示，不保存：

- 显示名和分组都必须填；显示名去掉首尾空格，最多 200 字。
- 同一个分组只能出现在一行里。
- 显示名不能重复，否则助手里会出现两个一样的名字。
- `images`、`video` 这类图片、视频分组可以不放进下拉框；放进去也没关系，助手会自动隐藏它们。

页面位置可以留在现在的"额外设置"里。

## 存储

继续用系统选项 `GroupDisplayNames`。为了能表达顺序，值改成数组：

```json
[
  { "group": "不降智plus", "name": "GPT" },
  { "group": "满血ccm 正价", "name": "Claude" },
  { "group": "Gemini", "name": "Gemini" },
  { "group": "各种国模", "name": "国模" }
]
```

- 数组顺序就是显示顺序。
- 第一版上线时默认值是空对象 `{}`，数据库里还没写过这个选项；表格版读取后统一返回数组，目前为空数组 `[]`。读取时如果遇到旧的对象格式 `{"分组":"显示名"}`，按 JSON key 顺序转成数组，不需要单独迁移。
- 分组以后被删掉、或者不在 `UserUsableGroups` 里了，这一行在接口里直接忽略，不要报错。

## 接口约定（助手已实现）

接口是 `GET /api/user/self/groups`，也就是 `controller/group.go` 的 `GetUserGroups`。表格里配置过的分组，在分组对象里加两个字段：

- `display_name`：显示名（字符串）。第一版已经有了。
- `display_order`：表格里的行号，从 1 开始（整数）。这是这一版新加的。

```json
{
  "success": true,
  "message": "",
  "data": {
    "不降智plus":   { "ratio": 0.2,  "desc": "真满血不降智", "display_name": "GPT",    "display_order": 1 },
    "满血ccm 正价": { "ratio": 0.9,  "desc": "",             "display_name": "Claude", "display_order": 2 },
    "Gemini":       { "ratio": 1,    "desc": "",             "display_name": "Gemini", "display_order": 3 },
    "各种国模":     { "ratio": 0.15, "desc": "",             "display_name": "国模",   "display_order": 4 },
    "稳定gpt_plus": { "ratio": 0.3,  "desc": "稳定的plus，缓存高" }
  }
}
```

没配置的分组照常返回，不带这两个字段。`desc`、`ratio`、`ratio_min`、`ratio_max` 都不变。

助手的处理规则：

| 情况 | 助手面板 |
|---|---|
| 所有分组都没有 `display_name` | 跟以前一样，显示全部分组和分组名 |
| 至少一个分组有 `display_name` | **只显示有 `display_name` 的分组**，按 `display_order` 从小到大排 |
| 用户当前正在用的分组没被配置 | 仍然显示这一项（用原分组名，排在最后），让用户知道自己在哪个分组；切走之后就不再出现 |
| `ratio` 为 0 / 其它数字 | 显示"免费" / `×0.2` |

其它说明：

- **切换时提交的还是分组名**，显示名只用于显示。
- **只影响助手，不影响网站。**网站的令牌分组选择照常显示全部分组，所以不能用"不返回分组"的办法来隐藏。
- 助手对分组列表有 30 秒缓存，后台保存后最多 30 秒左右生效。
- **兼容：**旧版助手会忽略 `display_order`，只是按分组名字母顺序显示；新版助手遇到没有这些字段的后端，照旧显示全部分组。

## 测试

- 表格保存后，`GroupDisplayNames` 存成数组，顺序正确。
- 校验：缺显示名或分组、分组重复、显示名重复，都拒绝保存。
- 接口：配置过的分组带 `display_name` 和 `display_order`，没配置的不带；原有字段不变。
- 旧对象格式和空值 `{}` 都能正常读取。
- 表格里引用了已删除的分组时，接口忽略这一行，不报错。

## 源码和部署

- 继续在分支 `feat/group-display-names-20261102` 上改（GitHub `Yi-sama/new-api-custom`）。线上第一版的源码已经备份成这个分支上的提交 `2bdbb6b`。
- **部署前先把源码提交并推送**，并把提交号写进 build manifest。不要再用"未提交的工作区"去构建上线的程序，否则下次改 new-api 时这个功能可能被覆盖。
- 部署方式和第一版一样，`new-api` 和 `new-api-accrual` 都要换。

## 参考位置

- `setting/group_display_names.go`：第一版的存储和校验。
- `controller/group.go` 的 `GetUserGroups`：输出 `display_name`，在这里加 `display_order`。
- `web/src/features/system-settings/extra/group-display-names.tsx`：第一版的 JSON 编辑框，换成表格。
- 助手读取这些字段的位置：`yisama_Infinite_Assistant/scripts/yisama.mjs` 的 `fetchGroupInfo` 和 `desktopGroupInfo`。

### Fork Repair Release Gate (2026-11-20)

- The published `1.2.8` commit `3a64233328e6361d98030fbe28339270f2efb0cd` still contained the truthy RPC fallback marker and omitted UI placement. Earlier local-only fixes were not part of the release source; replacing scripts during an update therefore restored the defect.
- The release source now includes the UI placement adapter and strict version-2 host publication fallback. `build-release.mjs` executes the minified runtime against placement and RPC-host fixtures. Missing repairs fail the build; the verifier also checks the shipped module's manifest hash.
- The publishing workflow requires a Windows verification job before uploading. It extracts the committed installer in `/YISAMATEST=1` mode and tests that exact runtime, rather than trusting source tests or feature flags. The Windows installer regression additionally overwrites a legacy test entry, reinstalls, and validates in a fresh Node process.
- Local checks: 117 assistant/update/runtime tests passed with one optional asset test skipped; four build/runtime-gate tests, five actual Codex-boundary/local-app-server tests and seven isolated installer checks passed. The exact pre-repair installed bundle fails the new gate. The account backend and launcher match the installed `1.2.8` hashes; no live install, restart, paid request, push or publication was performed.
- This is an unpublished source change. The local `1.2.8-fork-candidate` installer is test-only: do not replace the immutable public `1.2.8`. Publish a new version containing both the repair and gate; GitHub-hosted execution remains pending until then.
