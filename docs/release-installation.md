# T3 发布、安装、更新与卸载

## v1.20.13

2026-12-13 验收通过。[GitHub Release](https://github.com/Sp1cHless/TagTraceTrove/releases/tag/v1.20.13) 的六个附件与本地发行文件的 SHA-256 一致。Windows Demo 更新日志确认从 1.20.10 应用增量包，备份用户目录并重启。安装记录保留 Demo 名称、原数据目录和 8785/8786 端口，安装后的程序清单与发行清单一致。用户确认连接主库的正式 Android 应用升级后运行正常。

| 附件 | SHA-256 |
|---|---|
| T3-1.20.13-windows-x64-Setup.exe | `b4dc1ad5313e8c881cedfc481b6d6fadebb08650be510727df9ee690f26eef49` |
| T3-1.20.13-windows-x64.zip | `0a6acc017453d8801aae566626faa004ff19461d87b5aadde8642099494b190c` |
| T3-1.20.13-windows-x64-from-1.20.10.zip | `50fda6f7bbf5b6c675eed2d0d199328901c0261c72e17fe823e2e8c2b30e1b83` |
| T3-1.20.13.apk | `577ff5e232421fd6ed70523fcf737971fcf66d982314affb0b3f3e3ad02b9370` |
| t3-update.json | `f5976c40a3af374f753fd528e895f1636d916f27fc1fab2484d2b72f60bc3b26` |
| SHA256SUMS.txt | `34333ef081e5b1bd46accc12d743fa52f4c8f3b619c77003a6581e9bdaf2357b` |

## 正式发布与 Demo 验收

- **源码主库**用于日常使用、功能开发和代码验证。本机网页端口为 8765，手机配对端口为 8766。功能完成后从定版源码通过 **Release.bat** 构建。发行包只携带程序和运行依赖。主库、Demo 资料、图片、登录会话、配对身份和更新备份均留在各自的资料目录。
- **Windows T3 Demo** 直接使用同一批正式 Setup EXE 和更新 ZIP，用于安装、在线下载、覆盖升级、备份和恢复验证，也用于准备视频卡片素材。本机已有实例使用 8785/8786，在自己的安装根目录通过独立的 data、配对配置、快捷方式和进程锁与主库并行。隔离由正式程序的实例配置实现。将正式 EXE 指向原 Demo 安装根目录，升级继承该实例的资料目录、端口和名称。
- **手机 T3 Demo** 使用独立的 APK 和应用 ID `com.speechless666.t3.spike.demo`，仅接受 HTTPS 8786 的配对地址，使用独立的配对、离线副本和待同步工作。专包复用选定正式版的冻结 Web 资源及共同的业务实现。Demo 专包名称、应用 ID、配对端口限制与正式 APK 更新入口的限制是隔离所需的差异。其他功能按同一范围验收。正式 `T3` 继续连接主库，Demo APK 只用于测试和录制。
- **验收范围**。Windows Demo 使用正式产物，其下载、安装和同实例升级结果可以作为该批 Windows 产物的验证依据。升级前后核对库身份、端口、代表性素材与更新前备份，并确认主库监听与配对独立。手机 Demo 可验证配对、离线副本与同步，正式 APK 的原地升级、既有正式离线资料保留以及正式 APK 的 GitHub 更新需要单独验证。验收记录注明产物版本、哈希、实例及测过的范围。阶段结果写入 WORKLOG，接受后的事实进入对应板文档。

### 发布到 GitHub

1. 使用同一次正式构建的四个包。Windows Setup EXE 用于首次安装和手动离线升级。Windows 完整 ZIP 用于在线全量更新。Windows 小 ZIP 用于匹配基础版本的在线更新。正式 Android APK 用于手机在线或手动安装。
2. 本地核对四个包、签名更新清单和校验和。用 Demo 验证该批需要的安装与资料保留行为，再用与产物版本一致的 `v版本` 标签对应实际构建的源码。将四个包、`t3-update.json` 和 `SHA256SUMS.txt` 一次附到同一个 GitHub Release 草稿，通过后再将其公开并用于 Latest。手机 Demo APK 和试验目录留在本地。
3. 公开后用 Windows Demo 验证 GitHub 实网更新。验证小包时，Demo 运行的旧版本须与清单中声明的基础版本匹配。验证全量路径时，使用已经支持自动更新、且与小包基础版本不同的独立测试实例。旧 ZIP 安装初次迁入更新体系时，先用 Setup EXE 原地升级。

## 普通用户：Windows Setup

首次安装运行完整的 `T3-版本-windows-x64-Setup.exe`。手动升级时选择现有 T3 安装目录，确认安装器识别出已有安装。可以连接 GitHub 的安装版在「进阶 → 系统 → 软件更新」下载 ZIP 并重启升级，匹配基础版本时优先使用小包。无法连接 GitHub 时使用同一批的完整 Setup EXE。

## 旧版 Windows ZIP 安装和迁移

支持 Windows 10/11 x64。下载并解压 `T3-版本-windows-x64.zip`，双击其中的 **T3.exe**，或 **Install.cmd**。安装完成会创建桌面快捷方式并打开应用，无需安装 Node、.NET、Python、OpenSSL 或开发工具。安装无需管理员权限，不添加开机自启，不自动修改防火墙。应用内操作手册在 `/manual/zh.html` 和 `/manual/en.html`。

从 1.0.5 起，ZIP 内层目录固定为 **TagTraceTrove**；版本号只在下载文件名和外层发行目录中。默认就地安装在该解压目录内，不再自动复制到 AppData。也可通过 `-InstallRoot` 指向已有安装：

从 1.0.8 起，`Install.cmd` 的默认安装路径在脚本开始运行后初始化，修复 Windows PowerShell 5.1 双击入口可能将该路径绑定为空字符串、报“路径的形式不合法”的问题。旧包遇到这一报错时，可在该目录执行 `Install.cmd -InstallRoot "实际的完整安装目录"`，或使用修正后的新包。

**未完成安装的恢复和日志：**启动器识别 `version: 0.0.0`、`currentDirectory: null` 的初始化记录后继续安装，不将空值作为路径。保留已有安装记录和 `data`，无需删除目录。安装脚本显示校验、复制、备份、版本提交等阶段和文件进度，并写入 `t3-install.log`；EXE 保存启动异常及隐藏安装器输出到 `t3-startup.log`。目录不可写时日志回退到当前用户的 LocalAppData 或临时目录，失败提示会显示路径。复制失败包含具体文件名和目标路径。桌面快捷方式创建失败仅记录警告，可使用根目录 `T3.exe` 或 `Start.cmd`。

当前 Windows 路径策略会区分云占位文件与路径重定向：允许 CLOUD 系列占位标记，仍拒绝符号链接、目录联接和未知重解析标记，并在报错中显示具体路径及标记。OneDrive 等目录中的文件应先完整下载到本机；也可直接使用普通本地目录安装。

**EXE 无法打开时的独立诊断：**将独立支持包中的 `Diagnose.cmd`、`Diagnose.ps1` 放到 `T3.exe` 所在目录，双击 `Diagnose.cmd`。它使用 Windows 自带 PowerShell，无需先打开应用或安装额外 .NET。窗口显示 `REPORT SAVED` 后，将对应 `T3-startup-diagnostics-日期时间.txt` 发回；同目录无法写入时，报告改存桌面或临时目录，窗口保留完整路径。支持包也可用于已有的 1.0.10 安装，不需要替换 EXE。

诊断覆盖 Windows/位数、临时目录、安装记录、解压缺文件、关键文件哈希、内置 Node 与原生依赖、监听端口、Windows 崩溃/安全记录和已有日志。r2 会显示各个 `Checking` 阶段，并调用原包 `lifecycle.ps1` 中的只读安装检查：完整文件哈希、重解析路径、目标路径长度、WMI/进程状态，以及桌面快捷方式目录和 COM 可用性。报告保留原检查的具体失败原因；全部哈希校验期间会显示正在检查的说明。

它只加载安装检查函数，不运行 T3.exe 或 `Install.ps1`、不写快捷方式、不启动资料库服务、不读取资料库内容或配对密钥；原生依赖只在内存中测试。它不自动解除系统拦截、改防火墙、安装运行时或重装应用。详细操作见支持包的 `DIAGNOSE.zh.txt`。

| 目录 | 内容 |
| --- | --- |
| `versions\版本\` | 程序、内置资源和运行依赖 |
| `data\` | 资料库、图片、模板、设置、配对身份、SiteProbe 用户规则、登录会话与导出 |
| `backups\pre-update-*\` | 更新前的完整用户目录副本 |
| `installation.json` | 当前版本入口和资料路径 |

安装目录和备份可能含有私有资料及网站会话，应只保存在可信位置。浏览器中的显示偏好属于浏览器本地存储，不在此用户目录内。

**更新：**先等待手机待同步工作归零，再从电脑托盘退出要更新的实例。将新版 ZIP 解压到单独的外层版本目录，例如 `1.0.6\TagTraceTrove`；运行其中的 `Install.ps1 -InstallRoot D:\已有安装\TagTraceTrove -Start`。安装器会识别原有实例，校验文件，先备份其整个 `data`，写入内部 `versions\新版本`，最后切换入口。旧程序保留；实例名称、端口、资料和浏览器 origin 保留。

外层版本目录是下载／解压用目录；原有库的安装位置固定。不要把 `data` 一起覆盖，也不用手工覆盖内部 `versions`。如果已将新版解压内容合并到原 `TagTraceTrove` 根目录，运行根目录 `Install.cmd` 或 `T3.exe` 也会完成上述备份和切换。压缩包不含资料和实例配置，解压合并保留它们；执行前仍须退出该实例。

**Windows 路径长度：**从 1.0.7 起，发布包共用同一层 Node 依赖，仅为冲突版本保留局部嵌套；打包检查每条包内路径不超过 145 字符，安装使用较短的临时目录，并在修改资料前检查完整目标路径。首次安装建议选择较短的固定路径，例如 `D:\Apps\TagTraceTrove`。1.0.6 及更早包在深目录解压时可能出现“目标路径太长”；遇到该提示请取消，不要跳过文件后继续安装。已经部分合并的目录可以用修正后的新包重新完整合并，保留 `data`、`installation.json` 和内部 `versions`，然后运行 `Install.cmd`。

如需自定义位置，在解压目录执行 `powershell -NoProfile -ExecutionPolicy Bypass -File .\Install.ps1 -InstallRoot D:\Apps\T3 -Start`。后续更新使用同一个 `InstallRoot`。

### 旧版 ZIP 创建和更新演示库

发行包提供 **Install-Demo.cmd**，为该目录创建独立演示实例：桌面快捷方式为 **T3 Demo**，网页地址 `http://127.0.0.1:8785`，手机加密连接端口为 8786。新库为空库，适合公开演示内容、安装版测试和宣传视频。从 1.0.5 起默认就地安装；1.0.4 的 AppData 安装可先退出，再将整个实例的资料与配置迁到指定安装树。

主安装默认端口为 8765/8766，演示库为 8785/8786。两个安装各自保留程序、资料、图片、模板、SiteProbe 会话与规则、配对身份、备份和快捷方式；网页本地存储按各自端口形成独立 origin。单实例锁按资料路径区分，关闭一个托盘只停止它自己的服务。端口被其它实例占用时，安装版启动器报错，不会打开那个实例的库。

平时双击 **T3 Demo** 或演示安装根目录的 **Start.cmd**。从该根目录执行 `Start.cmd -Stop` 可单独退出演示库。再次打开会保留上次资料。录制用的内容在演示库中自行添加；它不会复制现有主库。

更新演示库时，退出 **T3 Demo** 托盘，在新包 `TagTraceTrove` 目录运行 `Install.ps1 -InstallRoot D:\原演示安装\TagTraceTrove -Start`。已有安装继承自己的名称、端口和资料路径，并在自己的 `backups` 中备份。不要仅运行新目录的 `Install-Demo.cmd` 来更新旧目录，否则是在新目录创建另一个实例。端口和实例名称创建后固定。卸载使用该安装根目录的 **Uninstall.cmd**，默认保留演示资料与备份。

自定义额外实例可首次使用 `Install.ps1 -InstallRoot D:\Apps\T3-Other -Port 8795 -TlsPort 8796 -InstanceName Other -Start`，随后按同一根目录更新。每个实例使用不同的名称和两枚端口。

手机 App 的配对是独立操作。创建电脑演示库不会自动更换现有手机的配对。

**从源码目录迁移：**退出旧 T3 后执行 `Install.ps1 -LegacyRoot D:\旧T3目录 -Start`。仅在新安装尚无 `data` 时复制旧 `apps/server/.data`，不修改原件。旧版使用自定义 `T3_DATA_DIR`、`SITEPROBE_HOME` 或独立配对目录时，先自行将那些资料归入新 `data`，不能假定默认目录覆盖了全部资料。源码目录内的 `.venv` 与 `node_modules` 不属于个人资料，无需迁移。

**卸载：**退出托盘 T3，运行你实际安装的 `TagTraceTrove` 根目录中的 **Uninstall.cmd**。默认删除全部程序版本及该安装的桌面快捷方式，保留 `data`、更新前备份和安装记录。重新安装同版或新版可继续使用保留资料。彻底删除需显式执行 `Uninstall.ps1 -DeleteData`，并输入 `DELETE T3 DATA`；此操作也会删除更新备份。在安装根目录运行时会自动识别该实例；从其它位置调用卸载脚本时需指定 `-InstallRoot`。不会清除浏览器数据或手机 App。

**1.0.5 发行说明更正：**该版本已生成的 Windows ZIP 和附带 `INSTALL.md` 在卸载段落中仍写有旧的 `%LOCALAPPDATA%\T3` 路径。实际应使用上面的安装根目录入口；这仅是说明中的旧路径，安装器默认仍在选定目录内安装。已生成的发布文件及校验值保持不变，发布时将本段更正一并放入 Release 说明。

**恢复更新前状态：**退出 T3，保留当前 `data` 的额外副本，然后将所需 `backups/pre-update-*` 完整复制为 `data`；如需回到旧程序，同时将桌面快捷方式指向与该备份匹配的旧 `versions/版本/T3.exe`。数据库迁移后不要仅切换旧程序而继续使用新库。此恢复为人工流程，安装器不会自动回滚启动时发生的迁移。

## 普通用户：Android

首次安装 `T3-版本.apk`，按 Android 提示允许当前文件管理器安装应用。桌面 T3 启动后，在同一可信网络配对，并在“离线资料库”首次下载副本。

当前源码中的配对诊断按扫码、二维码检查、网络/TLS、领取与验证授权、保存与读回分阶段记录。失败弹窗可复制本机报告和诊断编号；同一编号可关联桌面 `[T3 pairing]` 日志。记录保存在 App 本机，未配对或电脑不可达时也可读取，不包含二维码正文、授权令牌或配对密钥。安装包仅包含它打包时的代码，现有 1.0.14 APK 保持该版本原有诊断能力。

正式版更新直接打开新版 APK 覆盖安装，必须保持应用身份和签名不变，且 versionCode 增加。正常覆盖保留配对、离线副本和待同步工作；连接后自动同步并更新已下载的副本。

旧测试版使用 debug 签名，无法被正式签名直接覆盖。先连接原桌面库、确认待同步工作归零，再卸载旧测试版并安装正式版，重新配对和下载离线副本。安装脚本不会自动卸载或清除数据。

USB 可选入口：发行目录 `Install-Android.cmd -AdbPath D:\platform-tools\adb.exe`；多手机时加 `-Serial 手机序列号`。ADB 需另行准备并授权 USB 调试。脚本校验 APK 哈希和版本，使用 `adb install -r`；签名不符时原安装保留。

卸载在 Android 设置中进行。卸载或清除应用数据会删除本机离线副本和未同步工作，不影响桌面库；重装需要重新配对、下载离线库。仍有未同步工作时不要卸载。

## 维护者：一键打包

双击 **Release.bat**，或执行 `powershell -NoProfile -ExecutionPolicy Bypass -File tools/release/release.ps1`。默认自动将补丁版本加一、Android `versionCode` 加一，并写回根目录 `release.json`；例如 `1.0.5 / 105` → `1.0.6 / 106`。会参考既有发行记录确保版本及 Android code 单调增加，跳过已占用的版本目录；package ID 与正式 signer SHA256 保留。构建依赖检查通过后才保存新版本，原配置的恢复副本保存在 `.releases/release-config.previous.json`。

需要手动指定大版本或小版本时，先设置 `release.json` 的版本及更大的 Android code，再运行 `Release.bat -KeepVersion`。该模式要求两个值均高于既有发行记录。构建失败不会回退已经分配的版本；修复后直接重跑，默认自动选择下一个版本。成功后应将更新后的 `release.json` 一并提交，并使用与产物一致的 Git 标签。

构建电脑需要 Node 22、pnpm 和锁文件中的项目依赖，以及 .NET 10 SDK、JDK 21、Android SDK 与 Build Tools 36.0.0、现有 Release 签名私钥、Python 3.11、SiteProbe 的 `browser` 和 `media` 依赖及 Windows x64 OpenSSL 3（含配套 DLL）。脚本优先检测当前项目环境。可用 `-NodePath`、`-PythonBase`、`-PythonPackages`、`-OpenSslDirectory`、`-JavaHome`、`-AndroidSdk` 指定路径。首次打包可能联网获取 .NET 自包含运行时、Node 的授权说明，以及 Playwright 配套的 Chromium 和 Firefox。`-NodeLicenseFile` 可指定 Node 安装包自带的 LICENSE。`-BrowserDirectory` 可复用与已安装 Playwright 版本匹配的浏览器目录。

产物位于 `.releases/版本/`。Windows Setup EXE 由 Inno Setup 编译并内置完整 Windows ZIP，另有 Windows 小更新 ZIP、正式签名 APK、签名更新清单和 `SHA256SUMS.txt`。可以用 `-PatchBaseVersion` 指定已有的冻结 Windows 基础版本。构建器会在缺少可用基线或小包无体积收益时省略小包，按四包流程发布前核对该附件。桌面 ZIP 包含自包含 .NET 启动器、Node 原生依赖、便携 Python、SiteProbe 内置规则、Chromium、Firefox 与 OpenSSL。`launcher-build` 与展开的桌面目录留作本地中间产物。

可用 `-InnoCompiler` 指定 `ISCC.exe`、用 `-UpdateSigningKey` 指定更新清单的私钥。更新清单签名密钥和 Android APK 签名密钥分别保存在构建机的签名目录。

手机 Demo APK 由 `tools/release/build-demo-apk.ps1 -BaseVersion 版本` 从已核验的正式 APK 生成。其输出和记录位于 `.releases/版本-demo/`。此步骤单独预留递增版本和 Android versionCode，保持根 `release.json` 的正式配置。

桌面和 APK 使用同一次 Web 构建；发布清单记录输入源码指纹、版本、APK 签名及文件哈希。构建期间输入改变则拒绝发布。缺少签名或签名变化会失败，不创建新私钥、不退回 debug。签名备份见 `spikes/001-android-webview-shell/RELEASE.md`。

自动选版不会覆盖既有目录；显式指定的 `-OutputDirectory`（位于仓库内）已经存在时仍拒绝覆盖。发布入口使用独占构建锁，避免同时打包修改同一份版本配置。失败目录有 `RELEASE-FAILED.txt`，不得分发；修复后直接重跑 **Release.bat** 即可自动使用新版本。脚本只生成可分发文件，不上传、不创建 GitHub Release、不安装当前电脑/手机，也不操作正式资料库。发布前仍需维护者确认最终版本的用户验收。
