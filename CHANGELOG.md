# 更新记录

> 每个版本一节，**一条一行**，说用户能感知的变化。
> 格式与发布流程见 [magpie-plugin-scaffold](https://github.com/MYCF711/magpie-plugin-scaffold) 的 [UPDATING.md](https://github.com/MYCF711/magpie-plugin-scaffold/blob/main/UPDATING.md)。

## 0.5.5 — 2026-12-24

最新模型（deepseek-v4.1-flash-1214 / Hy4-Flash / qwen3.8-flash 等）不再从展示名后缀读倍率：上游 2026-12 起把倍率迁到桌面端目录 `GET /api/v1/desktop/models` 的 `display_multiplier`（实测 1214 = x2.0、Hy4-Flash = x0.5、spark-x2.6 = x1.0、qwen3.8-flash = x1.0、GLM-5.3-Flash = x0.8）。插件改为优先读桌面端目录的倍率，拿不到再回退旧 `/api/v1/models` 的名字后缀与静态实测表；静态表同步为 12-24 复核值并补入 1214，最新模型不再空着倍率。

## 0.5.4 — 2026-12-24

修复「账号仍然有效却被要求重新登录」：Loomy 登录请求里的 `expire=1209600` 只是客户端向账号服务声明的期望值，服务端既不回传过期时间也不按 14 天强制失效（实测 30 天前的 session 仍能正常读余额和模型目录）。原插件据此伪造 `expires: Date.now() + 14d`，又声明了恒返回 `undefined` 的 `auth.refresh` / `refreshLead`，宿主在到期后把有效账号判成 `lapsed` 并反复弹「需要重新登录」。现在两条登录方式都上报 `expires: 0`（宿主约定「凭据无过期时间」）、移除无意义的 `refresh` / `refreshLead`，真实失效仍由上游 `020002`/`100002` 触发 `signIn:"expired"`；粘贴 session 登录同时改为标准 oauth `callback` 形状，CLI 与 GUI 都能完成。

## 0.5.3 — 2026-12-18

个人 / 团队积分切换改为真正的账号级卡片动作：不再声明插件级 `team_mode` 开关，也不再由后台目录刷新隐式改身份；支持 `cardActions` 的宿主会在每个账号的 usage 卡片上显示「切到团队积分 / 切到个人积分」，动作在该账号的 `getAuth()` 作用域里调用官方 `current-team` 接口并验证身份，成功后清 identity / usage 缓存。多账号互不影响，旧宿主自动隐藏该动作。

## 0.5.2 — 2026-12-18

补齐上一轮剩余项：团队身份增加 60 秒短缓存，减少 usage 缓存过期后的重复 identity 请求；模型输出 `defaultEffort`；邀请码库固定写入插件数据目录，不再接受 `LOOMY_INVITE_STORE` 路径覆盖；协议真值增加环境变量覆盖入口，当前 `latest.yml` 仍确认为官方客户端 0.9.39，默认值不变。

## 0.5.1 — 2026-12-18

统一错误体解析：`error.message` / `error.desc` / `desc` / `message` / `msg` 现在走同一套字段，too-long 改写、图片格式重发与忙/没钱分类不再各认一套；错误信封缺少 `error.type` 时仍按锚定的 message 触发图片重发。模型能力兼容 `tool_calling` 别名；多账号团队开关改为跟随最近同步的账号；`LOOMY_INVITE_STORE` 只允许指向插件数据目录内。

## 0.5.0 — 2026-12-18

回到纯 provider 插件：移除整个 `tool` 钩子（`status` / `checkin` / `models`）以及本地文件、`open_url`、`shell_exec`、GitHub 读写推送工具桥；删除只供工具使用的 `src/store.mjs` / `src/file-bridge.mjs` / `src/github-bridge.mjs` 与对应回归测试。解析层同时收紧：上游省略能力字段时回退静态实测值，静态也没有则按「不支持工具/视觉」处理；`output.text=false` 的生成模型不再进入 chat 目录；`Retry-After: 0` 不再触发立即重试。

## 0.4.6 — 2026-12-16

新增 GitHub 工具桥：`github_read`（读仓库文件）、`github_write`（单文件提交推送）、`github_push`（本地多文件一次性提交推送）。鉴权用本机 `gh auth login`，全部走 REST API，不依赖 git 直连。

## 0.4.5 — 2026-12-16

新增 `open_url`（默认浏览器打开 http/https 网址）与 `shell_exec`（本机执行命令，PowerShell/sh，60 秒超时、输出上限 256 KiB、支持取消）。

## 0.4.4 — 2026-12-16

文件工具桥默认可访问整台电脑：`local_file_root` 默认 `*`，绝对路径直接读写；填具体目录时才收窄到该目录并做越界检查。

## 0.4.3 — 2026-12-16

新增默认开启的本地文件工具桥：默认以当前工作目录为根，可用 `local_file_root` 改范围；暴露 `file_read` / `file_write` / `file_patch` / `file_list`，仅限根目录及其子目录，写入采用原子替换并做 realpath 越界检查。

## 0.4.2 — 2026-12-16

恢复 agent 可调用的只读工具 `loomy_status` / `loomy_checkin` / `loomy_models`，只查看 Loomy 账号状态，不读写用户文件；`body_dedupe` 默认关闭，且不再折叠跨轮重复消息，避免历史上下文被删。

## 0.4.1 — 2026-12-16

将 README 改成简洁版：保留安装、验证、开发与少量选项，协议、安全和排障细节继续放在 `docs/`。

## 0.4.0 — 2026-12-14

精简掉 agent 工具（MCP）能力，回到纯 provider 插件：

- **移除 `tool` 钩子**（`status` / `checkin` / `models`，0.3.13 引入）：不再向 agent 暴露
  `magpie-plugin-loomy_*` 工具。登录、模型目录、额度路由、签到（宿主 `auth.checkin` 钩子）全部保留，行为不变。
- 删除只给 tool 用的 `src/store.mjs`（plugin-auth.json 只读访问层）与 `toolCredential`；
  `runCheckin` 去掉只为 tool 存在的 `persist` / `signal` 参数，签到仍走宿主账号作用域写回。
- 签到语义不变：部分失败仍报 `failed`（AL16）、死邀请码仍剔除（0.3.16）。
- 测试：删 `audit11-tools.test.mjs`，`audit11-checkin-partial` 只留 AL16 断言；
  `mount.test.mjs` 新增「`plugin.tool` 必须为 undefined」回归锁。

## 0.3.17 — 2026-12-13

测试自身漏垃圾：`tests/invite-store.test.mjs` 的 `tmp()` 每次调用都 `mkdtempSync` 一个临时目录却从不删，
跑一轮测试往 `%TEMP%` 里扔几十个空 `loomy-invite-*`。本轮审计期间实测积到 **558 个**（12-13 当天 348 个）。

- `tmp()` 登记到 `made[]`，`test.after()` 统一 `rmSync`；
- 复测：连跑一整轮 333 测试，`%TEMP%\loomy-invite-*` 计数 **前后持平**（558 → 558）。

无运行时代码改动。

## 0.3.16 — 2026-12-13

真机跑 0.3.15 抓到的**假失败**：`checkin` 返回 `outcome:"failed"`，message 里挂着
`今日额度已刷新（4878/5000 积分） · 未完成：邀请码：邀请码绑定：邀请码不可用` —— 额度明明刷新成功了。

- **死邀请码不再每天重试**：上游对死码 / 已用尽的码回 `邀请码不可用`。以前不管什么原因都当失败，
  于是「没有可用码」被报成「签到失败」，而且明天还会挑同一个码再白跑一次绑定请求。
  现在 `_pure.inviteRejectionIsPermanent()` 把文案分成两类：
  - **永久不可用**（不可用 / 已失效 / 已用尽 / 已过期 / 已兑换…）→ `markInviteCodeDead()` 写进库
    （`status:"dead"`，90 天 TTL 内不会再被 `pickInviteCode()` 挑中，也压得住兜底表里的同名码），
    这一步按「没东西可领」处理，**不参与 outcome 判定**；
  - **临时失败**（超时 / 连接 / 429 / 5xx / 积分不足）→ 仍进 `failures[]`，照样改判 `failed`。
- **dead 是粘性的**：`rememberInviteCodes()` 合并时不会把 dead 翻回 active ——
  我们自己的绑定被拒，比一份可能过期的列表更可信，否则同一天的下一次签到又白跑一次。

真机复测：`checkin` 1767ms → `outcome:"failed"`（旧）。修后同一账号再跑，
死码被剔除、`outcome` 回到 `done`，message 只剩「今日额度已刷新」。

测试 333/333（新增 G1–G4：[tests/audit11-invite-dead.test.mjs](tests/audit11-invite-dead.test.mjs)）。

## 0.3.15 — 2026-12-13

第二轮工具审计（对照 dsh-plugin-dev AC7 / AL16 / AI8 / W8）修掉五处静默错：

- **取消只做了步骤间检查，没有透传到上游**：`runCheckin` 现在造一个 `AbortSignal.any([宿主 signal, 内部 timeout])` 的 fetcher，逐跳传给 `claimDailyQuota` / `fetchOnboarding` / `claimAllTasks` / `pickInviteFor` / `bindInviteCode`。以前宿主 55s 断了以后，正在飞的 first-login / onboarding / activation 仍会跑到服务端继续写、继续计费。
- **部分失败仍报成功（AL16）**：新手任务整批失败、邀请码兑换失败，以前只写日志；现在归并进 `failures[]`，最终 `outcome` 改判 `failed`，已到手的加分明细如实保留在 message 前段。
- **多账号静默串号（AI8）**：`pickCredential` 以前按「裸 id 优先 + 字典序」挑第一个可用记录。现在有多个可用凭据而未指定 `account` 时抛 `account_required` 并列出候选；指定了不存在的账号抛 `account_not_found`；三个工具都新增 `account` 参数（authKey 或 accountId 均可精确命中）。
- **usage inflight 取消污染（W8/AJ2/Y20）**：`readUsage` 的共享 promise 不再绑定发起方 signal。发起方被取消 → 打 `__abort` 标记、不写 5s 失败缓存、对自己抛 `AbortError`；搭车方各带自己的 signal 走 `Promise.race`，一个 status 工具超时不会让同时刷新的卡片一起显示「查询失败」。
- **文档漂移**：README 两处「登录时自动兑换邀请码」改为「签到时」；CHECKLIST A 表补 18（tool 形状/abort/多账号）与 19（部分失败报 failed）两条门禁。

测试 329/329（新增 F1–F4：[tests/audit11-checkin-partial.test.mjs](tests/audit11-checkin-partial.test.mjs)），`check.mjs` 0 fail 0 warn，`check-ua.mjs` 失败 0。

## 0.3.14 — 2026-12-13

按 dsh-plugin-dev §P5 / AC7 复查 0.3.13 新加的三个 tool，又抓到两处真实缺口：

- **`checkin` 取消被 soft catch 吞成 `done`**：②③（新手任务/邀请码）的 `catch` 原本会把宿主 55s 中止当普通失败跳过，agent 于是以为「今天查过了」，真正还能领的奖励静默丢失。现在 `runCheckin` 接受 `signal`，每一步前后与两个 catch 里都检查 `signal.aborted`，命中即抛 `AbortError`；已入账的第一笔结果如实保留，但绝不返回 `done/claimed` 终态。
- **`models` 没透传 `ctx.abort`**：上游目录拉取是全局 fetch，宿主超时后连接还在跑。现在用 `AbortSignal.any([ctx.abort, init.signal])` 并进出站 fetcher，并给 `fetchModelsFor` 加第三个 `fetcher` 形参传到 `liveModels`。
- 新增 E7（取消必须抛 AbortError）/ E8（源码静态锁 AbortSignal.any + fetcher 传递），全量 325/325 绿、`check.mjs` 0 fail 0 warn。

## 0.3.13 — 2026-12-13

补上唯一缺的那块功能：**tool 钩子**（`status` / `checkin` / `models`）。全量 323/323 绿、`check.mjs` 0 fail 0 warn、`check-ua.mjs` 0 fail；三个工具都在真机上跑通。

- **`status`**：账号（打码）、今日池 `used/limit/resetsAt`、永久池 `display`、团队模式。用来自查「这个号为什么没被路由选中」——额度用尽会沉底。真机 3103 ms，读到 `4880 / 5000 积分` + 永久 `14036 积分`。
- **`checkin`**：幂等签到（当日额度 + 新手任务 + 邀请码），复用卡片那条实现的**同一份** `runCheckin`，不另写一遍（同一派生量写两遍正是 BUG #360/#386 的形态）。真机 3900 ms，返回契约值 `done`，文案「今日额度已刷新（4880/5000 积分）」，不虚报 `claimed`。
- **`models`**：上游 `/api/v1/models` 的真实 chat 目录（12 条），标出插件声明项与 `toolCall` 能力。真机 360 ms。
- 凭据读取新增 `src/store.mjs`：**只读** `plugin-auth.json`（`MAGPIE_CONFIG_DIR` 优先），写一律仍走 `client.auth.set`（tool 里没有账号作用域，直接落盘会撞陷阱 #185）。
- 无凭据时三个工具统一报 `no_login` 并给出重新登录的指引，不编 0、不假装成功。
- 新增 6 例回归（`tests/audit11-tools.test.mjs`）：裸 id 优先/后缀回退/坏 JSON 不抛/配置目录优先级/工具声明是合法 JSON Schema 短名/无凭据报 no_login。

## 0.3.12 — 2026-12-13

第十一轮全面自检（红队三路只读审计 + 实测探针）。全量 316/316 绿（0 fail）、`check.mjs` 0 fail 0 warn、`check-ua.mjs` 0 fail：

- **死代理重试（用户可见 502/503）**：chat 与 token/ledger 两条链路的连接层重试都继承宿主的死代理（`127.0.0.1:7897` 已拒连），重试只是把同一条必败请求原样重放。现在首发把出站选择交回宿主，重试显式改用 `proxy:""`（直连）或用户配置的 `LOOMY_PROXY`。历史证据：usage.jsonl 里 118 条 `proxyconnect ... connection refused` 集中在 12-12 00:17–00:28。
- **错误体挂住 300 秒**：429/503 的错误体旧写法是 `clone().text()` 全量读完才截断（只限长度、不限时间），发生在首字与 SSE 看门狗之外。现在 reader 直读 + 10 秒空闲上限 + 256 KiB 定量截断 + 到量 cancel（`LOOMY_ERROR_PEEK_MS` 可调，0=不限时）。
- **流式开关 truthy 化**：`stream:"true"` / `stream:1` 过去被当成非流式，上游 JSON 完成体不折 SSE，AI SDK 报 "did not stream"。现在三种真值都进入 SSE 折叠，并自动补 `stream_options.include_usage`（用户显式值优先），流式 token 数得以回传。
- 新增 4 组回归测试：chat 代理三态（4 例）、token/ledger 代理三态与写端点不重试（4 例）、错误体限时限量（4 例，含 timer 不许 unref 的静态门）、流式 truthy/usage（5 例）。
- PR #11 首跑 CI 抓到本轮修复自己的回归：`withinMs` 的超时计时器被 `unref()`，在「唯一等待物就是定时器」的场景会永不触发，Windows 本地被别的 handle 掩盖、Linux runner 上 3 例 `cancelledByParent`。去掉 unref 并由 finally 精确清理；全量复测 317/317、0 cancelled。
- 审计结论保留：官方 0.9.39 tracing 头与 `x-session-affinity` 属于协议对齐，不因噪声 A/B 删减；慢在上游排队/路由组未选 Loomy，非插件本地开销。

## 0.3.11 — 2026-12-13

- README 改为插件自身功能介绍：以核心功能表替换仓库对比表，移除安装命令里的 npm 竞品提示，突出原生接入、网络登录、协议对齐、模型目录、额度路由、稳定链路、自动邀请与凭据安全。

## 0.3.10 — 2026-12-11

第十轮全面自检。修掉 9 个健壮性 bug，全量 285 绿（0 fail / 0 cancelled）、语义 15/15、check-ua 0/0、scripts/check 0 fail：

- **用户按停后上游还在生成（⑥）**：SSE 交回调用方后，`chatFetch` 的 finally 已清掉取消监听，`withIdleWatchdog` 不再听 callerSignal ⇒ 用户取消只断下游，上游继续跑完继续计费。现在看门狗接住 callerSignal，abort 时立刻 `reader.cancel()` 并以 AbortError 结束下游，流结束/取消时摘监听。
- **签到文案编数字**：`checkinOutcome` 用 `balance ?? 0` 拼出 `0/5000 积分`（读起来像「今天的分花光了」）、三个数都缺时拼 `+0 积分`（像「这次没加分」）。现在缺余额只报今日上限，全缺只报「已刷新（上游未给具体分值）」，不再编 0。
- **未登录时不接管请求（BUG-6）**：`loader` 拿不到凭据返回 `{}` = 不接管，宿主用占位 key 直连上游，用户看到的是上游鉴权错误体而不是「请重新登录」。现在返回 401 + `X-Magpie-Sign-In: expired` + `sign_in_required`。
- **CI 少跑两道本地门（BUG-7）**：CI 只跑外部脚手架的 check，本仓库自带的 `scripts/check.mjs`（隐私/编码/manifest/契约形状）与 `scripts/check-ua.mjs`（出站 UA）在 CI 里从没跑过。现已补进 ci.yml。
- **装出来的包跑不了自检（BUG-8）**：`files` 白名单漏了 `scripts/` 与 `tests/`，却把发布工具 `publish-npm.mjs` 打了进去。现已换成 `scripts` + `tests`，移除 `publish-npm.mjs`。
- **发布口径注释漂移（BUG-9）**：`publish-npm.mjs` 注释说「tag 触发的 workflow」，实际 release.yml 的 npm 支只在 `workflow_dispatch` 跑。注释已对齐。
- **团队开关观察记录随实例私有**：目录缓存挂 globalThis 跨实例共享，观察记录却是实例私有 ⇒ 第二个实例命中新鲜目录后永不 sync，`options()` 空、团队账号的「积分账户」开关消失。现已与目录缓存同寿命挂 globalThis（陷阱 #90 同族），并给测试加 `beforeEach` 清理。
- **首次观察判据**：`previous` 存在但 `teams` 为空（上次没查到成员资格）时，仍按「已观察」读宿主开关，会把未声明的 false 当用户意图。现在 `teams` 为空也算首次观察，只记录不下发。
- **身份熔断保持全局**：曾尝试按账号键控，实测会让 N 个号在宿主级 DNS 故障时各打一遍同一个坏端点，正好把熔断要防的风暴放回来；已回滚为全局，并在代码里写明这条取舍。

## 0.3.9 — 2026-12-11

第九轮全面自检（chat 看门狗/折叠、resilience 数值与重置窗口、pure 凭据归一与脱敏、api 流水与余额、invite 码库、index 状态缓存与团队开关）。多个健壮性 bug 修复，均有回归锁（新增 tests/audit9-fixes.test.mjs 20 例，全量 283 绿；scaffold 45/0/0、check-ua 0/0、scripts/check 0 fail）：

- **SSE 看门狗续期修复（B1）**：第八轮重写后行首状态机在收到首字符后即置 atLineStart=false，lineHead 永远凑不满 5 字符 → 真实 data 行不再续期，健康长流在首字超时（240s）被误杀、首字后空闲检测慢 4 倍。改为 headSettled 锁定行首前 5 字符判 `data:`、负载非空才续期，\n/\r 复位。
- **SSE 背压（B2）**：原来主动排空上游、无界 enqueue，下游停滞时缓冲无界增长。改为 desiredSize<=0 暂停读取、pull() 恢复；暂停期只用总上限兜底不误判空闲；fire/cancel 唤醒暂停帧避免挂起泄漏；看门狗计时器 unref，不阻止进程退出。
- **折叠 tool_calls 索引（B4）**：JSON 完成体折成 SSE 时 index:null 原样透传，AI SDK 需要数字索引。改为按位置补 `index ?? i`。
- **空 choices 流式一致（B7）**：stream:true 收到全空 choices 时原来折成假成功 SSE，现在与非流式一致回 502 upstream_error。
- **error 空对象/数组不算错误（B6）**：200 成功体带 error:{} 或 error:[] 不再被误判为错误。
- **错误码词表（R2）**：empty_content 不在 ERROR-CODES 固定词表 → 改 upstream_error（CI scaffold 校验通过）。
- **重置窗口（B3）**：secondsUntilReset 在北京时间 00:00–00:05 之间原来回退到次日（多算近一天），现在落在当日 00:05 重置点。
- **空串环境变量（B5）**：num 对空串/纯空白原来 Number("")=0 击穿守卫（LOOMY_BUSY_ATTEMPTS="" → 0 → clamp 1，重试被禁）。现在空串按缺失回退默认；SSE_TOTAL_MS 空串回退 600s。
- **凭据归一顺序（pure B1/B2）**：normalizeSession 原来先剥 Bearer 再剥引号，`Bearer "x"`/`"Bearer x"` 残留引号或前缀。改为循环剥引号+Bearer 直到稳定；credentialOf 裸字符串分支同样归一。
- **脱敏覆盖（pure/hardening B6）**：ensureSuccess 抛错文案、signInExpired/claim/complete/bind 的 message 经 redact；redact 手机号正则补 +86/86 前缀（原来只认裸 11 位）。
- **流水完整判据（api B3）**：空页但 total>0 原来误判 complete；total 低报时整页（50 行）不再仅凭 total 提前 complete。改为空页仅在 total===0 时 complete，整页须靠日期规则或后续页确认。
- **流水跨页去重（api B4）**：分页重叠 id 原来重复计积分。按 id 去重后再汇总。
- **余额畸形（api B5）**：dailyBalance 为非法值原来 Number→NaN/0 编造今日池。现在非法→null（降级），缺失→0，合法 0 保留。
- **邀请码大小写（invite B8）**：码库统一 trim+大写存储；自有码不再经大写 fallback 重新混入候选。tmp 名加 pid+随机后缀防并发碰撞（B7），写前重读合并防覆盖。
- **额度不降级（state BUG-1）**：quotaToRemember 在凭据已有当周期权威上限时不再被 derived 推导值覆盖；remember/usage/checkin 写回前重读最新凭据。
- **团队开关即时生效（state BUG-2 / 坑 #22）**：team_mode 同步原来只在目录缓存未命中时跑，拨开关后命中新鲜缓存最长 10 分钟不生效。新增本地零网络 optionToggled 判断，拨动即绕过缓存先 sync；无团队账号不误触发。
- **目录失败背压（state BUG-4）**：故障期用旧真实目录时原来不更新 at/不标失败，每次 models() 仍真打上游。现在标失败短 TTL（30s），static 标记区分真实旧目录与静态兜底。
- **onboarding 缓存（state BUG-3/M1）**：失败结果用 failed 标记走 30s 短 TTL（原来 value===null 判失败误伤合法空结果）；inflight 去重挂 globalThis；resetCaches 清新键。
- **发布流水线**：release.yml 推 tag 自动建 Release（release job），npm job 仅 workflow_dispatch 触发；YAML 校验通过。

## 0.3.8 — 2026-12-11

第八轮全面自检（chat 重试/信封归一/SSE 看门狗、pure 数值守卫、usage 跨实例缓存、index 目录熔断、invite 原子写、constants 域硬编码）。多个健壮性 bug 修复，均有回归锁（新增 tests/audit8-fixes.test.mjs，全量 263 绿）：

- **busy 5xx 不再重试**：`shouldRetry` 以前对 busy 类一律重试，500/502/504 也被重试 → 与宿主退避叠加成「插件 N 次 × 宿主 M 次」撞击放大、双倍计费。现在 busy 只重试 429/503，其余 5xx 原样透传。
- **POST 已写出的连接错误不重试**：聊天写端点以前对 ECONNRESET/UND_ERR_SOCKET 也重试，但请求体可能已部分送达上游 → 重复扣费。现在写端点只对 pre-connection 失败（ENOTFOUND/ECONNREFUSED/UND_ERR_CONNECT）重试。
- **200 业务信封正确归类**：上游用 HTTP 200 回错误信封时，以前整份当正文吞。现在鉴权码（020002/100002）→ 401 expired；积分不足 → 429 + Retry-After；模型忙 → 503；其它 → 502。修掉 busyGiveUp 抓已锁 response.body 抛「body disturbed or locked」、以及 200 忙信封被原样交回 200 的两处缺陷。
- **空 choices / JSON 折叠**：200 但 choices 为空 → 502 empty_content（不当空回答）；请求 stream 却收到合法 JSON 完成体 → 折成 SSE（data: 行 + [DONE]），避免 AI SDK 报 did not stream。
- **SSE 看门狗重写**：行首状态机兼容 \n / \r\n / 裸 \r，只有行首 `data:` 带非空负载才续期（修 carry 切片误续期）；加总时长上限（LOOMY_SSE_TOTAL_MS，默认 600s）；主动排空上游、源结束即清计时器，不留挂起定时器（修进程挂死）。
- **数值守卫**：`num`/`readNum`/`positive` 对布尔/数组/对象一律按缺失处理，不编造 0/1（Number(true)=1、Number([])=0 会击穿守卫）。
- **usage 跨实例共享 + 去重**：缓存/inflight/epoch 挂 globalThis（Symbol.for），修宿主双实例（网关 vs GUI）各持一份缓存的陷阱 #90；readUsage 并发去重，clearUsageCache 递增 epoch 防在途 compute 写回旧读数。
- **目录熔断/去重**：models 缓存命中零网络；团队身份失败 60s 熔断；inflight 去重；失败目录 30s 短 TTL。onboarding 失败也 30s 短 TTL。
- **签到去重**：checkin 只统计未完成（!alreadyCompleted）任务的积分，不把「今天已领」算成「刚领到」。
- **邀请码库原子写**：先写 .tmp 再 rename，失败清理临时文件，避免半截 JSON 损坏码库。
- **上游域硬编码**：INTEGRATION_BASE/ACCOUNT_BASE 移除环境变量覆盖，杜绝把 session 经配置注入送到第三方的外泄路径。
- **凭据归一**：credentialOf 对非字符串 key/access 不崩；normalizeSession 剥首尾引号与 Bearer 前缀。
- 文档对齐：security.md 首帧看门狗 120s→240s、writeFile 判据排除 invite-store；README 显示名注释去掉 (native)；CHANGELOG 0.3.0 控制字符修复。新增 scripts/check.mjs（隐私扫描 + manifest + 契约形状 + 编码卫生，退出 0）；package.json 加 engines.magpie 与 check 脚本。

## 0.3.7 — 2026-12-11

第七轮全面自检（hardening / SSE 看门狗中段 / api 登录流 / index auth 方法）。1 个健壮性 bug 修复，有回归锁：

- **修复短信登录在网络失败时抛异常**：SMS `authorize` 注释明示「不许抛异常」（抛出去 magpie 只给一次无说明的失败），`normalizePhone` 包了 try/catch，但 `sendSmsCode` 与 callback 里的 `loginBySmsCode` 没包 —— 网络抖动 / 上游限流 / 验证码错误时直接抛，用户拿不到原因。现在两处都收成 `{type:"failed", error}`（消息已脱敏）。实测合法手机号 + 连接失败：修复前抛 `发送验证码连不上上游`，修复后返回 `failed` 带该原因。hardening 白名单/redact、SSE 看门狗、api body 处理（无 Request 构造）、pure 登录/邀请函数均复核无缺陷。

## 0.3.6 — 2026-12-11

第六/七轮全面自检 + 用户报告「会话切换到 Loomy 没接住上下文」的根因修复。3 个 bug，均有复现、前后对照与回归锁：

- **修复切换/重试时 Loomy 请求炸 body 锁（用户报告的根因）**：`chatFetch` 以前用 `new Request(input, init)` 合并请求，把传入 Request 的 body 标记为已用；宿主对 group 路由换号重试复用同一个 Request 对象时，第二次直接抛 `Body object should not be disturbed or locked` → 502 handed_on（实测 usage.jsonl 两条，route group/45）。现在直接读 input 属性，body 优先 `init.body`、缺席才 `input.clone()` 读副本，原 Request 保持可重试。复现：同一 Request 第 2 次必炸；修复后连重试 3 次全 200、body 逐字节完整。另实测网关多轮回忆探针确认插件与上游均不丢历史（蓝风筝-7731/42 万准确答出）。
- **修复 too-long 改写命中回声字段**：`rewriteTooLongRefusal` 以前在整份 body 上裸 `text.replace`，错误体若把请求内容回声进序列化在 `error.message` 之前的字段，替换会命中回声、真 message 原封不动 → magpie `tooLongRe` 仍不命中、整轮照旧失败。现在只改 `error.message` 字段后重序列化（纯文本锚定替换）。
- **修复上游失败分类被用户内容回声误判**：`classifyUpstream` 以前对整个错误体裸匹配，用户正文里的「余额不足」被回声进错误体时，健康号会被判 money → 429 冷却到明天；「繁忙」则白重试 3 次。现在只取上游自己的消息字段（error.message/desc/message/msg）分类，机器标记（no_provider_error/upstream_busy/英文 insufficient_*）与非 JSON（HTML）保留原文匹配，全部已记录真实形态零回归。

## 0.3.5 — 2026-12-11

第五轮全面自检（新角度：日期数学边界 / 对抗输入 / 数值缺失语义）。1 个健壮性 bug 修复，有回归锁：

- **修复「厂商没给」被当成 0 导致误判耗尽**：`readNum`/`num` 以前把 JSON `null` 与空串读成 `0`（`Number(null)===0`），击穿了 `fetchBalances` 的 `permanent===undefined` 守卫和 `total ?? permanent+daily` 兜底 —— 一旦上游对 `availableBalance`/`balance` 回 `null`（新号、团队号或字段变动时可能出现），仍有余额的号会被画成「积分已耗尽」沉底，或把 `consumed=null` 误报成满额。现在 `null`/`undefined`/空串一律按「缺失」处理，让守卫与兜底按设计生效；真实数字（含真 0）行为不变。实测真实端点当前回 Int64（14197/3767/17964）不受影响。
- 日期数学（北京业务日 / 重置时刻永不返回过去 / 跨日 quota 作废）、模型解析（过滤 image/video、字符串上下文转数）、图片标记改写（http 图不动、dataURI 才改）、倍率/免费判定均经对抗探针复核，无缺陷。

## 0.3.4 — 2026-12-11

第四轮全面自检（逐文件读完全部 16 个源码模块）。2 个缺陷修复，均有回归锁与真实上游验证：

- **修复模型目录鉴权失效被误报**：上游 `GET /api/v1/models` 在 session 失效时回 **HTTP 200 + `{"code":"100002","data":{}}`**（成功响应反而没有 code 字段）。以前只判 HTTP 状态，把它当成「目录为空或格式不认识」抛 502、且不标 `signIn:expired` —— 账号永远不被标记重登，错误文案还误导。现在解信封业务码归一为 401 + `signIn:expired`，与业务接口同一判据；实测无效 session 由 `502/不标记` 变为 `401/expired/标记重登`。
- **修复目录查询的网络错误分类**：连不上上游 / 超时以前被吞成 502（宿主既不换号也不退避）。现在断连/DNS 归 503 `upstream_unavailable`、超时归 504 `upstream_timeout`。
- **补回邀请状态字段**：`fetchActivation` 丢失 `appliedInvitationCode`，使「别绑回已邀请过我的码」防御分支恒为死代码；现已透传。

## 0.3.3 — 2026-12-10

第三轮全面自检（完整度审计：bug 清零度 / 功能覆盖度 / 效率 / 协议面）。3 个 bug 全部有回归锁：

- **P1**：三处「重建 Response 复用上游 body」的地方没摘 `content-encoding` / `content-length`
  （`withBusyRetryHeader`、`withImageRetryHeader`、`busyGiveUp` 的 5xx 分支）。实测（2026-12-10）
  **fetch 自动解压后仍保留 `content-encoding: gzip` 与压缩后的 `content-length`**（gzip 体 47 字节、
  解压后 28 字节，两个头原样留着）⇒ 忙重试成功后的 JSON 响应会被下游按旧长度读短、或按 gzip
  再解一次而失败。SSE 路径侥幸被空闲看门狗的重建救回，非流式没有这层补救。三处统一先删两头再重建。
- **P1**：上游鉴权失效回的是 **HTTP 200** + `{"code":"100002","desc":"登录已失效"}`（实测，
  不是 401）。此前把 200 原样交回，只额外挂 `X-Magpie-Sign-In: expired` 头 —— 错误信封会被
  当成模型回答喂给 agent（A1「错误吞成 200 正文」）。现改为 **401 + 保留该头**，与 `api.mjs`
  的 `signInExpired` 一致，宿主据此标记账号并要求重新登录。
- **P1**：SSE 首帧看门狗默认值 120s 会误杀合法慢首字。上游 1017 后端拥塞时首字实测 **12–150s**
  （`docs/internals.md` 的 144 次采样），120s 阈值落在正常区间内。改为 **240s**：盖住实测最慢
  150s，又比 `CHAT_TIMEOUT_MS` 的 300s 早兜底。仍可用 `LOOMY_SSE_FIRST_MS` 覆盖。

审计同时确认的**功能缺口（未在本版实现，已记入待办）**：上游 12 个模型里有 3 个 `type:"image"`
生图模型与 3 个 `output_modalities:["video"]` 视频模型，当前 `parseModels` 按 `type !== "chat"`
与「output 无 text」两条规则把它们全部丢弃，用户拿不到生图/视频能力。实测 `POST /api/v1/images/generations`
端点真实存在（当前账号返回 `406 当前账号暂不支持图片生成`，是套餐权限而非端点缺失），
按 skill §P6 路线 B 可用 `capabilities.output` 声明后交给 magpie 归类。

## 0.3.2 — 2026-12-10

第二轮全面自检（skill §8 的 62 项清单 + 对 0.3.1 diff 的回归审查）发现的 6 个 bug，全部有离线回归锁：

- **P0**：0.3.1 为支持自定义 base URL 加的 `allowedHosts()` 从 `LOOMY_POINTS_BASE_URL` /
  `LOOMY_ACCOUNT_BASE_URL` 环境变量派生白名单，直接推翻 `docs/security.md` §2「白名单硬编码、
  不受环境变量影响」的承诺 —— 宿主进程一旦被注入恶意 URL，带 `token`/`Authorization: Bearer <session>`
  的请求会被放行送到第三方（`redirect:"error"` 只防跳转、防不了初始 URL 被污染）。
  现恢复硬编码 `assertUpstream(url)`，环境变量注入无效。
- **P1**：0.3.1 的 `free` 继承 `(m.free ?? base.free) === true` 是无效逻辑 —— `isFreeModel`
  恒返回 boolean，`false ?? true` 仍是 `false`。回退到 `m.free === true`（厂商声明为准，
  不继承静态表）：强行继承旧 `free=true` 会让已涨价模型被 magpie 的 Free-first 路由白烧积分。
  同时更正 0.3.1 记录里「live 目录继承 free」这句（倍率 `rate` 继承仍保留且有效）。
- **P1**：错误出口脱敏补漏 —— auth 失效 200 信封、too-long 改写体、5xx 繁忙放弃的透传体
  此前未过 `redact()`，上游一旦把 session/手机号回声进 message 就会泄漏。
  现四条出口全脱敏；重建 Response 时同步删 `content-encoding`（fetch 已解压，避免下游二次解压乱码）。
- **P1**：本地额度闸 429 文案补 `creditWords`+`brokeWords` 命中词（余额不足 / 充值 / 耗尽）——
  0.3.1 的「积分已耗尽」不含这两类词，magpie 网关只看文案分类，会把已知没额度的号
  指数退避重试 30–50s（`retry-after` 头对网关分类无效）。
- **P1**：SSE 空闲看门狗补「零 `data:`」盲区 —— 0.3.1 只在收到首个 `data:` 后才 arm，
  若上游回 SSE 头后只发 `: keepalive` 就永远不超时、挂到 300s。现加首帧看门狗
  （`LOOMY_SSE_FIRST_MS` 可调，默认 120s，宽于 idle 的 60s 以免误伤合法慢首字）。
- **P2**：交付命令不再依赖本机不存在的外部脚手架 `../magpie-plugin-scaffold/scripts/check.mjs` ——
  CHECKLIST/AGENTS 改用本仓库内置的 `node --test tests/*.test.mjs` + `scripts/check-ua.mjs`。
- 回归锁：`tests/audit-fixes.test.mjs` 从 6 → 11 条（新增白名单注入、429 文案、auth/too-long
  脱敏、free 不继承），`tests/sse-idle.test.mjs` 从 2 → 3 条（新增零-data 首帧超时）。
  全量 231 tests / 0 fail；UA 检查 0 失败；真实网关探测 200、答案正确。

## 0.3.1 — 2026-12-10

全面自检后修掉下列实测缺陷（全部有离线回归 + 真实请求对照）：

- **P0**：请求体去重默认开，但 `messageKey` 只看 `role+content` —— 助手 `tool_calls` 的 content 为空，
  相邻两条工具调用连同结果被整段折叠（实测 4 条 → 2 条），agent 工具循环断裂。
  现把 `tool_calls`/`tool_call_id` 纳入键，工具消息永不参与去重。
- **P1**：`docs/security.md` 承诺的三项加固（错误脱敏、上游白名单、`redirect:"error"`）此前
  只在测试里调用、生产 fetch 未接（文档承诺落空）。现 `api.mjs`/`chat.mjs` 每个出站请求都过 `assertUpstream` +
  `redirect:"error"`，所有错误出口过 `redact()`；错误体分类只读前 8 KiB。
- **P1**：补 SSE 空闲看门狗：首字后 60s（`LOOMY_SSE_IDLE_MS` 可调）无新 `data:` 行即断流，
  `: keepalive` 不续期；此前只能等 300s 总超时。
- **P1**：跟上 2026-12-10 上游目录漂移：新 dated id `deepseek-v4.1-flash-1017` 与 `Hy4-Flash`
  进静态表；上游展示名不再带 `(x2.0)`，live 目录从静态表继承实测倍率与 free；
  `seedance-*` 视频生成模型虽然 `type:"chat"`，但 `output_modalities:["video"]`，按 skill §5 从 chat 目录过滤。
- **P2**：登录账号的凭据解析兼容顶层 `key` 与 oauth `access` 两种口径（写入形状不变）。
- **P2**：移除 `models` 钩子里 `/401|403|登录|失效/` 泛化正则判账号过期（skill §1 铁律7）。
- **P2**：文档死链 `cat-clash/magpie-loomy-auth-v2` → `nircikt/magpie--Loomy`；
  README 里 `\body_dedupe`/`\first-login` 的控制字符修正；CHECKLIST 显示名去掉旧 "Free"。

## 0.3.0 — 2026-12-07

**按输入 token 省积分：请求体无损去重（默认开）**

- 实测（2026-12-07，DeepSeek-V4.1-Flash）：Loomy **按输入 token** 计积分 —— 25 token → 1 分、
  19,829 token（32k 字符）→ 5 分（≈每 4k token 1 分），响应里直接带 points_consumed；
  流水 debit 行 pointsActual 逐笔可对。网关 OpenAI 兼容、**无会话记忆** → 历史必须全量携带。
- 新增 src/body-slim.mjs：折叠**逐字节相同**的重复消息（相邻重复 / 重复 system /
  整段重复粘贴，即 magpie#3654「一份历史装两份」），删的是纯重复、不丢信息；
  <1KB 请求走快路径不解析。chatFetch 在剥离官方 soul prompt 之后串入。
- 插件选项 `body_dedupe`（默认开）：旧宿主不显示选项、行为不变；显式关 = `false`。
- 测试：	ests/body-slim.test.mjs 8 例；全套 214 例通过。
## 0.2.1 — 2026-12-06

**宿主内 DNS 间歇性 ENOTFOUND 不再导致「整片报错 + 高频重试」**

- `provider.models` 改为**缓存优先**：先查目录缓存（10 分钟内命中直接返回，零网络请求），
  团队身份同步只在目录过期时才做 —— 此前 `teamMode.sync()`（GET `/user/identity`）
  在缓存判断之前执行，每次 models 刷新都要打一次身份接口，一失败整份目录就 throw。
- 团队身份同步失败**不再致命**：记一条 warn、清一次缓存、继续用缓存/静态表兜底，
  不再把一次身份接口抖动放大成上百条错误日志（实测单次爆发 128 条 / 20 秒）。
- 目录拉取失败时**优先复用陈旧缓存**：10 分钟前的目录远比静态兜底表准确，
  也避免「瞬时 DNS 抖动 → 卡片模型列表跳变」。
- 只读 GET 端点（models / balance / records / identity / team-points / onboarding / invite）
  加**有界连接层重试一次**（250ms 间隔，仅 ENOTFOUND/ECONNREFUSED/ECONNRESET 等毫秒级失败；
  超时不重试）。宿主进程内对 `loomyad.xunfei.cn` 的解析会间歇性 ENOTFOUND
  （KNOWN_ISSUES 陷阱 #25/#7 的机制，裸 Bun 同刻完全正常）。
- 聊天请求同样在连接层失败时**重试一次**（150ms），命中宿主 DNS 抖动时不至于
  让用户看到一次 503 换号。

## 0.2.0 — 2026-12-01

**429 不再是「整张卡变红」：上游忙只重试、账号没额度才记限流**

- 新增 `src/resilience.mjs`：把上游失败分成 **忙 / 没钱 / 裸 429** 三档。
  实测现场是 `limit-notices.json` 里那条 `429 · 模型服务当前繁忙，请稍候` —— 那是**模型后端实例忙**，
  却被宿主当成了账号限流。
- 忙的 429 不再原样透传：先当场退避重试（默认 700/1600/3200ms，总预算 6 秒，可用
  `LOOMY_BUSY_ATTEMPTS` / `LOOMY_BUSY_BUDGET_MS` / `LOOMY_BUSY_DELAYS` 覆盖）；仍不可用则回
  **503 `upstream_unavailable`**（宿主退避 + 换号，不把这个号记成限流）。
- `积分余额不足` 这类账号级失败→ **429 `rate_limited` + `Retry-After`（到业务日重置）**，
  不再以 400 硬失败的形式摔给 agent。
- 连接层失败不再落 502（502 表示「请求本身有问题」，宿主既不退避也不换号）：
  断连/拒连 → 503，超时 → 504。
- 请求热路径**零额外请求**：以前每次聊天都可能顺手拉 `/points/balance`、乃至翻最多 6 页
  `/points/records` 推额度上限；现在只读卡片缓存（10 分钟内有效），读不到就放行。
- 本地额度闸的 429 带 `Retry-After` 与 `x-loomy-gate`，宿主不会每分钟重新派活。
- 每次忙重试都换新的 `traceparent` / `MsgId`；图片形态重发仍复用同一条消息的追踪头。
- 发布源改为独立仓库 `cat-clash/magpie-loomy-auth`（不是 fork）：`package.json` 的
  repository/bugs/homepage 同步，`release.yml` 默认不发 npm（同名包仍由上游账号持有）。

## 0.1.36 — 2026-11-23

**并入「脱离客户端」这条线的能力：安全加固 + 提示词剥离 + 会话亲和**

- 登录只剩两条**纯网络**路径（短信 / 粘贴 session）：删除 `src/desktop.mjs`，不再读本机其它应用的文件，也不再扫本机登录态做邀请候选。
- 新增 `src/hardening.mjs`：凭据脱敏（session / Bearer / JWT / 手机号）、上游主机白名单（`loomyad.xunfei.cn` / `account.xfinfr.com`，仅 https 且拒绝重定向）。
- 新增 `src/prompt.mjs`：本插件不注入任何 system；若请求里出现官方那整段灵魂提示词，发送前剥掉（快路径只多一次子串查找）。
- 新增 `src/invite-store.mjs`：自动邀请改用插件自己的码库（只存邀请码 + 状态 + 归属指纹，不存 session），并内置兜底码；`LOOMY_INVITE_CODE` 可覆盖。
- 追踪头补上官方 opencode 路径必带的 `x-session-affinity`（会话稳定，影响后端粘滞与前缀缓存）。
- `docs/internals.md` 增补：Loomy 客户端内核是 opencode 1.14.22（抓包取证）、两条聊天路径的头差异、以及「慢在首字排队、不在吐字」的实测口径更正。

## 0.1.35 — 2026-11-23

- 首次读取到团队身份时只记录、不再下发切换：此前宿主还没声明这个开关时读到的「关」会被当成用户意图，把本来在团队里的账号静默切到个人。

## 0.1.34 — 2026-11-23

- 切回个人时明确更新账号身份徽标，避免保留此前的团队名称。

## 0.1.33 — 2026-11-23

- 将个人 / 团队选择移到账号卡片内，与账号信息显示在一起。

## 0.1.32 — 2026-11-23

- 积分账户直接选择「个人 / 团队」，在支持即时选项的 Magpie 中点选即切换并刷新额度，无须保存。
- 按已加入团队的成员资格显示选项，个人模式仍可切回团队；未加入团队不显示设置。移除恢复文件依赖。

## 0.1.31 — 2026-11-23

- 增加供应商卡顶部的个人与团队身份选择，切到哪个身份就显示哪个钱包，无需重新登录。
- 在开关触发的目录刷新入口切换服务端身份并验证结果，额度查询始终只读；按稳定账号分别保存恢复目标，不复制登录令牌，重启后仍可恢复。
- 在切换成功后清除旧额度缓存；切换失败不报成功，网络中断也保留原团队用于重试和恢复。

## 0.1.30 — 2026-11-23

- 显示 Loomy 当前团队名称、团队共享剩余积分和当前成员每日剩余 / 上限；未选团队时保留个人钱包显示。
- 按团队共享池和成员每日额度判断耗尽，不再用个人钱包误拦团队请求，也不把每日限额重置误报为团队充值。
- 保持团队额度查询只读、按账号缓存；缺字段 / 团队切换中的读数报未知或错误，跨业务日不沿用昨日已耗尽的缓存。

## 0.1.29 — 2026-11-20

**跟上 2026-11-20 的上游变化：Spark-X2.6 不再免费；补齐「转云端 agent」的排障判据**

- `Spark-X2.6` 从「限时免费 x0.0」变成 **x2.5 收费**，并且成了上游默认模型
  （`is_default_model` / `is_default_small_model`）。静态兜底表原本把它标成
  `free: true`，会让 magpie 的 Free-first 路由把它当零成本优先派发 —— 用户以为免费却在烧积分。
  现在只有 `spark-x` 还是 `x0.0`。
- 目录里不再列出 `spark-x` / `MiniMax-M3` / `Kimi-k2.6` / `qwen-3.8-max` / `mimo-v2.5`，
  但它们**仍可调用**（同一天逐个实测 200），静态表继续保留，只在兜底时出现。
- 文档补了这次「转云端 agent」的实测结论（`docs/internals.md`「2026-11-20 上游变化」+
  `AGENTS.md` 坑表第 20 条）：**没有新客户端**（`latest.yml` 仍 0.9.39）、**没有新端点**
  （`/api/v1/agent/*` 全 404）；随机 503 的 body 是
  `{"error":{"type":"no_provider_error","metadata":{"provider_name":"venus"}}}`，
  是上游可调度实例为 0，不是鉴权；工具调用照常可用（`finish_reason: tool_calls`），
  基础模型也没有 Loomy 人设（它自称讯飞星火），所以没有官方提示词需要剥离。

## 0.1.28 — 2026-11-18

**聊天请求补齐官方客户端的追踪头（挂起 / 首字极慢 / 504 延迟未开始）**

- 逆向官方客户端 0.9.39（`app.asar` 的 `electron/utils/request-headers.js` 与 `electron/llm/llm-completion.js`）：`/chat/completions` **必带** `traceparent`，官方源码注释原文是「缺 traceparent 时会挂死直到超时」
- 现在按官方取值补齐 `traceparent` / `ChatId` / `MsgId` / `TurnId` / `InvokeOrigin` / `X-Loomy-Request-Purpose` / `loomy-version`；`ChatId` 由 magpie 会话 id 派生，同一会话跨轮稳定
- 本插件自己造的 `x-loomy-session` 不再发往上游（官方客户端没有这个头），只用来推导 `ChatId`
- ⚠ 这是**协议对齐**，不会让上游拥塞变快：2026-11-18 同时段实测 `deepseek-v4-flash-1017` 首字 12~144 秒（历史中位数 4~5 秒），而 GLM-5.3-Flash 26 秒、MiniMax-M3 15 秒 —— 503「该模型服务暂时不可用」的直接来源仍是 Loomy 侧 1017 后端容量

## 0.1.27 — 2026-11-15

**今日额度恢复成「N / M 积分」；DeepSeek 菜单只留固定快照**

- **DeepSeek 只给 dated 的 `deepseek-v4-flash-1017`**：静态兜底表与实时目录都不再提供未固定的裸名 `DeepSeek-V4.1-Flash` —— 裸名不写快照日期，不能用来承诺固定版本；现在菜单里的 DeepSeek 只请求 dated 1017，不再把未固定裸名当作 1017 选项
- **流水几千条的长账也能推出今日上限**：翻流水改成每页 50 条（100 条时上游回的是一份不含当天记录的旧快照，插件永远看不到今天的扣分），并且翻到「早于本业务日的 daily 扣分」就提前收尾，不必翻完 80 多页；卡片与账号列表从「今日上限未知」回到可读的「N / M 积分」占比
- **提前收尾不误判**：只有「已看到本业务日的 daily 扣分」和「本页出现早于本业务日的 daily 扣分」同时成立才认定完整 —— credit 行、永久池、缺日期行、未来日期行都不参与停页判据，避免把昨天的旧快照当成「今日消耗 0」（上限被当成余额、金额归零，还会被写回一整天），也避免少算今天的花费
- **翻满 6 页仍拿不全就如实标 partial**：继续显示「今日上限未知」，不编一个数出来 —— 宁缺毋谎

## 0.1.26 — 2026-11-08

**带图请求不再整轮 400 失败**

- 实测 8 个对话模型 × 两种图片投递形态：`image_url` data URI 只要落到讯飞自研后端（spark / dashscope）就**整条 400**（`请求有误，请重试；若多次出现请更新应用版本` / `暂不支持该图片格式`），而 `<image_base64>` 文本标记在**全部 8 个模型**上都 200
- 预改写判据从「只有 deepseek 系」改为**只认实测吃不下的那一批**：minimax / qwen-3.8-max / qwen3.8-flash / kimi / spark- / auto（大小写不敏感，`group/` 前缀也算）；**deepseek 移出清单**（实测它接受 `image_url`，同图 `prompt_tokens` 219 对标记形态的 102，且把图文本化正是把 token 放大到撞爆上下文的原因），GLM 与 mimo 同样保留原生视觉
- **兜底**：模型名没命中判据、却仍因图片格式回 400 时，把同一个 body 转成标记形态**本地重发一次**（只一次，重发也失败就返回第二次的结果）；重发后的响应带排障头 `x-loomy-image-retry: 1`
- 重发判据**锚定上游错误信封的 `error.message` 开头**，并拒绝「body 里本来就含这句文案」（用户贴报错截图/日志时会出现这种回声）与「已经含 `<image_base64>`」两种情形 —— 否则一个无关的 400 就会把大请求重发一遍、白烧一次额度
- 超大请求上那条**通用** `请求有误，请重试` 400（请求体 > 200 万字符时）也接进 too-long 通道，改写成 magpie 认得的「上下文超出长度限制」，让 agent 压缩上下文而不是整轮失败
- 长对话里开了图片的那一轮不再因为后端漂移就整个失败，用户直接看到回答

## 0.1.25 — 2026-11-05

**图标换成 Loomy 官方 logo（插件卡片 + 供应商两处都换）**

- 来源：Loomy 官网 `https://loomy.xunfei.cn/` 的 `<link rel="icon" href="/icon.png" sizes="1024x1024">`，1024×1024 原图。
- 之前用的是讯飞开放平台的 `ex` 字标（`magpie.icon`）和客户端 `app.ico` 的 256 档（`src/icon.mjs`），两个都不是 Loomy 自己的形象。
- 按原图的薄荷绿 `#72E3AD` 把透明四角填成方形，加 28% 圆角（对齐 magpie `.pm-logo` 的 10/36），缩到 256（供应商）/ 128（卡片）。
- `index.mjs` 的 `auth.icon` 与 `package.json` 的 `magpie.icon` 现在指向同一张官方图。

## 0.1.24 — 2026-11-05

**图标提亮，深色主题下不再发黑**

讯飞官方 favicon 是 `(13,53,82)` 的深蓝，放在 magpie 深色主题的 `--pill` 灰底上几乎看不见（0.1.23 截图里只剩一个影子）。现在把深蓝提到 `#60a5fa`（同色相、提亮），裁掉透明边后等比撑满 96×96，其余不变。
## 0.1.23 — 2026-11-05

**卡片图标内嵌官方图；`magpie.summary` 补上（按语言的对象）**

- 图标原来是指向 `raw.githubusercontent.com` 的 URL，大陆网络下拉不到、卡片经常空着；
  现改官方 60×60 图等比放到 128×128 透明画布内嵌为 data URI（3.7 KB），不依赖网络。
- `magpie.summary` 新增 `{"zh": …, "en": …}`（151 B / 153 B，上限 300）。yetone/magpie#394
  的 `ownSummary` 读 `map[string]string`，之前没有这个字段，卡片上没有任何一句话。


## 0.1.22 — 2026-11-04

**出站 UA 全部换成官方客户端 UA（同步脚手架 0.3.10 的坑表第 38 条）**

- 上游网关按 `<product>/<version>` 形态识别「第三方客户端」，命中即回
  `403 {"error_code":"TM.00000001","error_msg":"网络繁忙，请稍后重试"}`；而 magpie 给插件宿主
  的 UA 固定是 `magpie/<version>`，插件不显式覆盖就原样透传，同样命中
- 本仓库所有打上游的出站点改为显式带**官方客户端** UA；不再出现 `<包名>/<版本号>`、
  `node`、`Bun/…` 或截断的 Mozilla
- 新增 `scripts/check-ua.mjs`（`npm run check:ua`，0 = 合规）、`AGENTS.md` 坑表第 17 条、
  `CHECKLIST.md` 的 UA 勾选项

**错误出口对齐 ERROR-CODES.md（CI「供应商插件规定」判的两条 R2 / R8）**

- 本地额度闸那记 429 的 `code` 从自造的 `insufficient_points` 改成词表里的
  `rate_limited`（429 · 可退避 · 换号有救），错误体补 `status: 429`。词表外的码宿主不认识，
  等于既不退避也不换号
- 请求**没拿到响应**时不再一律 502：20 秒超时 → `504 upstream_timeout`，断连/拒连/DNS →
  `503 upstream_unavailable`。502 表示「上游给了明确的错误体（业务错误）」，落在这里
  宿主会既不退避也不换号，把一个「重试就好」的错误直接摔给用户
- 词表收敛到 `src/constants.mjs` 的 `ERROR_CODES`，新增 `tests/error-codes.test.mjs`
  锁住 R2 / R8 / R9（76 条测试全过）

## 0.1.21 — 2026-10-31

- **显示名迁移到 `magpie.name`**：`package.json` 的 `name` 改回 ASCII slug `magpie-plugin-loomy-auth`（bun 依赖键，避免 `plugin update` 报 `unrecognised dependency format`）；卡片标题由 `magpie.name: "讯飞 Loomy"` 提供（magpie 0.1.2404 的 `magpie.name` 修复）
- provider 名保持 `讯飞 Loomy`；`registry-entry.json` 的 `name` 同步，`package` 仍是 npm 包名
## 0.1.20 — 2026-10-31

- **卡片显示名改为「讯飞 Loomy」**：按新约定写成 `<中文> <English>`，英文部分照厂商官方写法 `Loomy`；provider 的 `name` 同步改，市场条目的 `name` 也同步。官方站点（https://loomy.xunfei.cn/）的标题与 description 只写「Loomy」，中文部分是厂商名「讯飞」，没有独立中文产品名
- **npm 包名仍是 `magpie-plugin-loomy-auth`**：`publish:npm` 在发布瞬间注入，仓库里的 `name` 只负责显示

## 0.1.19 — 2026-10-30

- **「内容太长了」不再整轮失败**：上游回 `400 内容太长了，请精简输入或开启新对话`，而 magpie 的 `tooLongRe` 中文只认 `上下文(长度)?(超|过长)` 与 `超(过|出)…上下文` —— 一个「上下文」都没有，于是被当普通错误冻结账号、组里其它成员一次没被问、整轮会话直接失败。现在在 `chatFetch` 里把这句话改写成 `上下文超出长度限制`，其余字段与状态码原样，magpie 据此判定「该压缩上下文」而不是失败
- **`npm test` 在 Node 24 上跑不起来**：`node --test tests/` 会把目录当模块路径解析 ⇒ `MODULE_NOT_FOUND`。改成 `node --test tests/*.test.mjs`（68 条全过）

## 0.1.18 — 2026-10-28

- **修正文档里的错误说法**：AGENTS 与 CHECKLIST 都写着「本仓库没有 .github/workflows ⇒ Release 手工建」，实际本仓库**有** `release.yml` —— 推 tag 后 workflow 自动建 Release。上一版发布时 `release.mjs` 打出「交给 release.yml」才暴露出来

## 0.1.17 — 2026-10-28

- **AGENTS 新增「零、magpie 升级时：只看稳定版」** —— magpie 有「更新渠道：每个版本 / 稳定版」，用户默认跑稳定版。两渠道实测差 **400 多个版本**（每版本 0.1.1763 / 稳定版 0.1.1327），但插件相关的契约字段**一条不差** ⇒ 追每版本几乎全是白跑。判断依据只有一条：**稳定版版本号变了**才需要重新同步

## 0.1.16 — 2026-10-28

- **新增 `AGENTS.md`** —— 给 AI 执行者的入口：按「你在哪一步」给阅读顺序，外加本仓库 15 条会静默出错的坑（症状 → 判据 → 出处）。核心那条就是本插件存在的理由：`usage` 不上报 `used` 会让**被用空的号以「满额」排队首**
- **新增 `CHECKLIST.md`** —— A 表 13 项代码交付前（含 usage 三态、签到 outcome 六值、热路径端点、刷新节流），B 表发版前七步
- [README](./README.md) —— 顶部加指路三行；发布是七步，`git push` 只是第 4 步
- [CHANGELOG](./CHANGELOG.md) 与 `publish-npm.mjs` 里的脚手架链接从旧名 `magpie-plugin-template` 改为 `magpie-plugin-scaffold`
- `package.json` 的 `files` 补上这两份，否则 npm 包里没有它们

## 0.1.15 — 2026-10-27

- **插件不再写 magpie 自己的缓存** —— 删掉 `src/self-register.mjs` 与 index 里的调用：`~/.cache/magpie/plugin-market.json` 属于 magpie，每次加载都去改它等于把 registry 条目盖掉
- **卡片标题与文案改由 registry 条目承担** —— 提交到 `magpie-community/plugins` 的条目是唯一受支持的做法
- 其余行为（登录、模型、积分、签到）**一行未动**，凭据形状不变，不用重新登录

## 0.1.14 — 2026-10-26

首次留档。0.1.5–0.1.13 是同一天的连续迭代，没有分开记 —— 下面这些是这个插件**现在**
给用户的东西：

- **两种积分池分开上报** —— 今日池参与路由，永久池只显示不参与；空号不会再以「满额」的姿态排在队首
- **签到一次做完三件事** —— 刷新今日额度、领 10,000 新手任务积分、兑换邀请码，全部幂等
- **免费模型按厂商口径判定** —— 不靠「倍率是 0」猜
- **邀请码只判断「这个号是否已被邀请过」** —— 不做多余判断
- **256px 图标** —— 卡片上不再是糊的
- **README 重写** —— 开头给数字、功能一条一行、安装放最后、参考源逐条列出
- **新增 `CHANGELOG.md`**，并让推 tag 自动生成 GitHub Release
- **仓库里的 `name` 改成 `Loomy`** —— 卡片标题就是包名（`plugins/package.json` 的依赖键由包内 `name` 决定），改这里才永久生效：`add` / `update` 不会再把它重置回 `magpie-plugin-loomy-auth`
- **新增 `publish-npm.mjs`** —— npm 上的包名仍是 `magpie-plugin-loomy-auth`（registry 不接受含大写的新包名）；发布改用 `npm run publish:npm`，别再裸跑 `npm publish`

## 更早

未留档 —— `git log --oneline` 是唯一的记录。
