FROM ubuntu:22.04

ENV DEBIAN_FRONTEND=noninteractive
ENV NODE_ENV=production

# 1. System packages & compiler runtimes (GCC, G++, Java 17, Python 3)
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc g++ \
    openjdk-17-jdk-headless \
    python3 \
    curl ca-certificates time tini \
    && rm -rf /var/lib/apt/lists/*

# 2. Node.js 20 LTS
RUN curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# 3. TypeScript global compiler
RUN npm install -g typescript

# 4. The server stays root only to start each submission as a user of its own (src/executor/isolation.js)
# and a run can leave no files outside its own folder.
RUN install -d -o root -g root -m 711 /tmp/codebox && chmod 755 /tmp /var/tmp

WORKDIR /app
COPY package*.json ./
RUN npm ci --only=production
COPY . .

EXPOSE 5001
# tini cleans up after programs that leave processes behind
ENTRYPOINT ["tini", "--"]
CMD ["node", "src/index.js"]
