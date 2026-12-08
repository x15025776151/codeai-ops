FROM node:20.19.0-alpine3.21
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --ignore-scripts && mkdir -p /var/log/opsdemo && chown -R node:node /var/log/opsdemo
COPY app.mjs scenarios.json ./
USER node
EXPOSE 8080
CMD ["node", "app.mjs"]
