FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json whatsapp-bot.mjs /app/

ENV NODE_ENV=production \
    WHATSAPP_BOT_PORT=3250 \
    OMOS_GATEWAY_URL=http://gateway:3220

EXPOSE 3250

CMD ["node", "/app/whatsapp-bot.mjs"]
