# HalluCodex 桌面账号模块

[English](README.md) | 中文

本参考文档说明 [src/hallucodex](../src/hallucodex) 中的原生模块。它们组合安全账号恢复、鉴权模型发现和连接所选 New API 服务器的请求代理。Windows、macOS 和 Linux 的安装包与开发启动都以 HalluCodex 运行，没有开关。服务器默认为 `https://api.hallucodex.com`；未登录时，账号页面上的小字链接可改用其他 New API 站点（例如测试站），已保存的凭证只对签发它的服务器加载。品牌 profile 禁用上游账号、手动 key 和可配置 provider 入口，以及所有 DeepSeek 托管服务：反馈时上传会话日志、DeepSeek 联网搜索与 DeepSeek 搜索、抓取 API、产品遥测、远端配置、对话导入，以及只服务 DeepSeek 路由的会话日志、wire 扩展、插件包清单和模型名称标记插件。其系统提示词以 HalluCodex 称呼 Agent，不包含上游 Web GUI 与 harness 开发上下文。应用菜单和侧栏「设置」上方的入口都会在主区域显示原生账号页面，操作仅限自有主框架。桌面授权端点是独立的 New API 接入，不能把管理台 JWT、PAT 或普通 API key 当作桌面授权。

## 原生进程所有权

在 Electron 主进程完成 `app.whenReady()` 并取得应用单实例锁后构造 `HalluCodexDesktopRuntime`。使用应用可信用户数据目录中的独立目录创建 `SafeStorageRefreshStore`，传入 `HalluCodexHttpAuthTransport`、原生 `fetch` 和 `shell.openExternal`。账号界面可以使用 `getSnapshot`、`startSignIn`、`cancelSignIn`、`restore`、`refreshAccount`、`refreshCatalog`、`refreshWallet`、`selectGroup` 和 `signOut`。桌面外壳会对每次账号 IPC 验证自有窗口和主框架来源。Preload 在其隔离环境中，只把安全快照和本地化文案渲染进客户端账号页面框架的标题区和内容区，不暴露原始 IPC 或凭证读取方法。离开页面不会中断进行中的登录，可在页面上点「取消登录」停止。它向页面只暴露 `window.dshHalluCodex`：带显示名的登录状态、外壳要求显示账号页面的请求（客户端开始监听前发出的一个请求会保留给它），以及一个挂载操作：接收两个已接入文档的宿主元素，返回卸载函数。页面占满框架而不滚动：宽框架把钱包与账号放在分组卡片旁边，窄框架把它们合成一列紧凑排列，矮框架只让 Auto 顺序列表滚动；只有挤到最小窗口以下的框架（例如窄窗口中手动展开侧栏）才会滚动。

已登录时显示页面会重新读取钱包与本设备用量，同代际的重复请求合并。页面显示刷新中和上次成功更新时间；失败时保留旧数字与时间并标注旧数据，首次失败显示不可用而非零。退出、换账号、换服务器或切组会清除旧身份的数据。金额按站点公开的 `/api/status` 中的显示设置换算：美元、人民币或自定义单位按设定的汇率换算，或显示原始额度，格式与 New API 网页控制台一致。读取到该设置之前，页面显示原始额度。

错误通过固定类别跨 IPC 传递，不携带原始异常或服务器任意文案。账号能力、目录和余额分别报告失败，分别提供重试；网络恢复可重试已保存的登录，登录失效则提供浏览器重新登录。余额收到 401 时最多轮换并重读一次，普通 403 或读取失败不会自行注销。订阅的新状态优先于迟到的状态查询，销毁会等待受跟踪操作结束。

可信 Host 通过经过鉴权的 IPv4 本机请求代理调用 `invoke`。随机本机 capability 仅通过 Node IPC 传递，不进入配置文件、环境变量、renderer 状态或会话内容。每次已准备的请求携带账号与目录代际；在账号或分组变化前准备的请求会被拒绝。返回响应流及请求准入时绑定的分组和模型。账号凭证解析器留在主进程。账号快照和 YAML profile 都不包含 access 或 refresh token。操作系统钥匙串和文件权限保护静态凭证，但不能抵御以同一操作系统用户身份运行的失陷进程。

## 授权与存储

