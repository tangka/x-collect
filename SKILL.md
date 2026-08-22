---
name: x-collect
description: Collect material from an X (Twitter) post — scrape text, translate to Chinese, and download all media (images + video) into a shared library folder. Use when the user gives an X/Twitter URL and wants the post's content + media saved as material (not just a cover). Also runs a watchlist monitor for auto-collection.
user-invocable: true
---

X 源采集通道:抓推文 / X Article → 翻译 → 下载**全部媒体(图+视频,含 Article 封面图与正文内嵌图)** → 写入单条素材文件夹。
手动采集和 monitor 自动采集都按天合并,产物在 `素材库/<YYYY-MM-DD>/<date>_<handle>_<id>/`。
单条素材内含:`content.md`(文字+译文;Article 图片会插回正文位置)、`post.json`(结构化:作者/文本/指标/媒体/转推/引用/回复目标原文与译文)、`media/`(图片 + 视频)。

下游:`x-cover` 读 `post.json` 出封面;`x-video-subtitle` 拿 `media/video.mp4` 出中英字幕。三者共用同一文件夹。

## Step 1 — bootstrap check

```bash
SKILL_DIR="$HOME/.claude/skills/x-collect"
[ -d "$SKILL_DIR" ] || SKILL_DIR="$HOME/Code/scripts/x-collect"
miss=""
[ -f "$SKILL_DIR/dist/collect/index.js" ] || miss="$miss build(pnpm/npm run build)"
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

**If `NEEDS:`**:先完成本机 Codex 登录；`cd "$SKILL_DIR" && pnpm install && pnpm run build`;`brew install uv`。

**If `READY`**(`$ARGUMENTS` 为 X 链接;需 `http(s)_proxy`,私有视频需 Chrome 登录态):

```bash
cd "$SKILL_DIR"
node dist/collect/index.js $ARGUMENTS
```

报告落地的文件夹路径与采到的媒体数。监控模式:`node dist/monitor/index.js`(盯 `watchlist.json`,新推自动采到当天目录;默认保留最近 7 天日目录,更早归 `_older/`)。

历史回复缺少原帖或原帖译文时可运行：`node dist/backfill-replies/index.js <素材库目录> [handle]`。脚本补写 `reply_to_tweet_id` / `reply_to`，并把已有或新取得的原帖逐段翻译到 `reply_to.text_zh`；不会重新翻译回复正文或下载媒体。删除、私密或受限原帖保留为空。临时失败会退避重试，连续三条失败时停止本轮，稍后重跑仅处理剩余项。

只有 X GraphQL 持续限流时才显式追加 `--public-fallback`；该模式只向 `api.fxtwitter.com` 发送公开帖子 ID，不发送 Cookie，且不得替代新帖的 X 原始采集链路。
