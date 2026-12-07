// SPDX-License-Identifier: AGPL-3.0-only
const { createRequire } = require('node:module');
const { mkdir, writeFile } = require('node:fs/promises');
const { dirname, resolve } = require('node:path');
const { build } = require('esbuild');
const localRequire = createRequire(resolve('node_modules/@cloudflare/vitest-plugin/package.json'));
const { Miniflare, convertV4MiniflareOptions } = localRequire('miniflare');

async function main() {
  const { outputFiles: [bundle] } = await build({
    entryPoints: ['src/worker.ts'], bundle: true, write: false, format: 'esm', platform: 'neutral',
    external: ['cloudflare:*'],
  });
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundle.text, compatibilityDate: '2026-11-13',
    durableObjects: { MONITORING: { className: 'MonitoringContext', useSQLite: true } },
  }));
  try {
    const response = await worker.dispatchFetch('https://irisbeat.example/api/v1/openapi.json');
    if (!response.ok) throw new Error('OpenAPI generation returned HTTP ' + response.status);
    const spec = await response.json();
    const output = process.argv[2] ?? 'docs/openapi.json';
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify(spec, null, 2) + '\n');
  } finally {
    await worker.dispose();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
