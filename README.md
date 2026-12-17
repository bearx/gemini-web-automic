# Gemini Web Automatic

一个用于 Gemini 网页端的 Chrome 扩展（Manifest V3），在 `https://gemini.google.com/*` 页面提供两个全局自动化开关：

1. **自动允许 MCP 确认**：出现“始终允许 / Always allow”等工具权限确认时自动点击。
2. **任务停止后自动继续**：任务停止后自动发送“继续”（可改为其他句子），适合长时间运行的 Agent / MCP 任务。

> 非 Google 官方扩展。Gemini 页面结构发生变化时，选择器可能需要更新。

## 功能

### 自动允许 MCP 确认

- 匹配可用的 `button[data-test-id^="confirmation-primary-button"]`。
- 仅点击文字为 `始终允许`、`Always allow`、`永遠允許` 的按钮。
- 仅处理可用、可见的按钮；不会点击“不允许”或“允许一次”。
- 同一个按钮只点击一次，避免重复授权。
- 作用于所有 Gemini 页面。

### 任务停止后自动继续

- 任务停止（停止按钮消失）12 秒后，向输入框写入设定的继续文本（默认“继续”）并点击发送。
- 只对任务型对话，或回复明确提示未完成 / 工具调用次数用满时发送。
- 普通对话的普通回答不会发送；明显已完成的回复不会继续。
- 同一对话两次发送“继续”至少间隔 **5 分钟**，冷却状态持久化。
- 检测到用量上限提示（例如 `Limit reached` / `You've reached your usage limit`）时暂停，HUD 显示“已达用量上限，等待恢复”；提示消失后再继续。
- 输入框已有内容时不会覆盖。
- 每个对话最多自动发送 30 次；重新打开开关会重置计数。

 ## 安装

 ```bash
 git clone git@github.com:bearx/gemini-web-automic.git
 cd gemini-web-automic
 ```

 1. 下载或克隆本仓库。
 2. 打开 `chrome://extensions/`。
3. 开启右上角“开发者模式”。
4. 点击“加载未打包的扩展程序”，选择本目录。
5. 打开或刷新 Gemini 页面。

## 使用

- 点击浏览器工具栏的 **Gemini Web Automatic** 图标，在弹窗中切换两个开关，并修改自动继续时发送的内容（默认“继续”）。
- 所有 Gemini 页面右上角也会显示一个小控制面板，直接显示状态、两个开关以及发送内容设置。
- 开关状态保存在 `chrome.storage.local`，修改后会立即同步到所有已打开的 Gemini 标签页。
- 两次“继续”之间的冷却按对话独立计算。

## 权限与隐私

- **无网络请求**：扩展不会向任何服务器发送数据，也不包含统计、埋点或远程代码。
- **不读取业务数据**：只读取 Gemini 页面 DOM 来判断按钮、运行状态和用量上限提示。
- **本地存储**：`chrome.storage.local` 仅保存两个开关状态、按对话 URL 记录的发送计数、冷却时间与任务标记；这些数据只保留在本机 Chrome 配置中，不在本仓库里，也不会同步上传。
- **权限说明**：
  - `storage`：保存全局开关与每个对话的发送状态。
  - `scripting`：安装/更新时把内容脚本注入已经打开的 Gemini 标签页。
  - `https://gemini.google.com/*`：仅在 Gemini 网页中运行。

## 已知限制

- 扩展依赖 Gemini 网页当前的 DOM 结构（如 `data-test-id` 属性）。如果 Gemini 改版，相关选择器可能需要调整。
- “始终允许”会授权 Gemini 调用连接的 MCP 工具，请自行评估安全风险；不需要时可在页面面板或扩展弹窗中关闭开关。
- 自动继续的判断基于页面状态与回复文字，极端情况下仍可能误判；可用开关随时暂停，或直接停用扩展。

## 文件结构

```text
.
├── manifest.json   # Manifest V3 配置
├── background.js   # 首次安装时初始化开关并注入已打开的 Gemini 标签页
├── content.js      # 自动允许、自动继续、用量上限等待、页面控制面板
├── popup.html      # 工具栏弹窗
 ├── popup.css
 ├── popup.js
 ├── README.md
 └── LICENSE
```

## License

MIT
