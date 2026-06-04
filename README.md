# x-collect

X 源采集通道:抓推文 → 翻译 → 下全部媒体(图+视频)→ 素材库一个文件夹。

```
node dist/collect/index.js "https://x.com/.../status/..."
```

产物 `素材库/<date>_<handle>_<id>/`:`content.md`、`post.json`、`media/`(图+视频)。
下游 `x-cover`(读 post.json 出封面)、`x-video-subtitle`(media/video.mp4 出字幕)共用此文件夹。

修复了旧 x-post-cover 的漏点:媒体下载、转推全文(retweeted_status)、长推(note_tweet)、引用推(quoted_status)。

## 装
- `.env`:`DEEPSEEK_API_KEY`(复用同一 key)、可选 `LIBRARY`。
- `npm install && npm run build`(ncc 打包到 dist/{collect,monitor,export-cookies}/)。
- 视频下载用 `uvx yt-dlp`;需 `http(s)_proxy`,私有视频需 Chrome 登录 X。

`monitor`:盯 `watchlist.json` 自动采。详见 SKILL.md。
