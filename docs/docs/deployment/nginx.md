---
sidebar_position: 2
---

# Nginx reverse proxy

Put LiveMaid behind Nginx to serve it over HTTPS. Nginx handles TLS and forwards requests to the LiveMaid container on port `3000`.

This guide uses `acme.example.com` and acme.sh certificate paths as an example. Replace them with your own domain and certificate files.

## Before you start

### 1. Set `BASE_URL`

LiveMaid needs to know its public URL. Set it in `.env` next to your Compose file:

```bash
BASE_URL=https://acme.example.com
```

The value must match the address in the browser exactly. Saving changes rejects a mismatched `Origin` with `403 Untrusted mutation origin`.

### 2. Make port 3000 reachable from Nginx

Use the published image and publish port `3000` on localhost only:

```yaml
services:
  livemaid:
    image: ghcr.io/peter6055/livemaid:latest
    ports:
      - "127.0.0.1:3000:3000"
```

Then Nginx on the same host forwards to `http://127.0.0.1:3000`. If Nginx is on another host or container, use the LiveMaid host's IP instead, for example `http://10.0.0.5:3000`.

## Nginx config

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name acme.example.com;
    return 307 https://$server_name$request_uri;
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name acme.example.com;
    ssl_certificate /etc/nginx/ssl/acme.example.com_P256/fullchain.cer;
    ssl_certificate_key /etc/nginx/ssl/acme.example.com_P256/private.key;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Port $server_port;
        proxy_buffering off;
        proxy_cache_bypass $http_upgrade;
        proxy_read_timeout 86400;
        client_max_body_size 200M;
        proxy_set_header Accept-Encoding "";
    }
}
```

## Troubleshooting

| Symptom                                         | Cause and fix                                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `502 Bad Gateway`                               | Nginx cannot reach LiveMaid. Check the `proxy_pass` host and port, and that LiveMaid is running.    |
| `503 Mutation origin configuration unavailable` | `BASE_URL` is missing or malformed.                                                                 |
| `403 Untrusted mutation origin`                 | `BASE_URL` does not exactly match the browser address. Watch for `www` and ports.                   |
| Redirect loop                                   | The site is served over HTTP while `BASE_URL` says HTTPS, or the port differs.                      |
| Nginx fails to start with a certificate error   | The certificate paths or the private key do not match your server. Run `sudo nginx -t` for details. |
| Nginx cannot read the certificate key           | Make sure the Nginx user can read the key file, or move the cert to a readable path.                |

## Related

- [Quick start](./docker)
- [Environment variables](./environment-variables)
- [Upgrade from 1.x to 2.x](./migration-1x-to-2x)
