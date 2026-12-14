// SPDX-License-Identifier: GPL-3.0-or-later
const engineUrl = '/packages/engine/dist/browser/dsd-neo.mjs';
const { default: createDsdNeo } = await import(/* @vite-ignore */ engineUrl);

window.decodeWav = async (fixture, mode) => {
  const response = await fetch(`/build/test-results/wav/${fixture}.wav`);
  if (!response.ok) throw new Error(`${fixture}: HTTP ${response.status}`);
  const log = [];
  let pcmBytes = 0;
  let nonzero = false;
  let onExit;
  let onAbort;
  const exited = new Promise((resolve, reject) => { onExit = resolve; onAbort = reject; });
  const decoder = await createDsdNeo({
    noExitRuntime: false,
    print: (text) => log.push(text),
    printErr: (text) => log.push(text),
    stdout: (byte) => { pcmBytes++; nonzero ||= byte !== 0; },
    onExit,
    onAbort,
  });
  const input = '/work/input.wav';
  decoder.FS.mkdir('/work');
  decoder.FS.chdir('/work');
  decoder.FS.writeFile(input, new Uint8Array(await response.arrayBuffer()));
  try {
    decoder.callMain(['--frontend', 'none', mode, '-o', '-', '-i', input]);
  } catch (error) {
    if (error?.name !== 'ExitStatus') throw error;
  }
  const exit = await exited;
  return { exit, pcmBytes, nonzero, log: log.join('\n').replace(/\x1b\[[0-9;]*m/g, '') };
};
