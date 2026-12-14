onmessage = async ({ data: { mode, seconds } }) => {
  try {
    const { default: create } = await import(`/build/wasm/rtl-a/${mode}.mjs`);
    const print = line => postMessage({ line });
    const mod = await create({ print, printErr: print });
    const exit = mode === 'jspi' ? await mod._run_counter_test(2_400_000, seconds * 1000)
      : await mod.ccall('run_counter_test', 'number', ['number', 'number'], [2_400_000, seconds * 1000], { async: true });
    postMessage({ exit });
  } catch (error) {
    postMessage({ error: String(error) });
  }
};
