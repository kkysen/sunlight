/** `package.json`'s `version`, injected at build time by `define` in `vite.config.ts`. */
declare const __APP_VERSION__: string;

/** The short commit being built (or `"dev"`), injected like `__APP_VERSION__`. */
declare const __APP_COMMIT__: string;

/** When that commit was made, such as `2026-12-23T15:37:00-05:00` (or `""`), injected like `__APP_VERSION__`. */
declare const __APP_COMMIT_TIME__: string;
