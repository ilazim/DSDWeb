// SPDX-License-Identifier: GPL-3.0-or-later
// Assemble a portable host from already built, pinned local artifacts. No downloads or installs.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, cp, lstat, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = dirname(fileURLToPath(import.meta.url));
const repo = resolve(source, '../..');
const require = createRequire(import.meta.url);
const modules = join(repo, 'node_modules', '.pnpm');

async function *files(directory) {
  const entries = await readdir(directory);
  for (const name of entries.sort()) {
    const path = join(directory, name);
    const entry = await lstat(path);
    if (entry.isDirectory()) yield* files(path);
    else if (entry.isFile()) yield path;
    else throw new Error('Package output must contain only regular files and directories.');
  }
}

async function hash(file) {
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(file)) digest.update(bytes);
  return digest.digest('hex');
}

const [platform, output, runner, bridge, decoder, library, web, fixtures, nativeNotices, ...extra] = process.argv.slice(2);
if (!['linux-x64', 'windows-x64'].includes(platform) || ![output, runner, bridge, decoder, library, web, fixtures, nativeNotices].every(Boolean) || extra.length) {
  console.error('Usage: node server/lan/package.mjs <linux-x64|windows-x64> <new-dir> <runner> <bridge> <decoder> <runtime-library-dir> <web-build> <pinned-iq-fixtures> <native-notice-dir>');
  process.exit(2);
}

const out = join(await realpath(dirname(resolve(output))), basename(resolve(output)));
const windows = platform === 'windows-x64';
const suffix = windows ? '.exe' : '';
const bin = join(out, 'bin');
const lib = windows ? bin : join(out, 'lib');
const cli = [runner, bridge, decoder];
for (const file of [...cli, join(fixtures, 'dmr_voice_synth.iq.json'), join(fixtures, 'dmr_voice_synth.iq')]) {
  if (!(await stat(file)).isFile()) throw new Error('Package input must be a regular file.');
}
for (const directory of [library, web, fixtures, nativeNotices]) {
  const absolute = await realpath(directory);
  const nested = relative(absolute, out);
  if (!nested || (!isAbsolute(nested) && nested !== '..' && !nested.startsWith(`..${sep}`))) {
    throw new Error('Choose a package directory outside its inputs.');
  }
}
const libraries = (await readdir(library)).filter((name) => windows ? /\.dll$/i.test(name) : /\.so(?:\.\d+)*$/.test(name));
if (!libraries.length) throw new Error('Supply a private native runtime library staging directory.');

// Match Vite's asset output, without fixing any content hashes or parsing minified code.
const assets = await readdir(join(web, 'assets')).catch(() => []);
const workers = assets.filter((name) => /^channelizer\.worker-[\w-]+\.js$/.test(name));
const kernels = assets.filter((name) => /^channelizer-[\w-]+\.wasm$/.test(name));
if (workers.length !== 1 || kernels.length !== 1) {
  throw new Error('The web build must contain one channelizer worker and kernel. Run pnpm build:engine (or build:kernel for the channelizer), then rebuild the web app into an empty directory.');
}
for (const asset of ['index.html', 'engine/dsd-neo.mjs', 'engine/dsd-neo.wasm', 'engine/dsd-neo-voice.mjs',
  'engine/dsd-neo-voice.wasm', `assets/${workers[0]}`, `assets/${kernels[0]}`]) {
  const info = await lstat(join(web, asset)).catch(() => undefined);
  if (!info?.isFile() || !info.size) throw new Error(`Missing or invalid browser build input: ${asset}`);
}
const worker = await readFile(join(web, 'assets', workers[0]), 'utf8');
if (!worker.includes(kernels[0])) throw new Error('The built channelizer worker does not reference its bundled kernel. Rebuild the web app into an empty directory.');
const kernel = await readFile(join(web, 'assets', kernels[0]));
if (!WebAssembly.validate(kernel)) throw new Error('The bundled channelizer kernel is not a valid WebAssembly module.');

