# Windows 11 安装与使用指南

本指南面向 Windows 11 x64 内测用户。请仅从可信的项目发布渠道取得适用于 x64 的安装包；内测构建可能尚未提供，请以实际发布情况为准。

## 安装与卸载

运行安装程序，按向导选择安装位置（默认 `%LOCALAPPDATA%\Programs\StudyDesk`，也可自定义）。组件页默认勾选创建桌面和开始菜单快捷方式，可按需取消；完成页可勾选「立即启动 StudyDesk」。通过 Windows「设置 → 应用 → 已安装的应用」卸载，或运行安装目录中的 `Uninstall.exe`；卸载会清理快捷方式，保留用户数据与 Vault。无代码签名的内测包可能触发 Windows SmartScreen：核对来源和文件后，若决定信任该包，在提示中选择“更多信息”，再选择“仍要运行”；如果无法确认来源，请勿运行。首次启动后按提示设置学习资料。

也可以直接解压 `StudyDesk-<版本>-win-x64-portable.zip` 到任意目录，双击其中的 `StudyDesk.exe` 即可使用；便携版不写注册表，不需要安装程序。安装包与便携 ZIP 的 SHA-256 校验值在 `SHA256SUMS-win.txt` 中。发布包自带 Electron 运行时，MCP 也使用应用内 Node，无需在宿主机另装 Node.js。

应用私有数据与 Vault 分开存放：截图、音频、转写等原始素材在应用数据目录，Vault 保存整理后的笔记及附件。默认 Vault 位于用户主目录下的 `StudyDeskNotes`；可以在设置中选择其他位置。卸载应用不应删除 Vault；卸载前请自行备份 Vault 和需要保留的应用数据，不要将两者混同。

## 自行构建 Windows x64 包

在安装 Node.js 24 与 `npm ci` 之后，可运行 `npm run package:win`。它会编译主进程与界面、生成图标并打包，产物位于 `dist-app\win-x64\`：便携目录与 `StudyDesk-<版本>-win-x64-portable.zip` 总会生成；若系统已安装 NSIS（`makensis`），还会生成 `StudyDesk-Setup-<版本>-x64.exe` 和 `SHA256SUMS-win.txt`。CI 中可先执行 `npm run build`，再执行 `node scripts/package-win.mjs --skip-build`。仓库的 `Build Windows x64` workflow 支持手动触发与 `v*` tag，并上传这些产物。

## 语音与 OCR

离线语音转写需要自行安装兼容的 `whisper-cli.exe` 和 whisper.cpp 模型，并在应用设置中配置路径；也可在设置中使用 OpenAI 兼容的语音转写 API。云服务会接收提交的音频，请先了解其隐私和费用政策。

部分音视频转换功能还需要自行安装 FFmpeg 并让程序找到 `ffmpeg.exe` 和 `ffprobe.exe`。它是可选的；StudyDesk 安装包不附带 FFmpeg（包括 GPLv3 构建）。Windows 首版未内置本机 OCR；高级用户可通过 `STUDYDESK_OCR_BIN` 指定兼容的外部 OCR CLI，或让 Agent 直接看图核证。

## MCP：无需安装宿主 Node.js

先启动 StudyDesk。打包版使用应用内 Electron 运行 MCP，无需另行安装 Node.js。在支持 `mcpServers` 的客户端配置中，填写安装目录下的可执行文件和实际包内 `scripts/mcp.mjs` 的绝对路径，并设置 `ELECTRON_RUN_AS_NODE`。下面仅为路径格式示例，请将 `安装目录` 换成实际路径（JSON 的反斜杠须写两次）：

```json
{
  "mcpServers": {
    "studydesk": {
      "command": "C:\\安装目录\\StudyDesk.exe",
      "args": ["C:\\安装目录\\resources\\app\\scripts\\mcp.mjs"],
      "env": { "ELECTRON_RUN_AS_NODE": "1" }
    }
  }
}
```

如果包内脚本实际位置不同，以安装包中的位置或应用生成的配置为准。客户端与应用须使用同一用户的数据目录；连接失败时先检查应用是否正在运行及路径是否存在。无需在配置中手写密钥。

## 快捷键

`Ctrl+K` 搜索，`Ctrl+B` 切换侧栏，`Ctrl+,` 打开设置，`Ctrl+Shift+L` 切换分栏，`Ctrl+Shift+T` 插入视频时刻，`Ctrl+S` 保存笔记。文档界面的 `[` 和 `]` 分别切换左栏与右栏；输入框内的正常输入不受影响。按 `?` 查看应用内快捷键指南。
