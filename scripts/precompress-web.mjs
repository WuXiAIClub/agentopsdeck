import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const COMPRESSIBLE_EXTS = new Set(['.js', '.css', '.svg', '.json', '.webmanifest']);
const MIN_BYTES = 1024;

export function precompressDirectory(directory) {
  let processed = 0;
  let written = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile() || !COMPRESSIBLE_EXTS.has(extname(entry.name))) continue;
      const size = statSync(full).size;
      if (size < MIN_BYTES) continue;
      processed += 1;
      const raw = readFileSync(full);
      const br = brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
      if (br.length <= raw.length * 0.9) {
        writeFileSync(`${full}.br`, br);
        written += 1;
      }
      const gz = gzipSync(raw, { level: 9 });
      if (gz.length <= raw.length * 0.9) {
        writeFileSync(`${full}.gz`, gz);
        written += 1;
      }
    }
  };
  walk(directory);
  return { processed, written };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = resolve(process.argv[2] ?? resolve(fileURLToPath(new URL('..', import.meta.url)), 'apps/web/dist/assets'));
  console.log(JSON.stringify(precompressDirectory(dir)));
}
