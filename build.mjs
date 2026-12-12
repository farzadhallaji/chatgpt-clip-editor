// Builds the unpacked extension into dist/: bundles the four entry points, copies static files,
// and writes katex-embedded.css (KaTeX CSS with its woff2 fonts inlined) for the editor and exports.
import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const OUT_DIR = 'dist';
const KATEX_DIST = 'node_modules/katex/dist';

await rm(OUT_DIR, { recursive: true, force: true });
await mkdir(OUT_DIR, { recursive: true });

await build({
  entryPoints: {
    content: 'src/capture/content.ts',
    background: 'src/background.ts',
    editor: 'src/editor/main.ts',
    // The editor page's first script, loaded ahead of everything else: see src/editor/themeBoot.ts.
    'theme-boot': 'src/editor/themeBoot.ts',
  },
  bundle: true,
  format: 'iife',
  target: 'chrome120',
  outdir: OUT_DIR,
  sourcemap: false,
  logLevel: 'warning',
});

await cp('static', OUT_DIR, { recursive: true });

// Each KaTeX @font-face lists woff2, woff and ttf sources; keep only woff2, inlined as a data URL,
// so the editor and every exported HTML file render math without network or extra files.
const katexCss = await readFile(`${KATEX_DIST}/katex.min.css`, 'utf8');
const fontSrcPattern = /src:url\(fonts\/([A-Za-z0-9_-]+)\.woff2\) format\("woff2"\)(?:,url\(fonts\/[A-Za-z0-9_.-]+\) format\("[a-z]+"\))*/g;
let replaced = 0;
const fontNames = [...katexCss.matchAll(fontSrcPattern)].map((m) => m[1]);
const fontData = new Map();
for (const name of fontNames) {
  const bytes = await readFile(`${KATEX_DIST}/fonts/${name}.woff2`);
  fontData.set(name, bytes.toString('base64'));
}
const embeddedCss = katexCss.replace(fontSrcPattern, (_match, name) => {
  replaced += 1;
  return `src:url(data:font/woff2;base64,${fontData.get(name)}) format("woff2")`;
});
if (replaced === 0 || embeddedCss.includes('url(fonts/')) {
  throw new Error(`katex-embedded.css: font inlining failed (replaced ${replaced} @font-face sources; leftover relative font URLs remain)`);
}
await writeFile(`${OUT_DIR}/katex-embedded.css`, embeddedCss);
console.log(`built ${OUT_DIR}/ (katex fonts inlined: ${replaced})`);
