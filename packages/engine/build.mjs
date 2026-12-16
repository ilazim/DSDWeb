// SPDX-License-Identifier: GPL-3.0-or-later
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync, copyFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const build = join(root, 'build', 'wasm');
const dist = join(import.meta.dirname, 'dist');
const sdk = resolve(process.env.EMSDK ?? join(root, '.tools', 'emsdk'));
const em = join(sdk, 'upstream', 'emscripten');
const windows = process.platform === 'win32';
const pinnedVersion = readFileSync(join(root, 'tools', 'emsdk-version'), 'utf8').trim();
const env = {
  ...process.env,
  EMSDK: sdk,
  EM_CONFIG: process.env.EM_CONFIG || join(sdk, '.emscripten'),
  EM_CACHE: process.env.EM_CACHE || join(root, 'build', 'emscripten-cache'),
  PATH: [em, process.env.PATH].join(delimiter),
};

function run(command, args, { cwd = root, capture = false } = {}) {
  const result = spawnSync(command, args, {
    cwd, env, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${result.status ?? result.signal})`);
  return result.stdout?.trim();
}

function git(args, cwd = root) {
  return run('git', args, { cwd, capture: true });
}

function emRun(name, args) {
  run(join(em, name + (windows ? '.exe' : '')), args);
}

function cmakePath(path) {
  return path.replaceAll('\\', '/');
}

function configure(source, binary, flags) {
  emRun('emcmake', ['cmake', '-S', source, '-B', binary, '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release', ...flags]);
}

function fingerprint(...inputs) {
  const hash = createHash('sha256');
  for (const input of inputs) hash.update(input).update('\0');
  return hash.digest('hex');
}

if (!existsSync(join(em, 'emscripten-version.txt'))) {
  throw new Error(`Emscripten not found at ${em}; set EMSDK or use tools/setup-toolchain.ps1`);
}
const sdkVersion = JSON.parse(readFileSync(join(em, 'emscripten-version.txt'), 'utf8'));
if (sdkVersion !== pinnedVersion) throw new Error(`Emscripten ${pinnedVersion} required, found ${sdkVersion}`);

const buildScript = readFileSync(fileURLToPath(import.meta.url));
const toolchain = fingerprint(buildScript, process.platform, process.arch, sdk, pinnedVersion, root);
const stage = join(build, 'src');
mkdirSync(stage, { recursive: true });

function dependency(name, inputs, prepare, compile) {
  const checkout = join(root, 'third_party', name);
  const pin = git(['ls-files', '--stage', '--', `third_party/${name}`]).split(/\s+/)[1];
  if (!existsSync(join(checkout, '.git')) || git(['rev-parse', 'HEAD'], checkout) !== pin) {
    throw new Error(`${name}: run git submodule update --init --recursive to check out ${pin}`);
  }

  const key = fingerprint(toolchain, pin, ...inputs);
  const source = join(stage, name);
  const binary = join(build, name);
  const stamp = join(binary, '.inputs');
  if (!existsSync(stamp) || readFileSync(stamp, 'utf8') !== key || !existsSync(join(source, 'CMakeLists.txt'))) {
    rmSync(source, { recursive: true, force: true });
    rmSync(binary, { recursive: true, force: true });
    mkdirSync(source, { recursive: true });
    mkdirSync(binary, { recursive: true });
    const archive = join(binary, 'source.tar');
    git(['archive', '--format=tar', `--output=${archive}`, pin], checkout);
    run('cmake', ['-E', 'tar', 'xf', archive], { cwd: source });
    rmSync(archive);
    prepare(source, binary);
    writeFileSync(stamp, key);
  }
  compile(binary);
  return key;
}

function library(name, flags, target = [], prepareSource = () => {}) {
  const prefix = join(build, 'prefix', name);
  const key = dependency(name, [], (source, binary) => {
    rmSync(prefix, { recursive: true, force: true });
    prepareSource(source, binary);
    configure(source, binary, [`-DCMAKE_INSTALL_PREFIX=${cmakePath(prefix)}`, ...flags]);
  }, (binary) => {
    run('cmake', ['--build', binary, ...target]);
    run('cmake', ['--install', binary]);
  });
  return { key, prefix: cmakePath(prefix) };
}

const mbe = library('mbelib-neo', [
  '-DMBELIB_BUILD_TESTS=OFF', '-DMBELIB_BUILD_EXAMPLES=OFF', '-DMBELIB_ENABLE_NATIVE=OFF',
  '-DMBELIB_ENABLE_HARDENING=OFF', '-DMBELIB_ENABLE_SIMD=ON', '-DCMAKE_C_FLAGS=-msimd128 -pthread',
]);
const snd = library('libsndfile', [
  '-DBUILD_SHARED_LIBS=OFF', '-DBUILD_PROGRAMS=OFF', '-DBUILD_EXAMPLES=OFF', '-DBUILD_TESTING=OFF',
  '-DENABLE_EXTERNAL_LIBS=OFF', '-DENABLE_MPEG=OFF', '-DENABLE_CPACK=OFF', '-DENABLE_PACKAGE_CONFIG=ON',
  '-DINSTALL_MANPAGES=OFF', '-DBUILD_REGTEST=OFF', '-DCMAKE_POLICY_VERSION_MINIMUM=3.5', '-DCMAKE_C_FLAGS=-pthread',
]);
const generator = cmakePath(join(build, 'codec2', 'generate_codebook.cjs'));
const codec = library('codec2', [
  '-DBUILD_SHARED_LIBS=OFF', `-DCODEC2_NODE=${cmakePath(process.execPath)}`, `-DCODEC2_GENERATOR=${generator}`,
  '-DCMAKE_C_FLAGS=-pthread -msimd128',
], ['--target', 'codec2'], (source) => {
  emRun('emcc', [join(source, 'src', 'generate_codebook.c'), '-O2', '-sNODERAWFS=1', '-sENVIRONMENT=node', '-o', generator]);
  const path = join(source, 'src', 'CMakeLists.txt');
  const upstream = readFileSync(path, 'utf8');
  const crossCompileGenerator = /if\(CMAKE_CROSSCOMPILING\).*?else\(CMAKE_CROSSCOMPILING\)/s;
  if (!crossCompileGenerator.test(upstream)) throw new Error('Codec2 codebook generator setup moved');
  // Run the upstream generator under Node instead of building a host executable.
  writeFileSync(path, upstream.replace(crossCompileGenerator, () => `if(CMAKE_CROSSCOMPILING)
    set(codebook_command "\${CODEC2_NODE}" "\${CODEC2_GENERATOR}")
    set(codebook_dependency "\${CODEC2_GENERATOR}")
else(CMAKE_CROSSCOMPILING)`)
    .replaceAll('COMMAND generate_codebook ', 'COMMAND ${codebook_command} ')
    .replaceAll('DEPENDS generate_codebook ', 'DEPENDS ${codebook_dependency} '));
});

const nodeFlags = [
  '-pthread', '-sPTHREAD_POOL_SIZE=12', '-sINITIAL_MEMORY=512MB', '-sALLOW_MEMORY_GROWTH=1',
  '-sMAXIMUM_MEMORY=2GB', '-sSTACK_SIZE=4MB', '-sDEFAULT_PTHREAD_STACK_SIZE=2MB', '-sNODERAWFS=1',
  '-sEXIT_RUNTIME=1', '-sENVIRONMENT=node,worker', '-sPROXY_TO_PTHREAD=1', '-fexceptions',
];
const browserFlags = [
  '-O3', '-pthread', '-fexceptions', '-sPTHREAD_POOL_SIZE=8', '-sINITIAL_MEMORY=256MB', '-sALLOW_MEMORY_GROWTH=1',
  '-sMAXIMUM_MEMORY=2GB', '-sSTACK_SIZE=4MB', '-sDEFAULT_PTHREAD_STACK_SIZE=2MB', '-sENVIRONMENT=web,worker,node',
  '-sPROXY_TO_PTHREAD=1', '-sEXIT_RUNTIME=1', '-sMODULARIZE=1', '-sEXPORT_ES6=1', '-sEXPORT_NAME=createDsdNeo',
  '-sINVOKE_RUN=0', '-sEXPORTED_RUNTIME_METHODS=callMain,FS,HEAPU8', '-sFORCE_FILESYSTEM=1',
];
const voiceFlags = browserFlags.map(flag => flag === '-sPTHREAD_POOL_SIZE=8' ? '-sPTHREAD_POOL_SIZE=2'
  : flag === '-sINITIAL_MEMORY=256MB' ? '-sINITIAL_MEMORY=64MB' : flag);
const patchDir = join(root, 'patches', 'dsd-neo');
const patches = readdirSync(patchDir).filter((file) => file.endsWith('.patch')).sort().map((file) => join(patchDir, file));
const fixtureSource = join(root, 'tests', 'm17-key-fixture.c');
const dmrFixtureSource = join(root, 'tests', 'dmr-multi-decoder-fixture.c');
const testDist = cmakePath(join(dist, 'test'));
dependency('dsd-neo', [mbe.key, snd.key, codec.key, ...patches.map((path) => readFileSync(path))], (source, binary) => {
  // Give git apply its own root so it cannot interpret paths relative to the enclosing repo.
  git(['init', '--quiet'], source);
  git(['fetch', '--quiet', '--depth=1', join(root, 'third_party', 'dsd-neo'), 'HEAD'], source);
  git(['update-ref', '--no-deref', 'HEAD', 'FETCH_HEAD'], source);
  for (const patch of patches) git(['apply', patch], source);
  rmSync(dist, { recursive: true, force: true });
  // Share all protocol libraries and compile the browser CLI sources once for both variants.
  appendFileSync(join(source, 'apps', 'dsd-cli', 'CMakeLists.txt'), `
add_library(dsd-neo-browser-cli OBJECT "$<TARGET_PROPERTY:dsd-neo,SOURCES>")
target_include_directories(dsd-neo-browser-cli PRIVATE "$<TARGET_PROPERTY:dsd-neo,INCLUDE_DIRECTORIES>")
target_compile_definitions(dsd-neo-browser-cli PRIVATE
    "$<FILTER:$<TARGET_PROPERTY:dsd-neo,COMPILE_DEFINITIONS>,EXCLUDE,^DSD_CLI_HAS_API=>" DSD_CLI_HAS_API=1)
target_link_libraries(dsd-neo-browser-cli PRIVATE "$<TARGET_PROPERTY:dsd-neo,LINK_LIBRARIES>" dsd-neo_api)
foreach(browser_target IN ITEMS dsd-neo-browser dsd-neo-voice)
    add_executable(\${browser_target})
    target_link_libraries(\${browser_target} PRIVATE dsd-neo-browser-cli "$<TARGET_PROPERTY:dsd-neo,LINK_LIBRARIES>" dsd-neo_api)
    set_target_properties(\${browser_target} PROPERTIES SUFFIX .mjs
        RUNTIME_OUTPUT_DIRECTORY "${cmakePath(join(dist, 'browser'))}")
endforeach()
target_link_options(dsd-neo-browser PRIVATE ${browserFlags.join(' ')})
target_link_options(dsd-neo-voice PRIVATE ${voiceFlags.join(' ')})
target_link_options(dsd-neo PRIVATE ${nodeFlags.join(' ')})
set_target_properties(dsd-neo-browser PROPERTIES OUTPUT_NAME dsd-neo)
 set_target_properties(dsd-neo PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${cmakePath(join(dist, 'node'))}")
add_executable(dsd-web-m17-fixture "${cmakePath(fixtureSource)}")
target_include_directories(dsd-web-m17-fixture PRIVATE
    "\${PROJECT_SOURCE_DIR}/src/protocol/m17" "\${PROJECT_SOURCE_DIR}/tests/protocol/m17/fixtures")
target_link_libraries(dsd-web-m17-fixture PRIVATE dsd-neo_proto_m17 dsd-neo_crypto)
target_link_options(dsd-web-m17-fixture PRIVATE -pthread -sNODERAWFS=1 -sENVIRONMENT=node -sEXIT_RUNTIME=1)
set_target_properties(dsd-web-m17-fixture PROPERTIES SUFFIX .cjs RUNTIME_OUTPUT_DIRECTORY "${testDist}")
add_executable(dsd-web-dmr-fixture "${cmakePath(dmrFixtureSource)}"
    "\${PROJECT_SOURCE_DIR}/tests/test_support/dmr_bptc_test_encoder.c"
    "\${PROJECT_SOURCE_DIR}/tests/test_support/dmr_rs_test_encoder.c")
target_include_directories(dsd-web-dmr-fixture PRIVATE "\${PROJECT_SOURCE_DIR}/tests/test_support" "\${PROJECT_SOURCE_DIR}/tests/protocol/dmr")
target_link_libraries(dsd-web-dmr-fixture PRIVATE dsd-neo_fec dsd-neo_core dsd-neo_crypto dsd-neo_platform)
target_link_options(dsd-web-dmr-fixture PRIVATE -pthread -sNODERAWFS=1 -sENVIRONMENT=node -sEXIT_RUNTIME=1)
set_target_properties(dsd-web-dmr-fixture PROPERTIES SUFFIX .cjs RUNTIME_OUTPUT_DIRECTORY "${testDist}")
`);
  const prefixes = [mbe.prefix, snd.prefix, codec.prefix].join(';');
  configure(source, binary, [
    `-DCMAKE_PREFIX_PATH=${prefixes}`, `-DCMAKE_FIND_ROOT_PATH=${prefixes}`,
    `-Dmbe-neo_DIR=${mbe.prefix}/lib/cmake/mbe-neo`, `-DSndFile_DIR=${snd.prefix}/lib/cmake/SndFile`,
    '-DBUILD_TESTING=OFF', '-DDSD_ENABLE_TERMINAL_UI=OFF', '-DDSD_ENABLE_QT_UI=OFF', '-DDSD_ENABLE_API=ON',
    '-DDSD_ENABLE_RTLSDR=OFF', '-DDSD_ENABLE_SOAPYSDR=OFF', '-DDSD_ENABLE_AIRSPY=OFF',
    '-DDSD_FORCE_RADIO_PIPELINE=ON', '-DDSD_AUDIO_BACKEND=none', '-DCMAKE_DISABLE_FIND_PACKAGE_CODEC2=OFF',
    '-DCMAKE_DISABLE_FIND_PACKAGE_CURL=ON', '-DCMAKE_DISABLE_FIND_PACKAGE_EXPAT=ON', '-DCMAKE_DISABLE_FIND_PACKAGE_Libusb=ON',
    '-DDSD_ENABLE_NATIVE=OFF', '-DDSD_ENABLE_HARDENING=OFF', '-DDSD_WARNINGS_AS_ERRORS=OFF',
    `-DDSD_WEB_CRYPTO_TESTS=${testDist}`,
    '-DCMAKE_C_FLAGS=-pthread -msimd128 -fexceptions', '-DCMAKE_CXX_FLAGS=-pthread -msimd128 -fexceptions',
  ]);
}, (binary) => {
  const testTargets = ['dsd-web-test-aes_ofb', 'dsd-web-test-des', 'dsd-web-test-rc4', 'dsd-web-m17-fixture', 'dsd-web-dmr-fixture'];
  const entries = [['node', 'dsd-neo.js'], ['browser', 'dsd-neo.mjs'], ['browser', 'dsd-neo-voice.mjs'],
    ...testTargets.map(name => ['test', `${name}.cjs`])];
  for (const [directory, entry] of entries) {
    // CMake tracks the JS link output. Re-link if its companion wasm was removed.
    if (!existsSync(join(dist, directory, entry.replace(/\.[^.]+$/, '.wasm')))) {
      rmSync(join(dist, directory, entry), { force: true });
    }
  }
  run('cmake', ['--build', binary, '--target', 'dsd-neo', 'dsd-neo-browser', 'dsd-neo-voice', ...testTargets, '--', '-k', '0']);
});
copyFileSync(join(import.meta.dirname, 'dist-package.json'), join(dist, 'node', 'package.json'));
console.log(`Engine artifacts: ${dist}`);
