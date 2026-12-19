// Build the tenant runtime as ONE esm module (for API script upload by the
// deploy service) and embed it, plus the runtime schema SQL, into the control
// plane as a module (control/src/runtime-bundle.js).
import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';

const RUNTIME_ENTRY = 'packages/runtime/src/index.js';
const OUT = 'packages/control/src/runtime-bundle.js';

// Workers nodejs_compat serves node builtins at runtime; esbuild just needs
// bare specifiers rewritten to `node:` and marked external.
const nodeBuiltinsPlugin = {
  name: 'node-builtins',
  setup(b) {
    b.onResolve({ filter: /^(events|net|tls|dns|fs|path|crypto|util|stream|zlib|buffer|http|https|os|url|assert|querystring|string_decoder|readable-stream|process|timers|perf_hooks|worker_threads|async_hooks|module|v8|child_process|tty|sys|constants)$/ }, (args) => ({
      path: 'node:' + args.path,
      external: true,
    }));
    b.onResolve({ filter: /^node:/ }, () => ({ external: true }));
    b.onResolve({ filter: /^cloudflare:/ }, () => ({ external: true }));
  },
};

const result = await build({
  entryPoints: [RUNTIME_ENTRY],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'neutral',
  conditions: ['worker', 'node', 'require', 'default'],
  mainFields: ['worker', 'module', 'main'],
  write: false,
  minify: false,
  external: ['cloudflare:workflows'],
  loader: { '.sql': 'text' },
  plugins: [nodeBuiltinsPlugin],
  logLevel: 'info',
});

const code = result.outputFiles[0].text;
const schema = await readFile('packages/runtime/schema.sql', 'utf8');

const js = `// GENERATED FILE — do not edit. npm run build:runtime regenerates it.
// RUNTIME_BUNDLE: the complete tenant Worker (packages/runtime) as one ES module,
// uploaded verbatim by the control-plane deploy service into any Cloudflare account.
export const RUNTIME_BUNDLE = ${JSON.stringify(code)};
export const RUNTIME_SCHEMA_SQL = ${JSON.stringify(schema)};
`;

await writeFile(OUT, js);
const kb = Math.round(code.length / 1024);
console.log(`runtime bundle: ${kb} KB (${result.outputFiles[0].path ? 'esbuild ok' : 'ok'}), schema ${Math.round(schema.length / 1024)} KB → ${OUT}`);
