// Goober64 CPU recompiler host: compiles the WebAssembly modules the core generates for
// hot blocks of game code and installs their functions in the core's function table,
// where the core calls them directly. Used by the emulation worker and tools/*.mjs.

export function makeJitHost() {
  let ex = null, memory = null;
  const stats = { modules: 0, functions: 0, ms: 0, failures: 0 };
  return {
    stats,
    /** Call once the core is instantiated. */
    attach(exports, mem) { ex = exports; memory = mem; },
    imports: {
      g64_jit_compile(ptr, len, n) {
        if (!ex) return 0;
        const t0 = performance.now();
        try {
          const bytes = new Uint8Array(memory.buffer, ptr, len).slice();
          const mod = new WebAssembly.Module(bytes);
          const inst = new WebAssembly.Instance(mod, { env: { memory, exec: ex.g64_jit_exec, icache: ex.g64_jit_icache } });
          const table = ex.__indirect_function_table;
          const first = table.grow(n);
          for (let i = 0; i < n; i++) table.set(first + i, inst.exports['f' + i]);
          stats.modules++; stats.functions += n; stats.bytes = (stats.bytes || 0) + len; stats.ms += performance.now() - t0;
          return first;
        } catch (err) {
          stats.failures++;
          if (stats.failures < 3) console.error('[goober64 jit]', err);
          return 0;
        }
      },
    },
  };
}
