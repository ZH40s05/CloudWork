FROM node:24.22.3-bookworm-slim
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-bin-links --no-fund --no-audit
COPY server/ server/
COPY packages/protocol/ packages/protocol/
COPY packages/update.mjs packages/
RUN chmod -R a+rX /app
USER node
EXPOSE 7575 7576
CMD ["node", "server/hub.mjs"]
