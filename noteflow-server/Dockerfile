FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server.js web-assets.tar.gz.b64.part* ./
EXPOSE 8080
CMD ["node","server.js"]