登录通过系统浏览器使用 S256 PKCE、随机 state，以及监听随机端口、路径为 `/oauth/callback` 的 `127.0.0.1` 本机回调。授权页必须位于所选服务器的来源。回调携带授权码和 state；用户在浏览器中拒绝时携带 `error=access_denied`。监听器以浏览器语言返回静态页面，只用一段按哈希放行的内联样式，不运行任何脚本；浏览器步骤结束后桌面窗口回到前台。校验 refresh 到期时间时容许桌面与服务器之间十分钟的时钟偏差。取消、过期、退出和新登录代际会使旧操作失效，包括延迟返回的网络与存储结果。

Access 凭证只保留在内存。仅包含 refresh 的记录以原子替换方式写入私有加密文件。Linux 必须具有受支持的操作系统钥匙串；在 `XDG_CURRENT_DESKTOP` 未被 Chromium 映射到钥匙串的会话（如 `umbriel`、`Hyprland`、`sway`、`niri` 等）且未显式传入 `--password-store` 时，启动阶段默认请求 `gnome-libsecret`（`org.freedesktop.secrets`），而 `basic_text`、未知后端及不可用的加密仍拒绝继续。账号代理在应用实例内串行处理存储和刷新轮换。调用方必须持有单实例锁，存储类本身不提供跨进程协调。

浏览器授权会自动绑定一个账号允许的具体分组（优先使用账号主分组），无需在网页上选择分组。服务器同时授予 `group:select` 时，账号页面可以把设备移到账号可用的其他分组：先选择候选组，分别预览完整名称、倍率与可换行说明，再点击「切换分组」提交；选择与当前路由不同时显示「放弃更改」，点击即恢复当前路由。`/groups` 为账号给出 `auto` 时，列表还提供 auto：每个请求按顺序尝试一组具体分组，按实际使用分组的倍率计费。设备默认使用完整的全局 Auto 顺序，用户勾选并排序分组（最多为站点的 `max_groups` 个）后改用自己的顺序；全局顺序更长时，由它改成的自定义顺序保留前 `max_groups` 个分组，「恢复全局 Auto」回到全局顺序，另有一个默认勾选的选项，让失败的请求换顺序中的下一个分组重试。授权在 `auto_groups` 中给出顺序（使用全局顺序时为 null），在 `cross_group_retry` 中给出重试选择。选中 auto 时，页面显示目录的 `route_groups` 顺序，其中分组目前都不可用时给出警告。浏览器授权只授予具体分组，所以 auto 在登录后于账号页面中选择。`POST /api/desktop/v1/group` 在同一步中轮换 refresh 凭证，并把会话、路由设置及其用量账目改绑到新分组，设备的用量和额度上限保留；保存新的顺序或重试选择也是一次切换。切换开始即关闭旧组的新请求准入，已开始的流不重发；新目录完整读取后才恢复准入。服务器拒绝的分组保留当前分组和登录状态，成功切组与后续目录或余额读取失败分别显示。没有 `group:select` 时，设备保持登录时绑定的分组。没有客户端分组覆盖。

「刷新账号」即使 access 尚未到期也轮换凭证，同步服务器授予的权限及允许分组，再读取目录与余额；这不是定时刷新。重复刷新合并，并与切组串行执行。旧服务器未授予 `group:select` 不算刷新失败；仅重试目录不会无条件轮换有效凭证。过期或撤销的凭证需要重新登录。刷新或切换分组遇到网络错误时立即重试一次，落在服务器为丢失响应的轮换保留的短暂重试窗口内；再次暂时失败（包括服务器返回 `temporarily_unavailable`）不删除已保存的 refresh，也不把账号能力刷新标为成功。退出本机先阻止请求，再撤销远端授权；结果单独说明远端撤销是否成功。

## 模型与请求代理

分组和模型只从经过鉴权的桌面 API 获取，每次目录请求限时 15 秒且限制响应体大小；一条读取失败会取消并等待另一条结束。发现过程拒绝继承分组、`auto` 的其他写法、重复及无效元数据、分组或路由顺序与设备路由不一致的模型目录，以及中途变化的账号；auto 的目录列出顺序中各分组的全部模型。只有完整的账号绑定读取成功后才发布模型并恢复请求，目录失败不阻止独立的钱包读取。公开价格或状态元数据不能授予模型权限，也不能更改服务来源；公开状态只用于决定金额的显示方式。

