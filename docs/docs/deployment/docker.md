---
sidebar_position: 1
---

# Quick start

Run LiveMaid with Docker Compose. The image is on the GitHub Container Registry. Because LiveMaid stores files on local disk, Compose on a server such as Ubuntu is the quickest way to run it.

## Compose file

Create `docker-compose.yml` on your server. Docker Compose reads `.env` from the same directory by default. Put all settings in that one file:

```yaml
services:
  mongo:
    image: mongo:7
    container_name: livemaid-mongo
    volumes:
      - ./mongo-data:/data/db
    restart: unless-stopped

  livemaid:
    image: ghcr.io/peter6055/livemaid:latest
    container_name: livemaid
    ports:
      - "3000:3000"
    depends_on:
      - mongo
    volumes:
      - ./data:/app/data
    env_file:
      - .env
    restart: unless-stopped
```

## Configure and start

1. Copy the template and fill in your values. Set `MONGODB_URI=mongodb://mongo:27017/livemaid`. Add `BASE_URL`, the workspace and OIDC variables, or `DEMO_MODE` if you need them:

   ```bash
   cp .env.example .env
   ```

2. Start the stack:

   ```bash
   docker compose up -d
   ```

LiveMaid saves your diagrams in `./data` on your server.

The container runs as the unprivileged `nextjs` user (UID 1001). That user must be able to write to the mounted folder. Before the first start, run `sudo chown -R 1001:1001 ./data`.

If you use an external MongoDB instead, change `MONGODB_URI` in `.env` and remove the `mongo` service.

## Environment variables

For local development, use a single `.env` (copy it from `.env.example`). See [environment variables](./environment-variables) for the full list. That list includes the workspace and OIDC variables. It also covers `DEMO_MODE`, which the [demo mode](../access/modes#demo-mode) service uses.
