> [!WARNING]
> This project began as a side project and is not production-grade. You may encounter bugs or incomplete behavior.

<p align="center">
  <img src="./docs/static/img/icon.svg" alt="LiveMaid logo" width="96" height="96" />
</p>

<h1 align="center">LiveMaid</h1>

<p align="center"><strong>A source-available two-way Mermaid diagram WYSIWYG editor</strong></p>

<p align="center">
  <a href="https://buymeacoffee.com/peter6055">
    <img src="https://www.buymeacoffee.com/assets/img/custom_images/orange_img.png" alt="Buy Me A Coffee" />
  </a>
</p>

LiveMaid is a modern, local web application designed to make creating, editing, and managing [Mermaid](https://mermaid.js.org/) diagrams a breeze. Built with Next.js and React, it provides a seamless visual workspace for developers, architects, and anyone who needs to quickly generate diagrams from code.

📖 **Documentation:** [https://peter6055.github.io/livemaid/](https://peter6055.github.io/livemaid/)

## Quick start

Requires Node.js >= 20.18.1.

```bash
npm install
cp .env.example .env   # set BASE_URL=http://localhost:3434
npm run dev
```

Open [http://localhost:3434](http://localhost:3434) to see the dashboard.

## Configuration

Copy `.env.example` to `.env` and set `BASE_URL` to the exact address you open in the browser (for example `http://localhost:3434`); it is required in every mode because saves are rejected without it. Diagrams are stored as files on disk. To persist per-user preferences, set `MONGODB_URI` in `.env` (preferences require MongoDB in every mode). Workspace mode additionally needs `MODE=WORKSPACE` and the `AUTH_OIDC_*` variables. See the [environment variables](https://peter6055.github.io/livemaid/deployment/environment-variables) docs.

## Contributing

- Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.
- All participants are expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

LiveMaid is source-available under the [LiveMaid Source Available License 1.0](LICENSE). It is not OSI open-source software; please review the license before using, modifying, redistributing, or offering it as a service.

## Support

- Report issues on [GitHub](https://github.com/peter6055/livemaid/issues).
- Support the Mermaid community via [Mermaid Chart](https://www.mermaidchart.com/).
- Support this project directly through [Buy Me A Coffee](https://buymeacoffee.com/peter6055).
