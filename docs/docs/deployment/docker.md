---
sidebar_position: 1
---

# Quick start

LiveMaid is containerized and available on the GitHub Container Registry. Since it uses local file storage, the quickest way to run it is Docker Compose on any server (like Ubuntu), while retaining your data.

## Compose file

Create a `docker-compose.yml` on your server. Docker Compose reads `.env` from the same directory by default, so all configuration lives in that one file:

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

1. Copy the template and fill in your values — `MONGODB_URI=mongodb://mongo:27017/livemaid`, plus `BASE_URL`, the workspace/OIDC variables, or `DEMO_MODE` as needed:

   ```bash
   cp .env.example .env
   ```

2. Start the stack:

   ```bash
   docker compose up -d
   ```

Your diagrams will be saved permanently in the `./data` folder on your server.

The container runs as the unprivileged `nextjs` user (UID 1001), so the mounted folder must be writable by that UID — for example `sudo chown -R 1001:1001 ./data` before the first start.

If you prefer an external MongoDB, change `MONGODB_URI` in `.env` and remove the `mongo` service.

## Environment variables

LiveMaid is configured through environment variables. For local development use a single `.env` (copy from `.env.example`). See the [environment variables reference](./environment-variables) for the full list, including workspace/OIDC vars and the `DEMO_MODE` variable used by the [demo mode](../access/modes#demo-mode) service.
