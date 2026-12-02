# dsh-workbuddy-checkin

[DeepSeek Harness](https://github.com/deepseek-ai) 插件：每天自动完成 **WorkBuddy 客户端签到**，领取当日 100 积分。

不用再记得打开客户端点「签到」。插件到点自动调用签到接口；左侧栏「签 每日签到」面板里能看到今日状态、连签天数、积分和最近记录，漏签了也能一键补上。

> 本插件使用你自己已登录的 WorkBuddy 账号，调用官方客户端使用的同一批接口。请自行遵守 WorkBuddy 的服务条款，风险自负。

## 功能

| 能力 | 说明 |
|---|---|
| 每天定时签到 | 默认本地时间 `09:05`，可配置 |
| 启动补签 | DSH 启动后若今天还没签，立即补上——9 点没开电脑也不会漏 |
| 失败重试 | 网络/服务端异常 20 分钟后重试，最多 3 次，仍失败则等第二天 |
| 多账号 | 登录态目录里有几个账号就签几个 |
| 可视化面板 | 今日状态、连签天数、今日/累计积分、最近 7 天、最近 30 条记录、手动「立即签到」 |
| 幂等安全 | 已签到再调用只会返回 `10001 今天已签到`，不会重复领取或报错 |

## 原理

WorkBuddy 客户端的签到其实就是两次普通 HTTP 调用：

| 步骤 | 接口 |
|---|---|
| 查今日状态 | `POST {base}/v2/billing/meter/checkin-activity-status` |
| 领取 100 积分 | `POST {base}/v2/billing/meter/daily-checkin` |

请求头只需要 `Authorization: Bearer <accessToken>`、`X-User-Id: <uid>` 和 JSON 头。客户端会额外带 Turing 风控头（`X-Device-Token`），实测这两支接口不强制要求它。

登录态复用本机 [workbuddy-free](https://github.com/linguo2625469/workbuddy2api-panel) 网关保存的 `auths/*.json`（默认 `~/Documents/workbuddy-gateway/auths`）。插件**只读**这些文件，不修改客户端、不启动客户端；网关转发请求时会把 token 续期写回，插件下次运行自动用新 token。

## 快速自检

不想装 DSH 也可以先用脚本验证登录态和接口是否通（只读，不改任何文件）：

```bash
node scripts/smoke.mjs           # 只查今日状态
node scripts/smoke.mjs --claim   # 查状态 + 签到（已签会返回 10001，安全）
```

输出示例：

```
auth dir : C:\Users\you\Documents\workbuddy-gateway\auths
base     : https://www.workbuddy.cn
mode     : 只查状态

账号 you (ddbe7bff…)  登录态到期：2026/12/28 22:00:00
  今日：已签到  连签 10 天  今日 +100  累计 1000

完成
```

## 安装

插件是标准的 DSH profile 插件（host half 走 Cordis，浏览器 half 走 `window.__ModuleLoader__`），安装分三步：

1. 把仓库放到本地任意目录，例如 `~/Documents/dsh-plugins/dsh-workbuddy-checkin`。
2. 编辑 profile（默认 `~/.dsh/profiles/desktop/package.json`），加入依赖和 bundle：

   ```jsonc
   {
     "dependencies": {
       "dsh-workbuddy-checkin": "link:C:/Users/you/Documents/dsh-plugins/dsh-workbuddy-checkin"
     },
     "dsh": {
       "profile": {
         "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-workbuddy-checkin"]
       }
     }
   }
   ```

3. 在 profile 的 `node_modules` 里建链接，然后**重启 DSH**：

   ```powershell
   New-Item -ItemType Junction `
     -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-workbuddy-checkin" `
     -Target "C:\Users\you\Documents\dsh-plugins\dsh-workbuddy-checkin"
   ```

   卸载时删掉 profile 里的依赖项、`bundles` 条目和这个链接即可。

## 配置

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `WORKBUDDY_AUTH_DIR` | `~/Documents/workbuddy-gateway/auths` | 登录态目录 |
| `WORKBUDDY_BASE` | `https://www.workbuddy.cn` | 接口域名 |
| `WB_CHECKIN_TIME` | `09:05` | 每天自动签到时间（本地时区） |
| `WB_CHECKIN_RETRY_MINUTES` | `20` | 失败重试间隔 |
| `WB_CHECKIN_MAX_RETRIES` | `3` | 单日最多重试次数 |
| `WB_CHECKIN_CATCH_UP` | `1` | 设为 `0` 关闭启动补签 |
| `DSH_WB_CHECKIN_PORT` | `7865` | 面板端口 |
| `DSH_HOME` | `~/.dsh` | 状态/日志目录的父目录 |

运行时数据：

```
~/.dsh/workbuddy-checkin/state.json   最近运行结果 + 历史
~/.dsh/workbuddy-checkin/checkin.log  运行日志
```

## 面板与入口

- 左侧栏底部「签 每日签到」→ 在右侧栏 Browser 标签打开面板
- 固定地址 <http://127.0.0.1:7865/>（端口被占用时自动每 30 秒重试）
- 同一份内容也挂在 DSH webServer 的 `/x-wb-checkin/` 下，Web GUI 也能访问

## 实际跑了一周多的记录

插件从 2026-11-23 起在本机连续运行，期间多次在「定时撞上网络抖动」时靠重试或启动补签救回来：

```
11-25 09:05  claimed  +100  (连签 4 → 5)
11-26 09:05  error    网络错误：fetch failed
11-26 12:51  claimed  +100  (手动补签)
11-27 09:05  claimed  +100
11-28 09:05  error    网络错误：fetch failed
11-28 11:47  already  今日 +100（启动补签时已由网关签过）
11-29 09:05  claimed  +100
11-30 09:05  claimed  +100
12-02 09:05  claimed  +100  (连签 10 天)
```

## 已知限制

- 当天 DSH 至少要启动过一次，否则没有进程可以执行（可让 DSH 开机自启来兜底）。
- 登录态约 30 天过期，需要打开一次 WorkBuddy 客户端或网关续期；面板会提前 5 天提示。
- 面板只监听 `127.0.0.1` 且无鉴权，不要把 7865 端口暴露到公网。

## 目录结构

```
package.json          dsh.bundle.patch + dsh.client.platform=web
cordis.patch.yml      insert: { id: workbuddy-checkin, name: dsh-workbuddy-checkin }
lib/workbuddy.js      纯逻辑：读登录态、查状态、签到（无 DSH 依赖，可单独跑）
lib/index.js          host half：调度、状态落盘、面板 HTTP 路由
lib/client.js         浏览器 half：注册 sidebar.footer.action 入口
lib/page.html         面板页（无外部依赖，跟随系统深浅色）
scripts/smoke.mjs     不带 DSH 的冒烟测试
```

## License

MIT
