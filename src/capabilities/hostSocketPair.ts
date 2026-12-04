// Linux socketpair supplies a connected endpoint before a child exists. Both fds start CLOEXEC;
// Bun.spawn duplicates only the child endpoint into its explicit stdio slot.
import { dlopen, FFIType, ptr } from "bun:ffi";
import { closeSync } from "node:fs";

export function hostSocketPair(): { readonly host: number; readonly child: number } {
  const library = dlopen("libc.so.6", { socketpair: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 } });
  const descriptors = new Int32Array([-1, -1]);
  try {
    if (library.symbols.socketpair(1, 0x80001, 0, ptr(descriptors)) !== 0 || descriptors[0]! < 0 || descriptors[1]! < 0) throw new Error("host socketpair unavailable");
    return { host: descriptors[0]!, child: descriptors[1]! };
  } catch (error) {
    for (const fd of descriptors) if (fd >= 0) { try { closeSync(fd); } catch { /* already closed */ } }
    throw error;
  } finally { library.close(); }
}
