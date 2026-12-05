// Goober64 helper thread: runs the same Wasm module on the shared memory, with its
// own stack and thread-local block, then enters a worker loop that never returns
// (an angrylion scanline worker, or the asynchronous RDP thread).
self.onmessage = async (e) => {
  const { module, memory, entry, id, stackTop, tls } = e.data;
  const { exports: x } = await WebAssembly.instantiate(module, { env: { memory, g64_now: () => performance.now(), g64_hle_flush: () => {}, g64_hle_present: () => 0, g64_jit_compile: () => 0 } });
  x.__stack_pointer.value = stackTop;
  x.__wasm_init_tls(tls);
  self.postMessage({ type: 'started', entry, id });
  if (entry === 'rdp') x.g64_rdp_thread_main();
  else x.g64_pool_worker_main(id);
};
