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

1. Copy the template and fill in your values. Set `MONGODB_URI=mongodb://mongo:27017/livemaid` and set `BASE_URL` to the exact root URL you open in the browser (for example `http://your-server:3000` or `https://acme.example.com`). `BASE_URL` is required in every deployment — without it, saving changes returns `503`. Set `MODE` and the OIDC variables only if you need demo or workspace mode:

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

### Prebuilt image vs building from source

LiveMaid is served at `/`. The prebuilt `ghcr.io/peter6055/livemaid` image is built for root URLs: `BASE_URL` is read from `.env` at container start, so after changing `BASE_URL` just run `docker compose up -d`. The prebuilt image cannot serve a sub-path from runtime `.env`; the path in `BASE_URL` must stay `/`.

If you build from source with the repository's `docker-compose.yml` (`build` instead of `image`), Compose also passes `BASE_URL` from `.env` to the image build. After changing `BASE_URL` in a source build, run `docker compose up -d --build` so the build-time and runtime values match.

## Environment variables

For local development, use a single `.env` (copy it from `.env.example`). See [environment variables](./environment-variables) for the full list. That list includes `MODE` and the workspace and OIDC variables.

## Reverse proxy

To serve LiveMaid over HTTPS behind Nginx, follow the [Nginx reverse proxy](./nginx) guide. It covers the `BASE_URL` settings and the headers Nginx needs to send.
