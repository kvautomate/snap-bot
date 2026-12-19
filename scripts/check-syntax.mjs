// Parse-check every JS source with esbuild (catches syntax errors early).
import { build } from 'esbuild';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const roots = ['packages/shared/src', 'packages/runtime/src', 'packages/control/src'];
let failed = 0;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(js|mjs)$/.test(name)) out.push(p);
  }
  return out;
}

const files = roots.flatMap((r) => walk(r));
for (const f of files) {
  try {
    await build({
      entryPoints: [f],
      bundle: false,
      write: false,
      logLevel: 'silent',
      format: 'esm',
      target: 'es2022',
    });
    console.log('ok  ', f);
  } catch (e) {
    failed++;
    console.error('FAIL', f);
    console.error(String(e.message).slice(0, 800));
  }
}
if (failed) {
  console.error(`\n${failed} file(s) failed to parse`);
  process.exit(1);
}
console.log(`\nAll ${files.length} files parse cleanly`);
