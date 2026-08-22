#!/usr/bin/env bash
# 本机定时跑 x-collect monitor(给 launchd 调用)。用本机 Chrome,不需要 Docker。
# .env 提供 X_WATCHLIST / LIBRARY 等采集参数;翻译复用本机 Codex SDK 登录,代理给 curl(图床)和 yt-dlp(视频)用。
set -u
cd "$(dirname "$0")"

# launchd 的 PATH 很精简,补上 node(nvm,动态取最新版)/ uvx / ffmpeg 的位置
NODE_BIN="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1)"
export PATH="${NODE_BIN}:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:/usr/bin:/bin"

# 公司代理(pbs.twimg 图床被墙、yt-dlp 下视频都要走);不在公司网时可注释掉
export http_proxy="${HTTP_PROXY:-http://10.40.88.38:2080}"
export https_proxy="$http_proxy"

mkdir -p data
echo "===== $(date '+%F %T') run =====" >> data/monitor.log
node dist/monitor/index.js >> data/monitor.log 2>&1
echo "===== exit $? =====" >> data/monitor.log
