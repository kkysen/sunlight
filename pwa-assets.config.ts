import {
  defineConfig,
  minimal2023Preset,
} from "@vite-pwa/assets-generator/config";

// Run `bun run generate-icons` after editing `public/icon.svg`.
export default defineConfig({
  // The preset shrinks the icon and puts a white border around it.
  // Ours fills its square, and keeps what matters in the middle, where no phone crops it.
  preset: {
    ...minimal2023Preset,
    transparent: { ...minimal2023Preset.transparent, padding: 0 },
    maskable: { ...minimal2023Preset.maskable, padding: 0 },
    apple: { ...minimal2023Preset.apple, padding: 0 },
    // The default `quality` cuts the colors to a palette, which speckles the gradients.
    png: { compressionLevel: 9 },
  },
  images: ["public/icon.svg"],
});
