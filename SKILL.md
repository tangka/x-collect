---
name: x-collect
description: Collect material from an X (Twitter) post — scrape text, translate to Chinese, and download all media (images + video) into a shared library folder. Use when the user gives an X/Twitter URL and wants the post's content + media saved as material (not just a cover). Also runs a watchlist monitor for auto-collection.
user-invocable: true
---

X 源采集通道:抓推文 → 翻译 → 下载**全部媒体(图+视频)** → 写入单条素材文件夹。
手动采集和 monitor 自动采集都按天合并,产物在 `素材库/<YYYY-MM-DD>/<date>_<handle>_<id>/`。
单条素材内含:`content.md`(文字+译文)、`post.json`(结构化:作者/文本/指标/媒体/转推/引用)、`media/`(图片 + 视频)。

下游:`x-cover` 读 `post.json` 出封面;`x-video-subtitle` 拿 `media/video.mp4` 出中英字幕。三者共用同一文件夹。

## 可选上游: TweetClaw/Xquik

如已用 TweetClaw 或 Xquik 监控公开推文、搜索结果或活动结果,先在那里筛选 URL,人工确认后再把链接作为 `$ARGUMENTS` 交给本 skill。保留字段限于 `url`、`reason`、`source`、`checkedAt`;不要保存 Cookie、代理、翻译 key 或其他凭据。

## Step 1 — bootstrap check

```bash
SKILL_DIR="$HOME/.claude/skills/x-collect"
[ -d "$SKILL_DIR" ] || SKILL_DIR="$HOME/Code/scripts/x-collect"
miss=""
grep -q '^DEEPSEEK_API_KEY=' "$SKILL_DIR/.env" 2>/dev/null || miss="$miss DEEPSEEK_API_KEY"
[ -f "$SKILL_DIR/dist/collect/index.js" ] || miss="$miss build(pnpm/npm run build)"
command -v uvx >/dev/null || miss="$miss uvx(yt-dlp 下视频用)"
echo "SKILL_DIR=$SKILL_DIR"
[ -z "$miss" ] && echo "READY" || echo "NEEDS:$miss"
```

## Step 2 — act

**If `NEEDS:`**:`.env` 填 `DEEPSEEK_API_KEY`(复用同一 key);`cd "$SKILL_DIR" && npm install && npm run build`;`brew install uv`。

**If `READY`**(`$ARGUMENTS` 为 X 链接;需 `http(s)_proxy`,私有视频需 Chrome 登录态):

```bash
cd "$SKILL_DIR"
node dist/collect/index.js $ARGUMENTS
```

报告落地的文件夹路径与采到的媒体数。监控模式:`node dist/monitor/index.js`(盯 `watchlist.json`,新推自动采到当天目录;默认保留最近 7 天日目录,更早归 `_older/`)。
