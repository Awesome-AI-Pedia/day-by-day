# 月历

一张可以直接写计划的 Mac 月历。点进日期格输入，回车换行，Tab 切到后一天，Shift + Tab 回到前一天。写多了可以展开全文，按 Esc 收起。把指针移到一行右侧，点圆形勾选按钮即可完成任务，整行会划线，并播放礼花与提示音。再点一次可以恢复。

选中文字即可加粗、加删除线，或从七种字色和七种背景色中搭配。选中一段或多段可切换有序列表和无序列表。日期格和「展开全文」都支持这些操作。

点顶部「月 / 年」切换视图，也可以使用菜单栏「显示」中的快捷键。

| 快捷键 | 操作 |
| --- | --- |
| ⌘1 | 切到月视图 |
| ⌘2 | 切到年视图 |
| ⌘[ / ⌘] | 按当前视图切到上一个或下一个月、年 |

月视图中，在日期格上向下滚动翻到下个月，向上滚动翻回上个月。手指持续滑动或连续转动滚轮时，会一页接一页地翻月。开启系统「减少动态效果」时会直接换月。年视图展示全年的日期，点任意一天就会进入对应月份，并在那一天开始写计划。

在「设置 → 滚动翻月」可以选择「卷页」或「撕页」。两种各有对应的纸张声，默认开启，可单独静音。翻页方式和音效开关会保存在这台 Mac。

## 使用

1. 打开「月历」即可开始写。应用将编辑保存到本机 SQLite。
2. 需要跨 Mac 使用时，打开「设置 → 同步设置」，填入自己的 GitHub 私有仓库与细粒度个人访问令牌。在创建令牌时选中该仓库，并授予 Contents 读写权限。令牌保存在此 Mac 的钥匙串中。[GitHub 令牌设置](https://github.com/settings/personal-access-tokens/new)
3. 停笔约两秒后自动同步。看到「已同步」即可换机。在另一台 Mac 首次连接同一仓库，打开或切回月历就会获取当月更新。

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

产物在 `src-tauri/target/universal-apple-darwin/release/bundle/macos/月历.app`。如需预填首次连接的仓库名，可在构建时设置 `RILI_DEFAULT_REPO=owner/private-repository`。授权凭据由每台 Mac 的用户在应用里填写。
