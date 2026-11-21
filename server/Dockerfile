# server klasöründen derleyin:  docker build -t watch-together-server server
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server.js ./
EXPOSE 8080
USER node
CMD ["node", "server.js"]
