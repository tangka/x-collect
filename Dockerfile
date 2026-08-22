FROM node:20-slim

# 换阿里云 apt 源(国内快,不走 fastly CDN;bookworm 用 deb822 格式)
RUN sed -i 's|deb.debian.org|mirrors.aliyun.com|g; s|security.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null || true; \
    sed -i 's|deb.debian.org|mirrors.aliyun.com|g; s|security.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list 2>/dev/null || true

# chromium(抓推)+ CJK 字体 + ffmpeg(yt-dlp 合并视频)+ yt-dlp 静态二进制(下视频)
RUN apt-get update && apt-get install -y \
    chromium \
    fonts-noto-cjk \
    fonts-noto-color-emoji \
    ffmpeg \
    ca-certificates \
    curl \
    --no-install-recommends \
 && curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
 && chmod a+rx /usr/local/bin/yt-dlp \
 && rm -rf /var/lib/apt/lists/*

ENV CHROME=/usr/bin/chromium

WORKDIR /app

# Codex SDK 自带与版本匹配的本地运行时；应用代码只调用 SDK，不安装或查找全局 codex 命令。
RUN npm install --omit=dev --no-save @openai/codex-sdk@0.145.0

COPY dist/        ./dist/
COPY .env.example ./.env.example

# 常驻:每 30 分钟跑一遍 watchlist 监控(新推自动采集到挂载的素材库)
CMD ["sh", "-c", "while true; do node dist/monitor/index.js; sleep 1800; done"]
