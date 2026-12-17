// Render all installed app and store icons from the browser artwork.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";

const root = path.resolve(import.meta.dirname, "..");
// Source artwork lives outside src/app on purpose: as src/app/icon.svg, Next
// would serve it as the SVG favicon, and its cream background (needed for the
// opaque store/installed icons) looks wrong on browser tab bars.
const source = readFileSync(path.join(root, "scripts/icon.svg"), "utf8");
const background = "#fdf1e4";

async function png(size: number, scale = 1, transparent = false) {
  const width = Math.round(size * scale);
  const svg = transparent ? source.replace('fill="' + background + '"', 'fill="none"') : source;
  const artwork = sharp(Buffer.from(svg), { density: 480 }).resize(width, width);
  if (width === size) return (transparent ? artwork : artwork.removeAlpha()).png().toBuffer();
  const canvas = sharp({
    create: { width: size, height: size, channels: 4, background: transparent ? "#00000000" : background },
  }).composite([{ input: await artwork.png().toBuffer() }]);
  return (transparent ? canvas : canvas.removeAlpha()).png().toBuffer();
}

function save(file: string, data: Buffer) {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, data);
}

// ICO directory with embedded PNGs for browser tabs and Windows shortcuts.
// Transparent background: the cream square looks wrong on browser tab bars.
// The source artwork keeps its cream background because it also feeds the
// opaque store/installed icons (apple-icon, Play, iOS), so the favicon takes
// the transparent render path instead of changing the source artwork.
async function favicon() {
  const sizes = [16, 32, 48];
  // Turbopack requires RGBA color type 6 for PNGs embedded in ICO.
  const images = await Promise.all(sizes.map(async (size) => sharp(await png(size, 1, true)).ensureAlpha().png().toBuffer()));
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  images.forEach((image, i) => {
    const entry = 6 + 16 * i;
    header[entry] = header[entry + 1] = sizes[i];
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(image.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += image.length;
  });
  return Buffer.concat([header, ...images]);
}

async function main() {
  save("src/app/favicon.ico", await favicon());
  save("src/app/apple-icon.png", await png(180));
  save("public/icon-192.png", await png(192));
  const store = await png(512);
  save("public/icon-512.png", store);
  save("mobile/android/play-store/icon-512.png", store);
  save("public/icon-maskable.png", await png(512, 0.70));
  // Landing header/footer logo sits on the white page, so it needs a transparent background.
  save("public/logo-transparent.png", await png(512, 1, true));
  save("mobile/ios/NoteFable/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png", await png(1024));
  // Android adaptive icons expose a 66dp safe circle inside a 108dp layer.
  save("mobile/android/app/src/main/res/drawable-nodpi/quill.png", await png(432, 0.53, true));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
