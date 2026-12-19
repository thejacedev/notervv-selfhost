FROM node:24-bookworm-slim
WORKDIR /app
RUN mkdir -p /data
COPY server/ server/
ENV NODE_ENV=production NOTERVV_CONTAINER=1 HOST=0.0.0.0 DATA_DIR=/data
EXPOSE 8080
CMD ["node", "server/start.mjs"]
