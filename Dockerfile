# Pi Slack Homebase — Docker image
FROM node:22-alpine AS base

# sharp needs build deps on alpine
RUN apk add --no-cache \
  python3 \
  make \
  g++ \
  vips-dev

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# --- runtime ---
FROM node:22-alpine
RUN apk add --no-cache vips
WORKDIR /app
COPY --from=base /app/node_modules ./node_modules
COPY package.json ./
COPY extensions/ ./extensions/
COPY scripts/   ./scripts/

ENV NODE_ENV=production
ENV SLACK_BOT_TOKEN=""
ENV SLACK_APP_TOKEN=""
ENV SLACK_DEFAULT_CHANNEL=""
ENV AUTHORIZED_USERS=""
ENV PI_SLACK_HOMEBASE_CWD="/workspace"
ENV TZ="UTC"
ENV HOME=/home/pi

RUN adduser -D pi && mkdir -p /workspace
USER pi

VOLUME ["/home/pi/.pi/agent", "/workspace"]
CMD ["node", "scripts/daemon.mjs"]
