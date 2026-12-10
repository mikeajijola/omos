FROM node:22-bookworm-slim

WORKDIR /app

COPY telegram-bot.cjs /app/telegram-bot.cjs

ENV NODE_ENV=production \
    STATE_DIR=/data/telegram-bot \
    OMOS_GATEWAY_URL=http://gateway:3220 \
    OPENCODE_DEFAULT_DIR=/data/workspace

CMD ["node", "/app/telegram-bot.cjs"]
