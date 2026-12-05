/** `package.json`'s `version`, injected at build time by `define` in `vite.config.ts`. */
declare const __APP_VERSION__: string;

/** The short commit being built (or `"dev"`), injected like `__APP_VERSION__`. */
declare const __APP_COMMIT__: string;
