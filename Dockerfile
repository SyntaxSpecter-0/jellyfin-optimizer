FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --chown=node:node server.js lib.js ./
COPY --chown=node:node ui ./ui
RUN mkdir -p /data && chown node:node /data

USER node
ENV OPTIMIZER_HOST=0.0.0.0 \
    OPTIMIZER_DATA_DIR=/data
EXPOSE 8099
CMD ["node", "server.js"]
