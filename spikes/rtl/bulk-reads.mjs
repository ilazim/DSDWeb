const blockBytes = 32_768;

// Keep overlapped WinUSB requests in flight; consume completions in submission order.
export function createBulkReader(rtl, depth = 8) {
  const pending = [];
  let activeRead;
  function refill() {
    while (pending.length < depth) {
      pending.push(rtl.com.device.transferIn(1, blockBytes).then(
        transfer => ({ transfer, completedAt: performance.now() }), error => ({ error }),
      ));
    }
  }
  return {
    async read() {
      refill();
      activeRead = pending.shift();
      const { transfer, completedAt, error } = await activeRead;
      activeRead = undefined;
      if (error) throw error;
      if (transfer.status !== 'ok') throw new Error(`USB sample transfer: ${transfer.status}`);
      return { bytes: new Uint8Array(transfer.data.buffer, transfer.data.byteOffset, transfer.data.byteLength), completedAt };
    },
    async drain() {
      // All promises settle to a result, including transfer failures. Do not short-circuit the drain.
      await Promise.all([activeRead, ...pending.splice(0)]);
    },
  };
}
