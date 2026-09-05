---
name: x-collect
description: Collect material from an X (Twitter) post — scrape text, translate to Chinese, and download all media (images + video) into a shared library folder. Use when the user gives an X/Twitter URL and wants the post's content + media saved as material (not just a cover). Also runs a watchlist monitor for auto-collection.
user-invocable: true
---

X 源采集通道:抓推文 / X Article → 翻译 → 下载**全部媒体(图+视频,含 Article 封面图与正文内嵌图)** → 写入单条素材文件夹。
手动采集和 monitor 自动采集都按天合并,产物在 `素材库/<YYYY-MM-DD>/<date>_<handle>_<id>/`。
单条素材内含:`content.md`(文字+译文;Article 图片会插回正文位置)、`post.json`(结构化:作者/文本/指标/媒体/转推/引用/回复目标原文与译文)、`media/`(图片 + 视频)。

下游:`x-cover` 读 `post.json` 出封面;`x-video-subtitle` 拿 `media/video.mp4` 出中英字幕。三者共用同一文件夹。

## 本项目入口与素材预查

为 `wechat-official-account` 项目工作时，先读 [执行适配](/Users/tangka/Code/tangka-code/good-script/wechat-official-account/docs/公众号视频号执行适配.md)，确认用户指定账号及全库已有来源。按原始 URL / X post ID 搜索所有可信素材池；已有完整 `post.json` 和所需媒体 / 图片时直接复用。仅在缺失、损坏或原帖更新时补采，沿用既有来源目录；不得为了账号归属重复采集。单条采集请求不启动 monitor。

缺少依赖时先报告具体缺项；本项目不自动安装 `woa`、系统软件或切换登录。需要安装本工具依赖时遵循它自己的 `packageManager`（当前 `pnpm@10.33.0`）。Agent 直接浏览使用 Codex 内置浏览器；采集脚本内部浏览器链路保持原样。

## Step 1 — bootstrap check

```bash
SKILL_DIR="$HOME/.claude/skills/x-collect"
[ -d "$SKILL_DIR" ] || SKILL_DIR="$HOME/Code/scripts/x-collect"
miss=""
[ -f "$SKILL_DIR/dist/collect/index.js" ] || miss="$miss build(pnpm run build)"
(
  cd "$SKILL_DIR"
  node -e 'import("@openai/codex-sdk").then(({ Codex }) => { new Codex(); }).catch(() => process.exit(1))'
) || miss="$miss @openai/codex-sdk(runtime)"
[ -r "$HOME/.codex/auth.json" ] || miss="$miss codex-login"
command -v uvx >/dev/null || miss="$miss uvx(yt-dlp 下视频用)"
echo "SKILL_DIR=$SKILL_DIR"
[ -z "$miss" ] && echo "READY" || echo "NEEDS:$miss"
```

## Step 2 — act

**If `NEEDS:`**:按缺项处理；需要用户完成的 Codex 登录先交接。依赖安装使用本工具的 `packageManager`，构建命令为 `pnpm run build`。系统软件或登录变更不作为自动采集的隐含步骤。

**If `READY`**(`$ARGUMENTS` 为 X 链接;需 `http(s)_proxy`,私有视频需 Chrome 登录态):

```bash
cd "$SKILL_DIR"
LIBRARY="<已确认的素材池或既有日目录>" node dist/collect/index.js "$ARGUMENTS"
```

先确认 `LIBRARY` 和输出路径指向选定来源池；目录推导会另建副本时停下核对，不覆盖其他来源。采后核对 `cover.png` 与 `content.png`；只在变体缺失或需更新时调用 `x-cover`。`news` 用紧裁 `content.png` / 原图，`newspic` 用完整 `cover.png` / 原图，视频优先原图原视频直接展示。外部 URL 留在内部来源记录。报告落地的文件夹路径与采到的媒体数。监控模式:`node dist/monitor/index.js`(盯 `watchlist.json`,新推自动采到当天目录;默认保留最近 7 天日目录,更早归 `_older/`)。

历史回复缺少原帖或原帖译文时可运行：`node dist/backfill-replies/index.js <素材库目录> [handle]`。脚本补写 `reply_to_tweet_id` / `reply_to`，并把已有或新取得的原帖逐段翻译到 `reply_to.text_zh`；不会重新翻译回复正文或下载媒体。删除、私密或受限原帖保留为空。临时失败会退避重试，连续三条失败时停止本轮，稍后重跑仅处理剩余项。

只有 X GraphQL 持续限流时才显式追加 `--public-fallback`；该模式只向 `api.fxtwitter.com` 发送公开帖子 ID，不发送 Cookie，且不得替代新帖的 X 原始采集链路。
