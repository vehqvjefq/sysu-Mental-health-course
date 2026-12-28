# SYSU LMS Auto · macOS 版

本项目基于 [JChan20071206/sysu-Mental-health-course](https://github.com/JChan20071206/sysu-Mental-health-course) 的 [fe0406f](https://github.com/JChan20071206/sysu-Mental-health-course/commit/fe0406f53d40d57df67bb13fac1cc4ad6a7df2a2) 修改，为 **Apple 芯片 Mac** 增加 macOS 桌面应用支持。感谢原作者提供连播脚本和桌面控制台。Windows 用户请使用[原项目的发布版本](https://github.com/JChan20071206/sysu-Mental-health-course/releases)。

## macOS 适配

- 新增原生启动器和 .app 打包脚本，应用内置 Node.js。
- 使用 Google Chrome 的独立配置目录打开控制台和课程，保留日常浏览器设置。
- 适配 macOS 的数据目录、提示框、重复启动和专用窗口退出流程。

沿用上游 v7.1.1 脚本，默认 64 集。视频以正常速度播放，结束时若进度不足 100% 会重播，达到 100% 后等待 3 秒切换下一集。跳过预设非视频页，单集超过 30 分钟未完成会暂停。请遵守课程规定，以 LMS 实际记录为准。

## 构建与使用

在 Apple 芯片 Mac 上安装 Google Chrome、Xcode Command Line Tools、Python 3 和官方 Node.js 24 arm64 二进制发行包（保留 bin 同级的 LICENSE）。在仓库根目录执行以下命令，无需 npm install。

```bash
bash macos/build.sh
open "desktop/release/SYSU LMS Auto.app"
```

应用在本地签名，未经 Apple 公证。也可双击构建出的应用，点击「登录并开始」，在专用 Chrome 窗口中手动完成学校统一身份认证。保持电脑唤醒和联网。关闭控制台后可以再次双击应用找回窗口，停止时请点击「退出程序」。

配置、进度、日志和浏览器登录状态保存在 `~/Library/Application Support/SYSU-LMS-Auto/`，请勿分享该目录。可修改 config.json 的 startId、endId、skipIds 和 mute。保留上游字段 edgePath，用于指定 Chrome 可执行文件，默认自动查找。

## 测试

```bash
cd desktop
npm test
```

测试使用本机 Chrome 和模拟 LMS，涵盖登录跳转、连播、进度保存及退出。没有使用真实学校账号验证，Intel Mac 尚未测试。
