// Zip the complete codebase (excluding node_modules, builds, caches).
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';

const OUT_DIR = '/home/z/my-project/download';
const OUT = OUT_DIR + '/snap-chatbot-v2.zip';
mkdirSync(OUT_DIR, { recursive: true });

const excludes = [
  '-x "node_modules/*"',
  '-x "*/node_modules/*"',
  '-x ".wrangler/*"',
  '-x "*/.wrangler/*"',
  '-x "*/dist/*"',
  '-x "*.log"',
  '-x "*/.git/*"',
];
const cmd = `zip -r -q "${OUT}" . ${excludes.join(' ')}`;
if (existsSync(OUT)) execSync(`rm -f "${OUT}"`);
execSync(cmd, { cwd: '/home/z/my-project/snapv2', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const listing = execSync(`unzip -l "${OUT}" | tail -1`, { encoding: 'utf8' }).trim();
const size = execSync(`ls -la "${OUT}" | awk '{print $5}'`).toString().trim();
console.log(listing);
console.log(`size: ${(size / 1024 / 1024).toFixed(1)} MB → ${OUT}`);