await mkdir(out, { mode: 0o700 });
await mkdir(bin);
if (!windows) await mkdir(lib);
await mkdir(join(out, 'fixtures'));
await mkdir(join(out, 'licenses'));
for (const [index, name] of ['dsdweb-headless', 'dsdweb-bridge', 'dsd-neo'].entries()) {
  const target = join(bin, name + suffix);
  await copyFile(cli[index], target);
  await chmod(target, 0o755);
}
for (const name of libraries) await copyFile(join(library, name), join(lib, name));
await cp(web, join(out, 'web'), { recursive: true, filter: async (path) => {
  if ((await lstat(path)).isSymbolicLink() || /\.(?:pem|key|pfx|p12|conf)$/i.test(path)) {
    throw new Error('Use only an unmodified Vite app build as the public package input.');
  }
  return true;
} });
for (const name of ['dmr_voice_synth.iq.json', 'dmr_voice_synth.iq']) await copyFile(join(fixtures, name), join(out, 'fixtures', name));
for (const name of ['receiver-host.mjs', 'host.html']) await copyFile(join(source, name), join(out, name));
await copyFile(join(source, 'PACKAGE.md'), join(out, 'README.md'));
for (const name of ['provision-hosted.md', 'hosted-mailbox.md', 'hosted-integration.md', 'source-evidence.md']) {
  await copyFile(join(source, name), join(out, name));
}
await cp(join(source, 'service', windows ? 'windows' : 'linux'), join(out, 'service'), { recursive: true });
await copyFile(join(repo, 'LICENSE'), join(out, 'licenses', 'DSDWeb.txt'));
await copyFile(join(repo, 'LICENSES', 'gorilla-websocket-BSD-2-Clause.txt'), join(out, 'licenses', 'gorilla-websocket-BSD-2-Clause.txt'));
await copyFile(join(repo, 'LICENSE'), join(out, 'licenses', 'LICENSE'));
await copyFile(join(repo, 'THIRD_PARTY_NOTICES.md'), join(out, 'licenses', 'THIRD_PARTY_NOTICES.md'));
await cp(join(repo, 'LICENSES'), join(out, 'licenses', 'LICENSES'), { recursive: true });
await cp(nativeNotices, join(out, 'licenses', 'native'), { recursive: true, dereference: true });
await cp(join(repo, 'server', 'patches', 'dsd-neo'), join(out, 'licenses', 'native-patches'), { recursive: true });

const esbuild = require(join(modules, 'esbuild@0.27.7', 'node_modules', 'esbuild'));
esbuild.buildSync({ entryPoints: [join(source, 'host-page.ts')], bundle: true, format: 'iife', outfile: join(out, 'host-page.js') });
esbuild.buildSync({ entryPoints: [join(source, 'host-runner.ts')], bundle: true, platform: 'node', format: 'esm',
  external: ['@playwright/test'], outfile: join(out, 'host-runner.mjs') });
esbuild.buildSync({ entryPoints: [join(source, 'provision-hosted.ts')], bundle: true, platform: 'node', format: 'esm',
  outfile: join(out, 'provision-hosted.mjs') });
for (const name of ['playwright', 'playwright-core']) {
  await cp(join(modules, `${name}@1.58.2`, 'node_modules', name), join(out, 'node_modules', name), { recursive: true, dereference: true });
}
await mkdir(join(out, 'node_modules', '@playwright'));
await cp(join(modules, '@playwright+test@1.58.2', 'node_modules', '@playwright', 'test'),
  join(out, 'node_modules', '@playwright', 'test'), { recursive: true, dereference: true });
const manifest = [];
for await (const path of files(out)) {
  const name = relative(out, path).split(sep).join('/');
  if (/[\\\r\n]/.test(name)) throw new Error('Package paths must be representable in SHA256SUMS.');
  manifest.push(`${await hash(path)}  ${name}`);
}
await writeFile(join(out, 'SHA256SUMS'), manifest.join('\n') + '\n', { flag: 'wx' });
console.log(`Staged ${platform} headless host: ${basename(out)} (${manifest.length} files).`);
