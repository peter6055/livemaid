---
sidebar_position: 1
---

# Quick start

Run LiveMaid with Docker Compose. The image is on the GitHub Container Registry. Because LiveMaid stores files on local disk, Compose on a server such as Ubuntu is the quickest way to run it.

## Configrate your file system

LiveMaid saves your diagrams in `./data` on your server.

The container runs as the unprivileged `nextjs` user (UID 1001). That user must be able to write to the mounted folder. From the directory containing `docker-compose.yml`, create the folder and give it to that user before the first start:

```bash
mkdir -p ./data
sudo chown -R 1001:1001 ./data
```

## Compose file

Create `docker-compose.yml` on your server. Docker Compose reads `.env` from the same directory by default. Put all settings in that one file:

```yaml
services:
  mongo:
    image: mongo:7
    container_name: livemaid-mongo
    volumes:
      - ./mongo-data:/data/db
    networks:
      - livemaid-net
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
    networks:
      - livemaid-net
    restart: unless-stopped

networks:
  livemaid-net:
    driver: bridge
```

## Configure and start

1. Setup environment variables for livemiad compose. See [environment variables](./environment-variables) for the full list. `BASE_URL` must exactly match the address you open in the browser, including the scheme and port. Workspace mode also requires the `AUTH_OIDC_*` variables.

   ```dotenv
   MODE=STANDALONE

   BASE_URL=http://your-server:3000

   MONGODB_URI=mongodb://mongo:27017/livemaid
   ```

2. Start the stack:

   ```bash
   docker compose up -d
   ```

## Reverse proxy

To serve LiveMaid over HTTPS behind Nginx, follow the [Nginx reverse proxy](./nginx) guide. It covers the `BASE_URL` settings and the headers Nginx needs to send.
