FROM node:20-alpine
WORKDIR /app
COPY lookup-service/package*.json ./
RUN npm ci --omit=dev
COPY lookup-service/server.js ./
COPY keys/ ./keys/
EXPOSE 3002
CMD ["node", "server.js"]
