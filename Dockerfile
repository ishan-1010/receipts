FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY src src
COPY public public
RUN mkdir /data && chown node /data
ENV HOST=0.0.0.0 RECEIPTS_DATA=/data PORT=4321
VOLUME /data
USER node
EXPOSE 4321
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:4321/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["npm", "start"]
