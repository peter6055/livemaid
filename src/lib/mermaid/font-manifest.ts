/**
 * Local font faces available to both the app shell and the standalone Mermaid
 * renderer. The build script embeds the referenced `@fontsource-variable` CSS
 * (WOFF2 inlined as `data:`) into `public/renderer/mermaid.html`; the app shell
 * imports the same packages from `globals.css`. Keep this list in sync with
 * `FONT_OPTIONS` in `src/lib/diagrams/constants.ts`.
 *
 * The faces are stored as a JSON string so the build script can parse them
 * without importing TypeScript runtime code (Prettier would unquote object
 * literal keys, which JSON.parse rejects).
 */
export interface MermaidFontFace {
  family: string;
  package: string;
  css: readonly string[];
}

export const MERMAID_FONT_FACES_JSON = `[
  { "family": "Recursive Variable", "package": "@fontsource-variable/recursive", "css": ["index.css"] },
  { "family": "Open Sans Variable", "package": "@fontsource-variable/open-sans", "css": ["index.css", "wght-italic.css"] },
  { "family": "Inter Variable", "package": "@fontsource-variable/inter", "css": ["index.css", "wght-italic.css"] },
  { "family": "Merriweather Variable", "package": "@fontsource-variable/merriweather", "css": ["index.css", "wght-italic.css"] },
  { "family": "Source Code Pro Variable", "package": "@fontsource-variable/source-code-pro", "css": ["index.css", "wght-italic.css"] }
]`;

export const MERMAID_FONT_FACES = JSON.parse(MERMAID_FONT_FACES_JSON) as readonly MermaidFontFace[];

export const MERMAID_FONT_FAMILIES: readonly string[] = MERMAID_FONT_FACES.map(
  (face) => face.family,
);
