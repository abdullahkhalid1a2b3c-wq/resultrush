FROM node:20-alpine
WORKDIR /app
COPY publish-service/package*.json ./
RUN npm ci --omit=dev
COPY publish-service/server.js ./
COPY keys/ ./keys/
EXPOSE 3003
CMD ["node", "server.js"]
