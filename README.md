# 心迹

心迹是 Mac 上的日历和记事本。两三行计划，直接写进日期格。想记下更多细节，就给那一天添一篇笔记。

**[下载心迹 v0.6.1 通用安装包](https://github.com/Awesome-AI-Pedia/day-by-day/releases/download/v0.6.1/Xinji-0.6.1-macOS-universal.dmg)**　适用于 macOS 13 及以上的 Apple 芯片和 Intel Mac · [版本说明与校验值](https://github.com/Awesome-AI-Pedia/day-by-day/releases/latest)

打开 DMG，将「心迹」拖入「应用程序」。本版采用临时签名，未经 Apple 公证，首次打开时 macOS 可能会拦截。

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/preview/month.webp">
  <img src="docs/preview/tour.webp" width="100%" alt="心迹使用演示。从月历上的西湖骑行计划，到关联的路线与清单，搜索「西湖」找回计划和笔记，再用年历查看假期。">
</picture>

查看大图　[月历](docs/preview/month.webp) · [记事本](docs/preview/notebook.webp) · [全局搜索](docs/preview/search.webp) · [年历](docs/preview/year.webp)

## 写计划

点进日期格输入，回车换行，Tab 切到后一天，Shift + Tab 回到前一天。写多了可以展开全文，按 Esc 收起。把指针移到一行右侧，点圆形勾选按钮即可完成任务，整行会划线，并播放礼花与提示音。再点一次可以恢复。

选中文字即可加粗、加删除线，或从七种字色和七种背景色中搭配。选中一段或多段可切换有序列表和无序列表。日期格和「展开全文」都支持这些操作。

点顶部「月 / 年 / 记事本」切换视图，也可以使用菜单栏「显示」中的快捷键。

| 快捷键 | 操作 |
| --- | --- |
| ⌘1 | 切到月视图 |
| ⌘2 | 切到年视图 |
| ⌘3 | 打开记事本 |
| ⌘N | 新建笔记 |
| ⌘K | 在心迹里打开全局搜索 |
| ⌘⌥K | 心迹运行时，从其他应用唤起全局搜索，可在设置中换成 ⌘⌥F 或关闭 |
| ⌥空格 | 在其他应用上方打开随手记，可在设置中改键或关闭 |
| ⌘[ / ⌘] | 按当前视图切到上一个或下一个月、年 |

月视图中，在日期格上向下滚动翻到下个月，向上滚动翻回上个月。手指持续滑动或连续转动滚轮时，会一页接一页地翻月。开启系统「减少动态效果」时会直接换月。年视图展示全年的日期，点任意一天就会进入对应月份，并在那一天开始写计划。

在「设置 → 滚动翻月」可以选择「卷页」或「撕页」。两种各有对应的纸张声，默认开启，可单独静音。翻页方式和音效开关会保存在这台 Mac。

## 菜单栏快速面板

点 Mac 菜单栏的日历图标查看今天和明天的计划摘要，点日期或计划即可编辑。面板可直接打开随手记、全局搜索或主窗口。启用面板后，关闭主窗口会锁定私密空间并让心迹留在菜单栏。按 ⌘Q 可完全退出。面板默认开启，可在「设置 → 记事本」中关闭。

## 全局搜索

在月历、年历或记事本右上角点「全局搜索」，或按 ⌘K。在本机查找笔记标题、正文、标签和所有月份的计划，也可输入日期（如 2028-02-29）。用空格组合关键词，例如输入「zh 旅行」可以找到包含「账号」和「旅行」的笔记。拼音首字母至少两位，按单字常用读音匹配。点「筛选」可选择日期、标签或文件夹，笔记的关联日和编辑日都可匹配日期。用 ↑ ↓ 选中结果，回车定位到匹配处，Esc 返回。搜索排除已删除的笔记。私密笔记仅在解锁后输入关键词时参与搜索，结果仅显示标题。

## 记事本

左侧保留全部笔记、置顶、收藏、私密空间、文件夹和标签。左下角「更多」可打开最近编辑、未分类、最近删除、模板和随手记。解锁后可在「更多」里启用 Touch ID，点击私密空间右侧的锁即可上锁。在列表和卡片之间切换，点笔记右上角的展开按钮进入专注写作，按 Esc 退出。单篇笔记的更多菜单提供置顶窗口、纸张、历史版本和 Markdown 导出。

用 Markdown 快捷输入标题、列表和待办，选中文字设置格式，输入 / 插入表格、代码等，输入 [[ 引用另一篇笔记。支持粘贴图片与拖入附件，单个文件上限 4 MiB。图片和附件内嵌在 Markdown 中。历史版本最多保留 20 个，按约一分钟间隔和编辑会话取样，总量限制约 150 万字符，较大的附件笔记可能没有快照。

在日期右上角点加号即可写关联笔记。普通笔记也可以从编辑栏关联日期、选中文字添加到计划，或在更多菜单设置本机系统提醒。随手记自动保存到普通笔记，⌘回车收起。提醒由设置它的 Mac 安排，首次需要允许通知。可点「设置 → 记事本 → 测试通知」检查是否送达通知中心。

笔记先写入本机 SQLite，与日历共用两小时的同步间隔。笔记存放在私有仓库的 notes 目录。标题可随时修改，文件名使用固定编号。两台机器同时修改同一笔记时保留冲突副本。普通与加密版本冲突时，点侧栏底部的同步状态处理。换机前请确认记事本显示「已同步」。

### 私密空间

列表和卡片都只显示私密笔记的标题，未填写标题时显示「私密笔记」。解锁后点击具体笔记才会显示正文。

在侧栏打开「私密空间」，首次设置至少八个字符的主密码，将一次性显示的恢复密钥另行妥善保存。在其他 Mac 同步完成后，可用主密码或恢复密钥解锁。有 Touch ID 的设备可在解锁后单独启用指纹验证。默认闲置五分钟上锁，可在设置中调整。

私密笔记连同标题、历史和附件在本机用 AES-256-GCM 加密，主密码用 Argon2id 派生密钥。普通笔记可从更多菜单移入私密空间，旧 Git 提交、数据库历史页或备份仍可能包含原来的明文。敏感内容请直接在私密空间新建。私密笔记导出后是明文文件。

## 本机备份

在有内容的日期，心迹会在当天首次启动或跨过午夜时自动创建快照。空数据库会在有记录后再备份。快照保存在本机应用数据目录的 `Backups` 文件夹中，保留最近 30 个自然日。私密笔记保持加密，普通笔记和计划以普通 SQLite 数据保存。备份文件不会上传到 GitHub。

在「设置 → 本机备份」点「立即备份」可另外保存一份当前快照，重复操作只更新当天的手动快照。点「选择备份」可找回单条记录。计划会追加到对应日期，笔记会生成独立副本，恢复后的内容按日常规则同步。恢复私密笔记前，请先解锁对应的私密空间。

## 使用

1. 打开「心迹」即可开始写。应用将编辑保存到本机 SQLite。
2. 已经用访问令牌连接的 Mac 可继续使用，无需重新登录。首次设置时，打开「设置 → 同步设置」，点「安装同步应用」，为 [Day-by-Day for Mac](https://github.com/apps/day-by-day-for-mac) 选择专用的私有内容仓库。组织仓库可能需要组织管理员批准。
3. 点「使用 GitHub 登录」，在 GitHub 输入心迹显示的一次性代码，核对应用名称并授权。回到心迹，选择仓库，点「连接并同步」。若仓库没有出现，请检查安装范围、Contents 读写权限和个人写权限，再刷新列表。已经绑定的客户端只能重新连接原仓库。
4. 「退出登录」会清除当前 Mac 的钥匙串凭据，保留本机数据和仓库绑定。可在 [GitHub 账户设置](https://github.com/settings/apps/authorizations) 撤销应用授权。也可展开「使用已有访问令牌」，继续使用限定仓库的 [细粒度访问令牌](https://github.com/settings/personal-access-tokens/new)。

### 自动同步

默认每 2 小时检查所有月份和笔记，仅传输变化项。在「设置 → 同步」可选择 5、15、30 分钟或 1、2、6、12、24 小时，也可填入自定义整数分钟数并点「应用」。间隔和开关分别保存在每台 Mac 上。更改间隔或重新开启会从当前时间计时。

默认启动时检查远端。间隔尚未到期时只拉取更新，保留未上传的本机修改。关闭启动检查后，若已错过上次到期时间，会等一个新间隔再检查。运行中到期时若离线，恢复联网后补查。关闭自动同步会一并暂停启动检查，仍会即时保存到本机。需要马上换机时，在原 Mac 点「手动更新」，再到另一台 Mac 更新一次。

### GitHub App 配置

内置同步应用只使用 Contents 读写和 Metadata 只读权限。按 [GitHub 设备授权流程](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app#using-the-device-flow-to-generate-a-user-access-token) 登录后，心迹会将凭据保存到 macOS 钥匙串，在同步时[自动刷新](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)。客户端无需保存 GitHub App 私钥或 Client Secret。授权被撤销或刷新凭据过期时需重新登录。

尚未绑定的客户端可选「新建私有仓库」。[个人账户建库接口](https://docs.github.com/en/rest/repos/repos#create-a-repository-for-the-authenticated-user) 需要 Administration 写权限，因此建库入口使用单独注册的 GitHub App。建库应用需启用 Device Flow 并完成安装。可在「设置建库应用」中填写该应用公开的 Client ID 和网址简称，也可在构建时设置 `RILI_CREATE_CLIENT_ID`、`RILI_CREATE_APP_SLUG`。建库操作在显示账户和仓库名后再次确认，建库凭据只保留在本次操作的内存中。建库后请将同步应用安装到新仓库，再通过同步应用登录。没有建库应用时，也可自行在 GitHub 创建私有仓库后连接。

内容仓库按公历日期保存 UTF-8 Markdown，如 `2026/12/10.md`。断网时可继续写，联网后自动补传。两台设备改到同一天的同一行时，点「查看冲突」选用或合并两份文字。仓库等待授权、令牌过期或网络异常时，本机草稿保留。

## 外观

在「设置 → 外观」可以选择小烟花、星空流星或风中落叶。默认背景随月份变化，从春日新柳、夏日湖湾到秋日枫林和冬日雪山，每月都有不同的风景。选择流星会切换为四季星空，每月有不同的色调和构图。背景动画默认开启，窗口隐藏或系统开启「减少动态效果」时会暂停。

点「选择图片」即可用自己的 JPG、PNG 或 WebP 作为背景，点「恢复默认」切回内置风景。自选图片可以搭配任意动画。图片和外观偏好只保存在当前 Mac。

## 节假日

内置 2024 至 2027 年中国大陆全体公民的放假及调休安排，离线也能查看。法定节日标节名或「休」，连休日标「休」，补班标「班」，普通周末以浅色区分。其他年份显示公历和周末。数据来自国务院办公厅年度通知及《全国年节及纪念日放假办法》。[2024 年](https://www.beijing.gov.cn/fuwu/bmfw/sy/jrts/202310/t20231025_3286455.html) · [2025 年](https://www.forestry.gov.cn/c/www/szxx/594663.jhtml) · [2026 年](https://www.beijing.gov.cn/zhengce/zhengcefagui/202511/t20251104_4258873.html) · [2027 年](https://www.gov.cn/zhengce/content/202611/content_7085101.htm) · [放假办法](https://app.www.gov.cn/govdata/gov/202411/12/521605/article.html)

## 本地开发

需要 macOS 13 或更高版本、Xcode Command Line Tools、Rust 稳定工具链及 Node.js 22 或更高版本。Rust 管理存储和同步，Tauri 使用系统 WebView，月历界面随应用一起打包。[Tauri 开发环境](https://v2.tauri.app/start/prerequisites/)

```sh
npm ci
npm run dev
```

运行测试和构建当前架构的应用：

```sh
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run build
```

浏览器交互测试会使用本机 Chrome，也可以通过 `CHROME_BIN` 指定 Chrome 可执行文件。Rust 测试使用临时数据库和本地模拟服务。

制作同时支持 Apple 芯片与 Intel 的应用：

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm run build -- --target universal-apple-darwin
```

产物在 `src-tauri/target/universal-apple-darwin/release/bundle/macos/心迹.app`。如需预填首次连接的仓库名，可在构建时设置 `RILI_DEFAULT_REPO=owner/private-repository`。每台 Mac 独立登录。
