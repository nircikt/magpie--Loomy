# CHECKLIST —— 两张表，两个交付门

> 给 `magpie-plugin-loomy-auth`。契约自检已内置在本仓库：`node --test tests/*.test.mjs`
> 覆盖 export 形状 / 模型契约 / 白名单 / 脱敏 / 凭据；`node scripts/check-ua.mjs .`
> 查 UA。下面这些自动检查查不到，但漏了照样出事，而且通常**不报错**。
>
> 逐条勾，勾不上就是还没好。

---

## A 表 · 代码交付前

```
□ 1. usage 上报了 used（不是只画进度条）
      判据：被用空的号**不会**排到队首（magpie 归一化时 used 缺失 = 0 = 满额）
      出处：internals 这个插件修的是什么

□ 2. 今日池参与路由，永久池 aside
      判据：今日池有 used/amount/limit/resetsAt；永久池 aside: true 只给 display
      出处：同上

□ 3. 两池皆空时合成了 used:100 的参与路由窗口
      判据：空号沉底，不是以 0% 排第一
      出处：同上

□ 4. 上限未知时降级而不是谎报
      判据：aside + used: 0 + 文案「今日上限未知」
      出处：同上

□ 5. 签到 outcome 在契约六值里
      判据：claimed / done / ineligible / inactive / captcha / failed —— 没有 "success"
      出处：internals 同上

□ 6. 个人热路径用 /points/balance；团队模式用 identity + team-points/balance
      判据：只读、按账号缓存；团队模式不查个人账本，也不把个人余额当团队额度
      出处：internals 协议要点

□ 7. first-login 的「今天已领」判据是 done
      判据：alreadyProcessed 时显示「今天已领」，不是「刚领到」
      出处：internals 协议要点

□ 8. 不伪造续期：Loomy 无刷新端点、session 无服务端 TTL
      判据：两条登录成功项 expires: 0，不声明 auth.refresh / refreshLead；
            真实失效由上游 020002/100002 → signIn:"expired" 标记；
            node --test tests/auth-expiry.test.mjs 全绿
      出处：internals §5.1 · CHANGELOG 0.5.4

□ 9. 只读当前账号作用域
      判据：getAuth() 拿不到别的账号（inScope 隔离）
      出处：internals 协议要点

□ 10. 没有写 magpie 的市场缓存
      判据：src 里搜不到 plugin-market.json
      出处：internals 从本地 tgz 安装

□ 11. registry-entry.json 的 package 与 **npm 包名**一字不差
      判据：package 是 magpie-plugin-loomy-auth；name 是显示名「讯飞 Loomy」
      出处：同上

□ 12. node tests/semantics.test.mjs 全绿
      判据：usage 与 outcome 的语义锁没被破坏

□ 13. node --test tests/*.test.mjs 退出码 = 0（契约/形状/安全断言已内置，不再依赖外部脚手架）
       判据：全部用例绿；其中 security.test.mjs / audit-fixes.test.mjs / mount.test.mjs
             是 manifest/白名单/脱敏/导出形状的自动断言层

□ 14. 出站 User-Agent 是官方客户端 UA，不是我们自己的产品名
      判据：node scripts/check-ua.mjs . 退出码 = 0；
            插件里搜不到 `magpie/…` / `magpie-xxx/<ver>` / `"node"` / `Bun/…` /
            截断的 Mozilla（缺 `(KHTML, like Gecko) Chrome/… Safari/537.36`）；
            官方是网页的是完整 Chrome UA，有 App / CLI 客户端的是那个客户端的 UA；
            loader 的 `fetch` 包装里 `"user-agent"` 在跳过名单内、由插件补官方值
      出处：模板坑表第 38 条 · scripts/check-ua.mjs

□ 15. 团队共享池与成员每日限额分开显示，任一耗尽均正确参与路由
      判据：node --test tests/team-usage.test.mjs 全绿；共享池没有虚构的每日重置或比例，团队上限不覆盖个人签到凭据

□ 16. 个人 / 团队身份切换按账号生效
      判据：node --test tests/team-mode.test.mjs 全绿；不声明全局 team_mode 开关；
            支持 cardActions 的宿主在 usage.actions 上显示账号级动作；
            auth.action 在当前账号 getAuth 作用域内 POST current-team 并验证，切换后清 identity/usage 缓存

□ 17. 上游 429 / 5xx 分档正确，且热路径不发请求
      判据：node --test tests/rate-limit.test.mjs 全绿 ——
            忙 → 退避重试（仍忙 503）、没钱 → 429 + Retry-After、认不出的 429 原样透传；
            loader 的 fetch 只调 hotUsage()（零请求）；连接层失败落 503/504 不落 502
      出处：internals §9 · src/resilience.mjs

□ 18. 部分失败必须报 failed
      判据：新手任务/邀请码任一步失败 → outcome: failed，已到手明细保留；
            不再因为 ① first-login 成功就报 done/claimed（AL16）
      出处：index.mjs runCheckin

□ 19. provider-only：不暴露 tool 钩子或本地工具桥
      判据：`plugin.tool === undefined`；`src/` 里没有 file/shell/github bridge 模块；
            `rg "local_file_root|local_file_max_bytes|file_read|file_write|file_patch|file_list|shell_exec|open_url|github_(read|write|push)|tool\s*:" index.mjs src/` 为空
      出处：magpie-plugin skill §1 / BA11
```

---

## B 表 · 发版前（七步，一步不能少）

> ⚠ **`git push` 只是第 4 步。**

```
□ 第 0 步 · 写 CHANGELOG（一条一行）
□ 第 1 步 · bump version
      判据：package.json 的 version 变了（同版本重打命中 bun 缓存）
□ 第 2 步 · npm pack --dry-run
      判据：清单里有 README.md / CHANGELOG.md / docs / AGENTS.md / CHECKLIST.md
□ 第 3 步 · 提交并推功能分支（不是 main）
□ 第 4 步 · PR 的 rules 全绿后合并（禁止直接推 main）
□ 第 5 步 · npm run publish:npm
      判据：npm view magpie-plugin-loomy-auth version 等于当前 package.json 的 version
□ 第 6 步 · tag + Release
      命令：git tag v<version> && git push origin v<version>
      本仓库**有** .github/workflows/release.yml ⇒ 推 tag 后 workflow 自动建，不用手工 POST
      判据：约 1 分钟后 GET /releases/tags/v<version> 为 200
□ 第 7 步 · 四条验证
      ① npm view magpie-plugin-loomy-auth version
      ② 下载 dist.tarball 解包看内容（不只看版本号）
      ③ magpie plugin list
      ④ GET /releases/tags/v<version>  → 200 且 draft=false
```
