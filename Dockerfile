FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server.js update.json sailor-app.apk.b64 noteflow-app.apk.b64 noteflow-app.apk.b64.part* ./
ENV NODE_ENV=production PORT=8080 UV_THREADPOOL_SIZE=16
EXPOSE 8080
CMD ["node", "server.js"]