请求代理支持后端声明的 Chat Completions、Responses 和 Anthropic Messages 端点。`openai-response` 与 `openai-responses` 统一为 `/v1/responses`。未知协议不可用，模型名不代表协议兼容性。每次请求必须选用目录中的模型及其已声明端点。每个模型只在一个已声明端点下列出一次：优先取下文所述匹配到的厂商目录条目的协议；对不上时取模型名开头字母（如 `claude`、`gpt`）相同的厂商模型所用协议；仍对不上则依次取 Chat Completions、Responses、Messages 中第一个已声明的端点。按名称归组让比内置目录更新的模型与同系列模型放在一起，但不提供推理等级。三个原生 provider 复用现有 pi-ai 协议序列化器并关闭自动重试。Anthropic SDK 的本机 x-api-key 和固定 beta 查询由私有代理处理，不作为上游账号凭证转发。请求中的 `group`、`auto_groups` 和 `cross_group_retry` 字段均拒绝，包括序列化过程新增的值。

推理等级、输入模态和目录容量来自生效的 pi-ai 厂商目录：本地缓存的官方 Pi 提供方目录（`GET https://pi.dev/api/models/providers/{provider}`，以 `User-Agent: pi/<bundledVersion>` 协商 schema 并校验 `x-pi-model-catalog-minimum-version`）优先叠加在内置 pi-ai 目录之上。主进程启动时同步加载 `<userData>/hallucodex-model-catalog.json`，后台每四小时通过 `ETag` 与 `If-None-Match`（`304 Not Modified`）增量检查过期目录；当 New API 授权了内置与缓存目录均未知的模型时，按提供方冷却时间提前刷新对应目录；手动刷新目录时也会一并触发检查。发往 `pi.dev` 的请求不携带任何 HalluCodex 凭证、账号信息或模型列表，解析校验只提取模型能力字段（协议、输入模态、推理标记、思考等级、上下文窗口、最大输出与推理相关兼容开关），绝不读取端点 URL、凭证、请求头或价格。网络异常、响应格式错误、空响应或最低版本不兼容时保留现有缓存与内置 pi-ai 不受影响。归一化能力发生变化时，主进程原子写入缓存并沿用当前代理代际重新下发 Host 配置，让已打开的模型选择器即时热更新，不中断进行中的流，也不改变 New API 授权边界。模型 ID 和协议都与某个厂商自营 pi-ai 提供方（Anthropic、OpenAI、xAI、Meta、DeepSeek、Moonshot AI、Kimi Coding、Z.ai、MiniMax、小米、蚂蚁百灵，以及只取 `qwen` 开头模型的阿里千问 Token Plan，按此顺序取第一个匹配；模型 ID 查找优先精确匹配大小写，未命中时按大小写无关兜底，发往服务器的原始模型 ID 保持不变）的条目一致时，模型选择器提供该条目的推理等级，请求沿用它的思考参数及相关兼容开关。网关类目录不参与匹配，因为其参数针对网关本身。列在 Chat Completions 下、又没有同协议条目时，Gemini 模型先提供 Google 目录中同 ID 条目的推理等级（Gemini 2.5 系列使用思考预算，目录条目没有列出等级，因此提供 low、medium、high 三档，由 New API 换算成不同预算，不提供关闭档）。其余情况若上述厂商自营目录中同 ID 条目启用推理且显式声明了思考等级，Chat Completions 只借用清洗后的思考等级：统一去掉关闭档，确保未选等级时绝不发送 `reasoning_effort`；对只列出扩展档位的 Anthropic 条目去掉 `minimal`，保留 `low`、`medium`、`high` 与其声明的更高档位。跨协议条目不借用协议专属兼容开关，请求只以 `reasoning_effort` 发送所选等级，由 New API 转换为对应上游渠道参数。其他模型不提供推理等级。不选等级时请求不带推理参数，由上游默认值决定。其余厂商开关仍由 pi-ai 自动判断。

