# 随包 e-packager 后端

[文档总览](README.md) · [使用指南](usage.md) · [开发与验证](development.md)

EAiCoding 随包提供 Win32 Release 的开源 e-packager，用于将易语言 `.e` 工程拆为可编辑目录，以及将目录语义回包为 `.e`。这份可执行文件已包含 EAiCoding 的原生控件 ID 补丁。

上游为 [e-packager](https://github.com/aiqinxuancai/e-packager)，基线标签 `v1.2.30`、提交 `d42f28fd402a1df48236f468b0ad9c3e6c40c0b1`，许可证为 MIT。供应版本为 `v1.2.30-eaicoding-native-id.1`。该提交的源码版本宏默认是 `dev`，因此本地编译的 CLI `--version` 仍显示 `dev`；准确来源以随包[构建清单](../src-tauri/resources/eagent-tools/e-packager/manifest.json)为准。

## 交付文件

[随包资源目录](../src-tauri/resources/eagent-tools/e-packager/)包含：

- [e-packager.exe](../src-tauri/resources/eagent-tools/e-packager/e-packager.exe)：实际调用的 Win32 / x86 后端。
- [LICENSE](../src-tauri/resources/eagent-tools/e-packager/LICENSE)：上游 MIT 授权全文。
- [native-control-ids.patch](../src-tauri/resources/eagent-tools/e-packager/native-control-ids.patch)：相对上述上游提交的完整三文件补丁。
- [manifest.json](../src-tauri/resources/eagent-tools/e-packager/manifest.json)：上游版本与提交、补丁版本、源文件和补丁文本 SHA256、二进制字节 SHA256、构建配置及双架构构建记录。文本校验按 UTF-8、LF、无 BOM 规范化，避免 Git 的换行设置影响重建。

Tauri 将整个 `resources/eagent-tools` 目录映射为应用的 `eagent-tools` 资源目录；这些文件会随应用发布。工具检测字段为 `epackager_exe`，新建工程直接生成原生目录格式。旧 e2txt、注册表绑定组件及旧模板已移除，其它易语言工具继续独立检测。

## 工程迁移

导出和新建工程统一使用 `src/*.txt` 源码、`src/*.xml` 窗口、`project/_meta.json` 与身份元数据；模块、图片、声音、长文本分别位于 `ecom/`、`image/`、`audio/`、`text/`。源码可以编辑，已有 XML 的 `原生ID`、私有扩展属性和事件处理器关系应保留。

`project/.native_source.bin`、`.native_source_map.json`、`.native_symbol_map.json`、`.source_identity.json`、`.call_bindings.json` 必须随工程保留，不能用空文件覆盖或让模型重新编写。工程快照保留全部原始字节，新源码参与文本差异与预检，私有缓存只显示字节和哈希摘要。

旧 e2txt 工程仍支持读取和分析。需要回包时，从原始 `.e` 重新导出到新目录，再应用源码改动；旧格式没有足够的原生身份信息，不能直接改扩展名迁移。解包拒绝覆盖非空目录，回包先生成同目录临时产物、成功后原子替换目标文件，失败时保留原有产物。

依赖更新调用 e-packager `update`；外部 FNE 按实际 GUID、版本和原始路径绑定，避免同名已安装支持库替代用户选择的版本。所有工具调用显式使用随包易语言环境。

## 补丁的目的与边界

部分第三方窗口控件把子控件的原生 ID 存在私有持久化数据里，例如选择夹各页的控件归属。语义回包若重新分配 ID，公开 XML 布局虽正确，私有数据仍会引用旧 ID，造成控件跨页或消失。

补丁在窗口根节点与控件 XML 属性中保存 `原生ID`，回包时复用它；属性 codec 不把该结构标识当作支持库属性。所有窗体的 XML 在分配新控件之前统一预留旧 ID，同时拒绝重复 ID、非整数、零序号和与窗口/控件不符的类型位。新增窗口或控件省略 `原生ID`，让分配器生成；复制现有控件时也应删除该属性。现有窗口和控件应保留其 ID，避免破坏私有数据中的交叉引用。菜单结构沿用上游格式。

只随包提供 x86 后端，因为第三方 FNE 常为 32 位；x64 Release 仅用于编译验证。该迁移不调用 e-packager 的应用 EXE 编译功能。

显式传入易语言环境时，把全局 `--e-dir` 放在命令之前：

```text
e-packager.exe --e-dir <易语言目录> unpack <输入.e> <工程目录> --main-only --no-tool-output
e-packager.exe --e-dir <易语言目录> pack <工程目录> <输出.e>
```

该上游版本的全局参数解析器尚未把 `--no-tool-output` 登记为无值选项，若它紧挨着后置 `--e-dir`，会吞掉后者并导致 usage 失败。前置全局参数可避开此问题；本次资源补丁保持三文件范围。

## 重建

需要 Git、PowerShell、Visual Studio 的桌面 C++ 工具链及 Windows SDK。当前上游工程要求 `v145` 工具集、C++20 与静态 CRT。脚本通过 Visual Studio Installer 的 `vswhere.exe` 查找 MSBuild，不依赖安装用户名或固定 VS 安装目录。

在 EAiCoding 仓库根目录运行，`$source` 指向单独的上游 checkout：

```powershell
$source = Join-Path $env:TEMP 'eaicoding-e-packager-source'
git -c core.autocrlf=true clone https://github.com/aiqinxuancai/e-packager.git $source
git -C $source checkout d42f28fd402a1df48236f468b0ad9c3e6c40c0b1
$patch = Join-Path (Get-Location) 'src-tauri/resources/eagent-tools/e-packager/native-control-ids.patch'
git -C $source apply --check $patch
git -C $source apply $patch
pwsh -File scripts/build-e-packager.ps1 -SourceDirectory $source
```

已有带相同补丁的 checkout 时，直接传给 `-SourceDirectory`，无需再次应用补丁。外部仓库源文件应保持 UTF-8 BOM 和 CRLF。

脚本先核对上游提交、全部已跟踪修改路径、三份 patched 源码、许可证及补丁校验值，随后依次 `Rebuild Release|Win32` 与 `Rebuild Release|x64`。两种构建均成功且源文件仍匹配后，检查 Win32 PE 架构、复制二进制与许可证、再次核对 SHA256，并更新输出目录的构建记录。可传 `-OutputDirectory` 生成独立交付目录。

二进制 SHA256 用来验证本次交付与复制结果。更换 MSVC/SDK 或构建路径后，编译器可能产生不同字节；脚本会记录新产物的 SHA256，不将其冒充原交付字节。升级基线或补丁时应一起复核并更新补丁、元信息与验证记录。

## 验证范围

以下是供应该补丁时留下的验证记录，本次文档整理未重跑这些构建和用例。0.2.0 与 0.2.1 发版的实际检查范围见各版[发布说明](releases/README.md)。

原生 ID 补丁交付记录包含 Win32 与 x64 Release 构建，以及 12 个定向用例：非数字、int32 溢出、负数、零、零序号、控件类型错误、同窗重复、根窗口类型错误、根窗口 ID 保留、跨窗新建预留、跨窗重复和省略 ID 的兼容回包。测试保持原始样本不变，并验证随包补丁能在全新上游 checkout 上应用，重建后的三份源码校验值全部匹配。

集成验证通过真实 Miracles 工程解包、代码注释编辑、回包和静态编译；无修改往返与原文件字节一致，修改后回读的三个 XML 也逐字节一致。另通过原生窗口的五类控件及按钮事件实测、EXUI 配套版本回包及窗口创建事件执行、控制台工程与外部 FNE 引用往返。编译使用既有 ecl；只运行专用测试窗口，原业务程序未运行。
