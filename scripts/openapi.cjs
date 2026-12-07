// SPDX-License-Identifier: AGPL-3.0-only
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { build } = require('esbuild');

async function main() {
  await mkdir('.tmp', { recursive: true });
  const temporary = await mkdtemp('.tmp/openapi-');
  try {
    const outfile = join(temporary, 'openapi.mjs');
    await build({ entryPoints: ['scripts/openapi.ts'], bundle: true, outfile, format: 'esm', platform: 'node', packages: 'external' });
    const { generateSpec } = await import(pathToFileURL(outfile).href);
    const output = process.argv[2] ?? 'docs/openapi.json';
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify(await generateSpec(), null, 2) + '\n');
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