每个模型的上下文窗口和输出上限按以下顺序取第一个可用的值：用户为该模型填写的值；服务器模型元数据中配置的值；上文所述匹配到的厂商目录条目；服务器默认值 128000 和 8192，目录用 `capacity_defaults` 标出这些默认值。未提供 `capacity_defaults` 的服务器，其所有值都按已配置处理。用户或服务器给出的输出上限限制每次请求，上下文压缩也为它预留空间；来自厂商目录的输出上限只描述模型能力，每次请求按 pi-ai 的做法把它缩小到上下文剩余空间以内再发送。输出上限大于上下文窗口时，两者中优先级较低的一方调整到相符。输入框模型菜单的“上下文”一行显示所选模型的生效值，点开后的面板列出来源，用户可在其中填写任一项；留空的项采用自动值，“恢复自动”同时清除两项。Host 为已列出的模型提供设置控制器的 `modelCapacity` 服务，并把每次修改转交主进程；主进程保存后重新下发配置，修改才算完成。每项须为不超过 100,000,000 的正整数，输出上限不能大于上下文窗口。这些值对所有对话生效，按服务器和模型保存在本设备用户数据目录中的私有文件里，切换分组和退出登录后仍保留。既没有服务器值也匹配不到目录的模型不会列出，因此无法填写。

请求代理不发送浏览器 Cookie，拒绝重定向，执行配置的字节限制，不自动重试推理请求。401 表示服务器拒绝凭证：关闭新请求准入，通过重新发现目录轮换 access 凭证，设备已被撤销时随之退出登录。403 表示钱包余额、设备额度上限等业务限制，原样返回调用方，目录保持可用。429、服务端错误或网络故障都不切组、不触发第二次可能计费的调用。已开始的流保持原选择。价格、余额、用量结算和渠道路由由服务器负责。

## 更新与更新日志

更新来自本仓库公开的 GitHub Releases，标签格式为 `hallucodex-v<semver>`，只提供已发布的正式版。未经用户确认不会下载或安装任何内容：每次提示都会显示更新日志，内容取自 Release 说明中 `<!-- hallucodex:install-notes -->` 标记之前的部分，按纯文本显示。Windows 与 AppImage 构建在用户确认后于应用内下载，安装重启前会再次确认。没有 Developer ID 签名的 macOS 构建和 deb 安装无法原地替换，弹窗改为打开 Release 页面；这类构建在启动后检查一次，并跳过用户已选择稍后的版本，从菜单手动检查则总会给出结果。安装包不包含强制更新策略，因此不会强制更新。

## 验证与启用条件

定向无密钥测试使用模拟远端响应和真实本机回调监听器。通过 `vitest run apps/desktop/tests/hallucodex-auth.spec.ts apps/desktop/tests/hallucodex-routing.spec.ts apps/desktop/tests/hallucodex-quota-display.spec.ts apps/desktop/tests/hallucodex-model-capacity.spec.ts apps/desktop/tests/hallucodex-vendor-catalog.spec.ts apps/desktop/tests/hallucodex-account-ui.client.spec.ts apps/desktop/tests/hallucodex-account-bridge.client.spec.ts apps/desktop/tests/host-process.spec.ts apps/desktop/tests/main-startup.spec.ts apps/desktop-host/tests/hallucodex-provider.spec.ts packages/client/ui-model-selection/tests/model-select.client.spec.tsx --maxWorkers=2` 运行账号、路由、金额显示、模型容量、在线厂商目录、原生账号页面、页面桥接、模型菜单与 IPC 校验。页面集成用例连接真实账号运行时和 HTTP 授权传输，仅替换网络、存储等外部依赖；中英文可见状态快照保存在桌面测试的 `__snapshots__` 中。这些测试不验证真实账号、付费模型调用、实际操作系统钥匙串或安装后的桌面构建，jsdom 断言也不等于真实浏览器视觉验收。

品牌发行需要带有本桌面授权的 New API 服务器、设为公开来源的 ServerAddress，以及 Windows、macOS、Linux 的真实安装验收。在客户端切换分组还需要授予 `group:select` 的服务器版本；使用 auto 还需要站点把 `auto` 列入账号的可用分组，撤下后使用它的设备会退出登录，与撤下其他分组时相同。元数据未配置的容量要改用厂商目录，需要服务器提供 `capacity_defaults`。安装包只从本仓库的 GitHub Releases 读取更新，不含强制更新策略，也不使用继承自 DeepSeek Harness 的更新源。Host 适配器使用原有模型选择器，目录发布会刷新已打开的输入框。首次原生启动通过可写 profile 设置尚未选择模型的初始状态，保留用户后续保存的模型选择。目录把已保存默认模型列到另一个端点下时，默认选择随之移过去并清除推理等级。会话已选的模型不再列出时，发送前需重新选择模型。打包本身不包含这些接入。发布、真实凭证和生产调用属于独立操作。
