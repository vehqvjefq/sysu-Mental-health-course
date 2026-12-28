# SYSU LMS Auto · Windows 桌面版

把原有的 `sysu-lms-auto-next.user.js` 自动连播脚本装入一个单文件 exe。用户不用安装 Tampermonkey，也不用自己导入脚本、复制代码或配置浏览器。

- **下载**：到 [GitHub Releases](https://github.com/JChan20071206/sysu-Mental-health-course/releases/latest) 下载 `SYSU-LMS-Auto.exe`（约 83 MB，Windows x64，Node 22 SEA 单文件）。
- **本地构建产物**：`desktop/release/SYSU-LMS-Auto.exe`（由 `npm run build` 生成，不提交进 Git）。
- **内嵌脚本**：`sysu-lms-auto-next.user.js` v7.1.1（保留原脚本的播放/进度判定/跳集逻辑；只增加登录页保护和桌面状态桥接）

## 用户怎么用

1. 在 Windows 上双击 **SYSU-LMS-Auto.exe**，不需要安装 Node，也不需要管理员权限。
2. 出现深绿色的 **SYSU LMS Auto 控制台**，点击绿色的 **登录并开始**。
3. 程序会打开一个**专用 Edge 窗口**（独立的配置目录，不读取你日常 Edge 的标签页/登录态）。如果尚未登录，会显示中山大学统一身份认证；请在这个窗口里**手动输入账号密码或扫码登录**。程序不会索要、读取或保存你的密码。
4. 登录完成后不用做任何操作：程序会自动回到 LMS 并打开课程，原脚本接管视频播放和连播。首次使用请勿关闭控制台或程序。
5. 播放期间可以在控制台看到当前集、进度与日志。任务全部完成后会显示 **这一轮，全部完成**。需要停止时点控制台右下角的 **退出程序**。

> 如果 Windows SmartScreen 提示“已保护你的电脑”，这是因为新 exe 没有代码签名：点 **更多信息 → 仍要运行**。

### 首次启动可能遇到的情况

- **Edge 弹出“欢迎/登录”引导**：可以直接关掉引导，只要地址栏是 `lms.sysu.edu.cn` 或统一身份认证页面即可。专用配置目录第一次启动时可能短暂显示空白/引导页。
- **提示“自动脚本未在课程页面中运行”**：可能是网络慢或页面正在跳转，先等几秒；仍不恢复就按控制台提示重试，或退出后重开程序。持续失败请把 `logs\app.log` 发给维护者。
- **视频没有自动播放**：极少数机器会受 Edge 自动播放策略影响；在专用 Edge 窗口里手动点一次视频播放即可，随后脚本会继续接管。你手动暂停后，脚本不会强行抢回。
- **登录过期**：重新点 **登录并开始**，在专用 Edge 里再次登录即可。
- **我的账号已经全部刷完/很多集已完成**：会看到脚本很快地逐集跳过已完成的视频（页面原本已到 100%），这是原脚本“达标即跳下一集”的正常行为，不是跳过未完成视频。进度全部完成后会显示“这一轮，全部完成”。

## 它实际做了什么

```
双击 exe
  └─ 单实例控制台（本地 127.0.0.1 随机端口 + 随机令牌）
       └─ 点“登录并开始” → 启动专用 Edge（随机 CDP 端口，独立 user-data-dir）
            ├─ 访客/未登录：识别真实登录页 → 打开统一身份认证（密码框、扫码）
            ├─ 用户手动登录成功 → 自动回到 LMS 课程页
            └─ CDP Page.addScriptToEvaluateOnNewDocument 注入内嵌原脚本
                 ├─ 原脚本读取 LMS 页面“播放进度”并控制 video
                 ├─ 达标后原脚本 location.href 到下一集（或 postMessage 给顶层）
                 └─ 控制台/CDP 只读快照、落盘进度、记录日志
```

- 不是把网页套壳成假浏览器：实际渲染、视频解码和登录仍由微软 Edge 完成。
- 不是把 `@grant none` 的原脚本原封不动在页面加载前硬跑：只在 `@match` 同源且**课程路径**的页面、DOM 就绪后注入，避免让未登录的访客页被原脚本误判为“无视频 → 15 秒后跳下一集”。
- 控制台与 Edge 调试端口只绑定 `127.0.0.1`，控制台接口需要随机令牌；桌面版本身不向任何服务器上传数据。
- 原脚本的进度读取、轮播、暂停、30 分钟保护和安全跳转逻辑保持不变；只添加了登录保护与只读状态桥（`window.__SYSU_LMS_AUTO__.snapshot()`）。

## 数据保存在哪里

全部在 `%LOCALAPPDATA%\SYSU-LMS-Auto\`（不会写入 Program Files）：

| 路径 | 内容 |
|---|---|
| `config.json` | 首次启动自动生成的可编辑配置（范围、跳过 ID、edgePath 等） |
| `progress.json` | 上一次保存的课程进度（用于控制台展示/继续） |
| `runtime.json` | 单实例运行状态、控制台本地 URL（含访问令牌；仅在程序运行时有效） |
| `logs\app.log` | 运行日志，排障时看它 |
| `edge-profile\` | 专用 Edge 的用户数据，可能含登录 Cookie；不碰日常 Edge |
| `dashboard-profile\` | 控制台自身的浏览器窗口配置 |

- 程序退出/重开：进度和配置保留；登录 Cookie 也存在专用配置目录里，但学校的统一身份认证会话可能过期或只对本次浏览器会话有效——实测重启后可能需要再手动登录一次，按同样步骤操作即可（不是故障）。若退出不干净，程序下一次启动会清理专用 Edge 的崩溃锁/旧进程。
- 想换账号：退出程序后删除 `%LOCALAPPDATA%\SYSU-LMS-Auto\edge-profile\` 再启动（该目录确定只属于本程序；删除前请关闭程序）。
- 不要把 `edge-profile` 或 `runtime.json` 发给别人。

## 配置（进阶）

默认范围已经适配当前课程：`2144919–2144985`，跳过 `2144930 / 2144944 / 2144966`，共 **64 集**。一般不需要改。

需要改时，先退出程序，编辑 `%LOCALAPPDATA%\SYSU-LMS-Auto\config.json`，保存后再启动。首次生成的字段：

```json
{
  "startId": 2144919,
  "endId": 2144985,
  "skipIds": [2144930, 2144944, 2144966],
  "edgePath": "",
  "mute": false
}
```

高级可选字段（与脚本默认值相同，可加进 config.json）：`base`（视频链接前缀，必须 http/https）、`tail`（默认 `&forceview=1`）、`jumpDelay`（默认 3000 ms）、`maxMin`（默认 30 分钟）、`noVideoWait`（默认 15000 ms）、`allowedOrigins`（允许注入的来源列表）。非法值会回退默认并在日志/控制台警告。`edgePath` 留空会自动寻找已安装的 Edge；便携版 Edge 可填它的 `msedge.exe` 全路径。

**集数范围、跳过列表、`base` 或 `tail` 变化后，旧 `progress.json` 不会串到新范围。**

## 常见问题

- **没装 Edge 怎么办？** 本版依赖系统现有的 Microsoft Edge（Win10/11 自带）。找不到时可在配置里写 `edgePath`，并确认 Edge 版本能显示 `127.0.0.1` 页面。Chrome 未作为正式支持目标。
- **为什么打开的是 Edge 而不是普通浏览器窗口？** 只有专用 Edge 配置目录才能做到不干扰日常浏览，并通过 CDP 稳定注入内嵌脚本；你仍然看到正常网页，可以正常登录。
- **点“登录并开始”后无反应？** 看控制台的错误条与 `logs\app.log`；确认没有另一个 SYSU-LMS-Auto 在运行（程序故意单实例）。若上次崩溃留下锁，重开程序会自动清理陈旧锁。
- **关掉控制台窗口会退出吗？** 不会自动算退出；程序仍在后台轮询/播放。重新双击 exe 会唤回控制台。要彻底退出请点 **退出程序**。
- **单集超过 30 分钟还没到 100%？** 原脚本会暂停并提示，不会无限循环；补到 100% 后继续，或在页面右下角脚本面板点 **强制下一集**。
- **播放器在跨域 iframe 里？** 原脚本的限制仍在：只能依据页面进度判定，无法直接控制视频。可先手动点播放。
- **会伪造观看进度吗？** 不会。仍然 1 倍速正常看，只有原脚本的“播完自动下一集”自动化；不修改观看数据。请遵守学校课程要求。

## 从源码构建

要求：Windows x64、Node.js 22（当前工具链使用 22.23.4）、已安装 Microsoft Edge。在 `desktop` 目录执行：

```powershell
npm ci
npm run build

# 输出：desktop\release\SYSU-LMS-Auto.exe
```

构建流程（`desktop\tools\build.js`）：

1. 读取根目录的 `sysu-lms-auto-next.user.js` 和 `src\dashboard.html`，生成 `src\generated.js`。
2. `esbuild` 打包 `src\bootstrap.js` → `build\app.cjs`。
3. Node 22 官方 SEA 生成 blob；复制官方 `node.exe`，用 `rcedit` 写图标/版本信息，用 `postject` 注入 SEA blob。
4. 改 PE subsystem 为 GUI(2)，双击不出现黑色控制台窗口。没有用 Electron/WebView2，因此不需要额外运行时安装包。

修改脚本逻辑：改根目录 `sysu-lms-auto-next.user.js`（或控制台 `src\dashboard.html`）→ **必须重新 build**，exe 不会自动更新。桌面专属外壳在 `src\app.js`、`src\edge.js`、`src\cdp.js`、`src\server.js`、`src\main.js`、`src\inject.js`、`src\config.js`。

## 自动化测试与证据

测试仅使用本机回环 `127.0.0.1` 的模拟 LMS 和真实 Edge；不会访问真实学校账号，也不会提交任何真实课程进度。在 `desktop` 目录执行：

```powershell
npm test                # 12 个单元测试
npm run test:e2e        # 真实 Edge 模拟站端到端（约 1 分钟）
npm run test:packaged   # 对 release\SYSU-LMS-Auto.exe 做完整端到端（约 40 秒）
```

测试报告与截图会生成在 `desktop\test-artifacts\`（本地证据，不提交到 Git）。本次 1.0.0 发布验收的实测结果：

- **最终验收（2026-12-28 16:25–16:27）**：`final-regression.log` 14/14 通过（12 个单元 + 2 个真实 Edge 回归）；`final-packaged.log` 1/1 通过（重建后的最终 exe，40.9 秒，`PACKAGED E2E OK`，访问 `[101,102,104,105,106]`，阶段含 `idle → loading → login → waiting → playing → complete`，退出码 0）。
- `01-idle-dashboard.png`、`02-login-window.png`、`03-playing.png`、`04-complete.png`：标准模拟流程。
- `pkg-01-idle-dashboard.png`、`pkg-02-login-window.png`、`pkg-03-playing.png`、`pkg-04-complete.png`：打包后 exe 的标准回归。
- `e2e-result.json`、`guest-flow-result.json`、`pkg-e2e-result.json`：结构化断言/访问顺序结果；失败时会留下 `guest-flow-failure*.txt/json`。

### 验证边界

- **已自动验证**：点击登录后由真实 Edge 弹出专用窗口；在模拟登录页手动级填表提交后回 LMS 首页/课程页；自动进入下一集或自动连播到底；完成后状态；脚本只注入允许的课程路径；单实例、退出清理等。
- **已实机验证**：在真实 `lms.sysu.edu.cn` 上验证了未登录访客页识别、跳转到真实统一身份认证、手动登录成功、自动返回 LMS 课程页、内嵌脚本在真实页运行；旧版运行期间完整遍历 64 集到“全部完成”（结果存 `real-site-result.json`）。**最终修复版 exe** 也再次实机走通“访客页 → 统一身份认证 → 登录成功 → 返回课程 → 完成”（结果存 `real-site-final-login-state.json`），会话日志中无“自动脚本未在课程页面中运行”误报。由于测试账号的课程已全部完成（页面真实显示 100%），实机验证的是“已达标集会被原脚本快速跳过”，**没有用真实账号验证未完成视频的完整观看过程**；这条路径由保留的原脚本逻辑和本地模拟视频端到端覆盖。
- 只能保证当前账号/当前课程页面结构；学校页面大改后需更新原脚本并重新 build。
