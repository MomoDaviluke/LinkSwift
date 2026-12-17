import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const desktopRoot = resolve(__dirname, '..');
const vendorDir = resolve(desktopRoot, 'resources', 'vendor');

const VENDOR_FILES = [
  {
    src: resolve(desktopRoot, 'node_modules/jquery/dist/jquery.min.js'),
    destName: 'jquery.min.js'
  },
  {
    src: resolve(desktopRoot, 'node_modules/sweetalert2/dist/sweetalert2.min.js'),
    destName: 'sweetalert2.min.js'
  },
  {
    src: resolve(desktopRoot, 'node_modules/sweetalert2/dist/sweetalert2.min.css'),
    destName: 'sweetalert2.min.css'
  },
  {
    src: resolve(desktopRoot, 'node_modules/@sweetalert2/theme-dark/dark.min.css'),
    destName: 'sweetalert2-dark.min.css'
  },
  {
    src: resolve(desktopRoot, 'node_modules/js-md5/build/md5.min.js'),
    destName: 'md5.min.js'
  },
  {
    src: resolve(desktopRoot, '../（改）网盘直链下载助手.user.js'),
    destName: 'linkswift.user.js'
  }
];

function fail(message, err) {
  const detail = err instanceof Error ? ` (${err.message})` : '';
  console.error(`[sync-vendor] ${message}${detail}`);
  process.exit(1);
}

try {
  mkdirSync(vendorDir, { recursive: true });
} catch (err) {
  fail(`Failed to create vendor directory: ${vendorDir}`, err);
}

const results = [];

for (const item of VENDOR_FILES) {
  if (!existsSync(item.src)) {
    fail(`Missing source file: ${item.src}`);
  }

  let srcStat;
  try {
    srcStat = statSync(item.src);
  } catch (err) {
    fail(`Failed to stat source file: ${item.src}`, err);
  }

  if (!srcStat.isFile() || srcStat.size <= 0) {
    fail(`Source file is empty or invalid: ${item.src}`);
  }

  const dest = resolve(vendorDir, item.destName);
  try {
    copyFileSync(item.src, dest);
  } catch (err) {
    fail(`Failed to copy ${item.src} -> ${dest}`, err);
  }

  if (!existsSync(dest)) {
    fail(`Failed to verify destination file: ${dest}`);
  }

  let destStat;
  try {
    destStat = statSync(dest);
  } catch (err) {
    fail(`Failed to stat destination file: ${dest}`, err);
  }

  if (!destStat.isFile() || destStat.size <= 0) {
    fail(`Copied file is empty or invalid: ${dest}`);
  }

  if (destStat.size !== srcStat.size) {
    fail(
      `Copied file size mismatch for ${item.destName}: expected ${srcStat.size} bytes, got ${destStat.size} bytes`
    );
  }

  results.push({ name: item.destName, size: destStat.size });
}

console.log(`[sync-vendor] Synced ${results.length} vendor files to ${vendorDir}:`);
for (const entry of results) {
  console.log(`  - ${entry.name} (${entry.size} bytes)`);
}
