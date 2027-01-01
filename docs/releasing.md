# 构建与发布

[文档总览](README.md) · [开发与验证](development.md) · [发布说明索引](releases/README.md)

本文对应 0.3.2，命令默认从仓库根目录的 PowerShell 执行。构建只准备本地附件，Git 提交、标签和 GitHub Release 由维护者另行发布。

## 构建条件

需要 Windows x64、Node.js 22.19+、npm 11.21.3+、Rust stable、Visual Studio C++ 桌面开发组件与 Windows SDK。使用完整 Node 安装，模型运行时打包会读取 Node 可执行文件同目录的 `LICENSE`。新克隆后先运行 `npm ci`，前端与模型运行时准备由现有 npm 生命周期脚本完成。

[Tauri 配置](../src-tauri/tauri.conf.json)在生产构建前执行安装器准备和前端构建，并将易语言工具、模型运行时及许可文件加入发布包。安装器准备需要 x86/x64 C++ 构建能力。e-packager 二进制已随源码供应，只有重建该工具时才需[e-packager 说明](e-packager.md#重建)列出的额外工具集。

## 易语言环境包

完整工具链依赖单独分发的 `e.zip`。该归档约 204 MiB，超过 GitHub 普通 Git 的 100 MiB 单文件限制，不提交源码仓库。从项目 [GitHub Releases](https://github.com/wan-hua/eaicoding/releases)下载并放到：

```text
src-tauri/resources/eagent-tools/eroot/e.zip
```

目录不存在时创建：

```powershell
New-Item -ItemType Directory -Force src-tauri/resources/eagent-tools/eroot
```

源码开发和完整打包都使用这个资源位置。安装版和便携包将归档放在应用资源中的 `eagent-tools/eroot/e.zip`，在需要时解压到本机应用数据目录，提供易语言程序、链接器和支持库。单独下载的附件不需要重复解压进源码目录。

缺少完整环境会影响解析、回包、编译和相关原生测试；对话与知识检索不要求环境包。完整便携包和发布附件脚本会检查该归档，缺失时不能按完整版打包。

## 同步版本与说明

当前版本为 **0.3.2**。发新版本时同步维护：

- [package.json](../package.json)的项目版本。
- [package-lock.json](../package-lock.json)的根版本及根包条目。
- [Cargo.toml](../src-tauri/Cargo.toml)和 [Cargo.lock](../src-tauri/Cargo.lock)的应用包版本。
- [Tauri 配置](../src-tauri/tauri.conf.json)的版本。
- [项目首页](../README.md)、[更新记录](../CHANGELOG.md)及[发布说明索引](releases/README.md)。
- 对应的 `docs/releases/v<版本>.md`：改动、升级注意、附件用途和本次实际验证范围。

版本号使用 `major.minor.patch`。[发布脚本](../scripts/package-release.mjs)校验 npm、Cargo 清单和 Tauri 配置版本；[便携打包脚本](../scripts/package-portable.mjs)另核对实际 PE 产品版本。脚本不能证明产物包含全部最新改动，复用构建前仍需确认对应源码。

Tauri 构建前生成 `build-info.json`，记录版本、Git 提交、工作区是否有改动、源码变化指纹和构建时间。该文件随安装包与便携包提供，并在“关于”窗口显示提交、干净状态和指纹摘要。使用 `--skip-build` 时，打包脚本会比对构建记录与当前源码，发现源码变化就要求重建。

## 构建附件

一次性准备 NSIS 安装包、便携包、环境包、发布说明和校验值：

```powershell
npm run package:release
```

已完成同版本、同一份源码的 Tauri 安装包构建时，可复用：

```powershell
npm run package:release -- --skip-build
```

此参数只跳过安装包构建，后续仍检查已有安装包并生成便携归档、复制附件和计算 SHA-256。清理过构建目录后需要重新完整构建，不能使用该参数。

按需单独构建：

| 产物 | 命令 |
| --- | --- |
| 前端静态资源 | `npm run build` |
| Windows NSIS 安装包 | `npm run tauri -- build --bundles nsis --ci` |
| Windows 便携包 | `npm run package:portable` |
| 复用已完成的同版本生产主程序生成便携包 | `npm run package:portable -- --skip-build` |

便携包使用 Tauri 的生产构建，普通 `cargo build` 不代替发布流程。便携打包会重建当前版本的便携输出子目录；其中不要放手工修改的文件。

以 0.3.2 为例，完整发布命令输出：

```text
release/v0.3.2/
  EAiCoding_0.3.2_x64-setup.exe
  EAiCoding_0.3.2_x64-portable.zip
  EAiCoding_0.3.2_x64-portable/
  e.zip
  RELEASE_NOTES.md
  BUILD-INFO.json
  SHA256SUMS.txt
```

安装包的原始输出位于 `src-tauri/target/release/bundle/nsis/`。便携目录包含 `EAiCoding.exe`、`build-info.json`、`eagent-tools/`、`model-runtime/`、第三方声明和许可目录；分发时保留完整结构。用户设置和会话位于本机用户目录，不随便携目录迁移。

## 安装器定向检查

修改安装界面、解压进度或安装路径逻辑时，可按需运行：

```powershell
npm run prepare:installer
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-installer.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-installer-path.ps1
```

这些脚本需要 C++ 工具链、Windows SDK、可交互桌面及 Tauri 缓存的 NSIS 工具。[安装器界面测试](../scripts/test-installer.ps1)使用临时负载检查原生界面、真实解压、进度与失败路径，并编译运行进度解析用例；[路径检查](../scripts/test-installer-path.ps1)使用每次运行唯一的临时目录和测试注册项，覆盖新目录、已有安装和无关非空目录的判断。

测试不安装产品，也不改产品注册项；路径用例会写入并清理自己的测试注册项。通过这些 fixture 不能替代实际安装、覆盖升级和卸载验证。

## 附件校验

发布脚本为安装包、便携 ZIP、独立环境包和发布说明生成 `SHA256SUMS.txt`。可用 PowerShell 获取实际哈希，并与清单中的同名条目比较：

```powershell
Get-FileHash release/v0.3.2/EAiCoding_0.3.2_x64-setup.exe -Algorithm SHA256
Get-FileHash release/v0.3.2/EAiCoding_0.3.2_x64-portable.zip -Algorithm SHA256
Get-FileHash release/v0.3.2/e.zip -Algorithm SHA256
```

还应按改动范围检查产品版本、安装器与 ZIP 完整性、随包工具和运行时许可，以及实际运行行为。历史验证见各版发布说明，不把旧测试结果写成本次执行。工具链可能触发启发式检测，复核时同时提供发布来源、校验值与[第三方组件说明](../THIRD_PARTY_NOTICES.md)。

## GitHub Release

源码提交完成后，在 GitHub 的 Releases 页面为对应提交创建标签和发布说明，上传安装包、便携 ZIP、独立 `e.zip` 及校验清单。也可在已登录 GitHub CLI 的环境中执行以下命令；它会创建草稿 Release，发布前检查目标提交与附件。

```powershell
$releaseVersion = (Get-Content package.json -Raw | ConvertFrom-Json).version
$releaseTag = "v$releaseVersion"
$releaseDir = Join-Path 'release' $releaseTag
gh release create $releaseTag `
  (Join-Path $releaseDir "EAiCoding_${releaseVersion}_x64-setup.exe") `
  (Join-Path $releaseDir "EAiCoding_${releaseVersion}_x64-portable.zip") `
  (Join-Path $releaseDir 'e.zip') `
  (Join-Path $releaseDir 'SHA256SUMS.txt') `
  --target main `
  --title "EAiCoding $releaseTag" `
  --notes-file "docs/releases/$releaseTag.md" `
  --draft
```

`--target main` 适用于已将该版本提交推送到远端 main 的情况；使用其他分支或指定提交时改为实际目标。发布脚本本身不创建提交、推送、打标签或上传文件。

## 提交与产物清理

提交源码、依赖锁文件、回归脚本、文档及明确随包供应的工具和许可。构建、缓存和个人状态由[忽略规则](../.gitignore)排除，包括 `node_modules/`、`dist/`、`release/`、`src-tauri/target/`、`.tmp/`、`.cache/`、`out/`、`.codegraph/`、`.dsh/`、`public/ort/`、增量编译文件和本机环境配置。e-packager 与支持库探测器等供应二进制有明确例外，不能按扩展名一概删除。

确认发布附件与校验值完整后，可清理 `src-tauri/target/`、`dist/`、测试临时输出和日志以回收空间，保留 `release/` 中需要分发的版本包及源码资源。不要使用无差别的 `git clean -fdx`；删除前核对目录和运行进程，避免清掉环境包、依赖或正在使用的工具。
