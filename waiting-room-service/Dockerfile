FROM node:20-alpine
WORKDIR /app
COPY waiting-room-service/package*.json ./
RUN npm ci --omit=dev
COPY waiting-room-service/server.js ./
EXPOSE 3001
CMD ["node", "server.js"]
