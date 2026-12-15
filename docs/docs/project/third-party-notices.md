---
sidebar_position: 5
---

# Third-party notices

This repository may include third-party software components, code snippets, assets, or dependencies that are licensed separately from the LiveMaid Source Available License 1.0 (LSAL-1.0).

## License precedence for third-party components

Third-party code included in or distributed with this repository remains owned by its original authors and is governed exclusively by its original license terms. In the event of any conflict between the LSAL-1.0 and a third-party component's license for that component, the third-party license terms prevail for that component.

## Third-party components

The table below lists third-party components used directly in this repository. Maintainers: update this list when you add or update dependencies.

| Component                                                                             | Source | Version | License | Copyright |
| ------------------------------------------------------------------------------------- | ------ | ------- | ------- | --------- |
| _(none listed yet — see `package.json` and `package-lock.json` for npm dependencies)_ |        |         |         |           |

### How to add an entry

1. Add a row for each directly bundled third-party component.
2. Do not add npm transitive dependencies. We track those separately in `package-lock.json`.
3. Use these fields:

- Component: library or asset name.
- Source: upstream URL (for example, GitHub repository).
- Version: version number or commit SHA.
- License: SPDX license identifier (for example, `MIT`, `Apache-2.0`).
- Copyright: the copyright line from the component's own license or `NOTICE` file.

## npm dependencies

`package.json` declares runtime and development dependencies. `package-lock.json` locks them. Each package is distributed under the license in its `package.json` `"license"` field. To review all dependency licenses, run:

```bash
npx license-checker --summary
```
