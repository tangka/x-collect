FROM node:20-slim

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

COPY dist/        ./dist/
COPY .env.example ./.env.example

# 常驻:每 30 分钟跑一遍 watchlist 监控(新推自动采集到挂载的素材库)
CMD ["sh", "-c", "while true; do node dist/monitor/index.js; sleep 1800; done"]
