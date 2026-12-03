FROM node:22-alpine
RUN apk add --no-cache git
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY scripts ./scripts
ARG DRAWIO_VERSION=v32.7.7
RUN DRAWIO_VERSION=${DRAWIO_VERSION} node scripts/fetch-drawio.mjs && apk del git
COPY server ./server
COPY public ./public
RUN mkdir -p /data && chown node:node /data
ENV PORT=8080 DATA_DIR=/data
VOLUME /data
EXPOSE 8080
USER node
CMD ["node", "server/server.mjs"]
