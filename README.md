# x-collect

X 源采集通道:抓推文 → 翻译 → 下全部媒体(图+视频)→ 单条素材文件夹。

```
node dist/collect/index.js "https://x.com/.../status/..."
```

采集结果按天合并,再把单条素材写进去。
产物在 `素材库/2026-06-09/<date>_<handle>_<id>/`:`content.md`、`post.json`、`media/`(图+视频)。
下游 `x-cover`(读 post.json 出封面)、`x-video-subtitle`(media/video.mp4 出字幕)共用此文件夹。

修复了旧 x-post-cover 的漏点:媒体下载、转推全文(retweeted_status)、长推(note_tweet)、引用推(quoted_status)、回复目标原文与中文译文。

回复素材会在 `post.json` 中保留 `reply_to_tweet_id` 与可读取的 `reply_to` 原帖；`reply_to.text_en` 保存原文，`reply_to.text_zh` 保存逐段中文译文。历史素材可按账号补齐原帖并补译已有原帖：

```bash
node dist/backfill-replies/index.js "/path/to/素材库" thsottiaux
```

回填会直接翻译已经落盘的父帖；只有缺少父帖上下文时才请求 X。临时失败会自动重试；若连续三条仍失败，会停止本轮，稍后重跑时仅处理尚未补齐的回复。

若 X GraphQL 持续限流，可显式追加 `--public-fallback`。该模式只把公开帖子 ID 发送给 `api.fxtwitter.com`，不发送 X Cookie；仅用于历史补录，日常新帖仍由 X 原始响应采集。

## 装
- 翻译使用官方 `@openai/codex-sdk`：`new Codex()` → `startThread()` → `run()`，默认模型为 `gpt-5.6-luna`。可用 `X_COLLECT_CODEX_MODEL` 临时覆盖模型；单次翻译默认等待 10 分钟，可用 `X_COLLECT_CODEX_TIMEOUT_MS` 覆盖。`X_COLLECT_CODEX_CLI_PATH` 指定现用 Codex CLI，不设置时沿用 SDK 内置 CLI。
- 业务代码不再查找或直接调用系统 `codex` 命令，也不要求 `OPENAI_API_KEY`；SDK 复用本机 `~/.codex/auth.json` 登录态，并自行使用包内固定版本的运行时。Docker 模式只读挂载该登录文件，不把它复制进镜像或仓库。
- `npm install && npm run build`(ncc 打包到 dist/{collect,monitor,export-cookies}/)。
- 视频下载用 `uvx yt-dlp`;需 `http(s)_proxy`,私有视频需 Chrome 登录 X。

`monitor`:盯 `watchlist.json` 自动采。详见 SKILL.md。

### 自动化 Chrome 的退出与并发

关注列表、单条抓取、上下文补采和雷达浏览器模式共用 `collector-browser.ts`。用调试管道绑定 Chrome 与采集进程；外层任务退出时，IPC 断开会让它启动的单条采集退出。正常关闭超过 5 秒时，由 Puppeteer 终止本次启动的浏览器进程组。

macOS 同一用户、同一临时目录最多同时运行 3 个采集浏览器，等待约 15 秒仍无空位则报错。每次启动检查专用临时目录。只回收原进程已消失、临时目录和随机标记等信息都匹配的实例；无法确认归属时跳过。个人 Chrome、交互式登录、旧版未标记的浏览器不在清理范围内。

修改后需运行 `pnpm run build` 更新实际执行的 `dist`。macOS 可用 `X_COLLECT_TEST_CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node --test tests/collector-browser.test.cjs` 测试强杀、冻结与并发；只用临时配置和模拟登录数据。

## 自动化:本机定时监控(launchd,推荐)

单机 Mac 不必上 Docker —— monitor 直接用本机 Chrome 跑。`run-monitor.sh` 设好 PATH/代理/日志,launchd 每 4 小时触发:

```bash
# 安装(plist 见下;改路径为你的)
launchctl load -w ~/Library/LaunchAgents/com.tangka.x-collect-monitor.plist
launchctl kickstart -k gui/$(id -u)/com.tangka.x-collect-monitor   # 立即跑一次验证
tail -f data/monitor.log
# 卸载
launchctl unload ~/Library/LaunchAgents/com.tangka.x-collect-monitor.plist
```

plist 关键:`ProgramArguments`=`run-monitor.sh`,`StartInterval`=14400(4h),`RunAtLoad`=true,日志落 `data/`。

> Docker(`Dockerfile`/`docker-compose.yml`)留作**无 Chrome 的服务器环境**备用;构建会装 chromium(大、国内代理下慢)。单机日常用上面的 launchd 即可。

## 📣 关于作者 & 支持

这套工具来自我运营的两个公众号,欢迎关注 👇

- **Codexx** —— Codex 铁粉中文社区
- **ClaudeDevs** —— Claude 中文社区

<img src="promo/codexx-qrcode.jpg" width="160" alt="Codexx 公众号"> &nbsp;&nbsp; <img src="promo/claudedevs-qrcode.jpg" width="160" alt="ClaudeDevs 公众号">

如果这些工具帮到你,欢迎请我喝杯咖啡 ☕

<img src="promo/wx_qr.png" width="200" alt="微信"> &nbsp;&nbsp; <img src="promo/ali_qr.png" width="200" alt="支付宝">
