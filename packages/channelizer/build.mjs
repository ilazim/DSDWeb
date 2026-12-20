// SPDX-License-Identifier: GPL-3.0-or-later
// Builds kernel/channelizer.c into dist/channelizer.wasm with the pinned emsdk: a standalone module, SIMD, no
// pthreads and no dsd-neo. `node packages/channelizer/build.mjs` (from any directory).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = import.meta.dirname;
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = join(here, 'kernel', 'channelizer.c');
const output = join(here, 'dist', 'channelizer.wasm');

const exportedFunctions = [
  'ch_abi', 'ch_plan_create', 'ch_plan_destroy', 'ch_plan_input_cu8', 'ch_plan_mask',
  'ch_plan_load_cu8', 'ch_plan_forward', 'ch_plan_output', 'ch_plan_spectrum', 'ch_plan_extract',
];

export function kernelUpToDate() {
  return existsSync(output) && statSync(output).mtimeMs >= Math.max(statSync(source).mtimeMs, statSync(import.meta.filename).mtimeMs);
}

export function emsdkAvailable() {
  const sdk = resolve(process.env.EMSDK ?? join(root, '.tools', 'emsdk'));
  return existsSync(join(sdk, 'upstream', 'emscripten', 'emscripten-version.txt'));
}

export function buildKernel() {
  const sdk = resolve(process.env.EMSDK ?? join(root, '.tools', 'emsdk'));
  const em = join(sdk, 'upstream', 'emscripten');
  if (!existsSync(join(em, 'emscripten-version.txt'))) {
    throw new Error(`Emscripten not found at ${em}; set EMSDK or use tools/setup-toolchain.ps1`);
  }
  const pinned = readFileSync(join(root, 'tools', 'emsdk-version'), 'utf8').trim();
  const version = JSON.parse(readFileSync(join(em, 'emscripten-version.txt'), 'utf8'));
  if (version !== pinned) throw new Error(`Emscripten ${pinned} required, found ${version}`);
  const env = {
    ...process.env,
    EMSDK: sdk,
    EM_CONFIG: process.env.EM_CONFIG || join(sdk, '.emscripten'),
    EM_CACHE: process.env.EM_CACHE || join(root, 'build', 'emscripten-cache'),
    PATH: [em, process.env.PATH].join(delimiter),
  };
  mkdirSync(join(here, 'dist'), { recursive: true });
  const emcc = join(em, process.platform === 'win32' ? 'emcc.exe' : 'emcc');
  const temporary = join(here, 'dist', `channelizer-${process.pid}.wasm`);
  const args = [
    source, '-o', temporary, '-O3', '-msimd128', '-fno-math-errno', '--no-entry',
    '-sSTANDALONE_WASM=1', '-sFILESYSTEM=0', '-sINITIAL_MEMORY=16MB',
    '-sSTACK_SIZE=64KB', '-sERROR_ON_UNDEFINED_SYMBOLS=1',
    `-sEXPORTED_FUNCTIONS=${exportedFunctions.map(name => `_${name}`).join(',')}`,
  ];
  try {
    const result = spawnSync(emcc, args, { cwd: root, env, encoding: 'utf8', stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`emcc failed (${result.status ?? result.signal})`);
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(temporary)));
    if (imports.length) throw new Error(`Unexpected channelizer WASM imports: ${JSON.stringify(imports)}`);
    renameSync(temporary, output);
  } finally {
    rmSync(temporary, { force: true });
  }
  return output;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  console.log(`Channelizer kernel: ${buildKernel()}`);
}
