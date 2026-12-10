# Gemini Chrome 生图桥接插件（`gemini-image-bridge`）

把本机 Chrome 浏览器中已登录的 Google Gemini 网页/应用桥接到 QQ Agent：
- 自动向机器人系统提示词告知**“你现在可以 AI 生图了”**，并注册 `gemini-image-bridge__generate_image` 与 `gemini-image-bridge__bridge_status` 工具；
- 群友或主人说“画一只… / 帮我生图 / 做张壁纸 / 按这张图改画风”时，机器人构造提示词调用本插件；
- 插件将提示词送到你 Chrome 里的 Gemini，等待生成完毕后提取高清原图，直接通过机器人 QQ 账号发回当前聊天。

## 推荐连接方式：加载配套 Chrome 扩展（无需重启 Chrome、直接用现有登录态）

1. 在 Chrome 地址栏输入 `chrome://extensions/` 并回车；
2. 打开右上角 **“开发者模式”** 开关；
3. 点击左上角 **“加载已解压的扩展程序”**，选择本插件内的目录：
   ```
   <仓库或安装目录>/0.4/plugins/gemini-image-bridge/chrome-extension
   #（桌面安装版对应：<安装目录>/resources/app/plugins/gemini-image-bridge/chrome-extension）
   ```
4. 加载后扩展图标角标会立即变为绿色 **`ON`**，表示已自动连上 QQ Agent（本地 `127.0.0.1:3219`）；
5. 可点击扩展图标打开弹窗，使用 **“测试生图”** 一键验证全链路。

> 默认使用 `tabStrategy = dedicated`：扩展会维护一个独立的后台 Gemini 标签页执行生图，**不会打断或污染你日常正在聊的 Gemini 标签页**。

## 备选方式：CDP 调试端口模式（免装扩展）

如果你不想安装 Chrome 扩展，可双击运行：
```bash
scripts/start-chrome-gemini-cdp.bat
```
它会用独立配置目录在端口 `9225` 启动一个专用 Chrome 并打开 `https://gemini.google.com/app`（首次需登录一次 Google 账号）。当扩展未连接时，本插件 `auto` 模式会自动回退到该 CDP 端口。

## 注册工具与能力

| 名称 | 类型 | 说明 |
| --- | --- | --- |
| `gemini-image-bridge__generate_image` | 工具（`media`） | 接收模型构造的画面提示词（可选 `style`、`aspectRatio`、`referenceMessageId`、`newChat`、`replyToMessageId`、`atUserId`），送入 Chrome Gemini 生图并由机器人 QQ 账号直接发送。 |
| `gemini-image-bridge__bridge_status` | 工具（`query`） | 查询本地端口监听、Chrome 扩展握手状态、Gemini 标签页数、CDP 回退状态与排队情况。 |
| `gemini.image-bridge` | 能力（`providers`） | 供其他插件或测试脚本以编程方式查询状态或发起生图任务。 |

## 常用配置项（可在 QQ Agent 插件设置页直接调整）

- `bridgePort`：本地 WebSocket/HTTP 端口，默认 `3219`（仅绑定 `127.0.0.1`）。
- `transportMode`：`auto`（默认，优先扩展、未连时回退 CDP）/ `extension` / `cdp`。
- `tabStrategy`：`dedicated`（默认，独立后台标签页，不打扰日常标签）/ `reuse_any`。
- `newChatEachTime`：默认 `true`（每次生图新开对话；要求连续修改刚画的图时模型可传 `newChat: false`）。
- `timeoutSec` / `maxPerRun` / `cooldownSec`：单次超时（默认 120s）、单轮上限（默认 2 张）、会话冷却（默认 6s）。

## 本地联调与自动化测试

```bash
# 在 0.4/ 目录下运行插件自动化测试
npm run test:gemini-bridge

# 对运行中的 QQ Agent 桥接做实时状态检查 / 实机生图测试
node plugins/gemini-image-bridge/scripts/test-bridge.mjs
node plugins/gemini-image-bridge/scripts/test-bridge.mjs "画一只戴着小皇冠的可爱橘猫，日系水彩风"
```
