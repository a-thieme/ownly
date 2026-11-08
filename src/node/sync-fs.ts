/** Synchronous-callback filesystem bridge for Go/WASM.
 * Install before wasm_exec.js: its default filesystem only handles output,
 * while the native Node app also needs real directory/keychain file I/O.
 */
import fs from 'node:fs';

type Callback = (err: NodeJS.ErrnoException | null, value?: unknown) => void;

/**
 * Wrap a synchronous operation in the callback shape Go expects.
 *
 * `value` is passed as `args[1]`, matching what `fsCall` reads back.
 */
function sync<T>(fn: () => T, cb: Callback): void {
  let value: T;
  try {
    value = fn();
  } catch (e) {
    cb(e as NodeJS.ErrnoException);
    return;
  }
  // Go reads args[0] as the error and args[1] as the result. Node's
  // `write`/`read` callbacks pass `(err, bytesRead, buffer)`; the byte count
  // is what Go wants, and it lands in args[1]. `stat`/`fstat` pass the stats
  // object, also args[1].
  cb(null, value);
}

/**
 * Build the `fs` object the Go/WASM runtime expects.
 *
 * The returned object keeps Node's real `fs` module as its prototype so any
 * method this shim does not override still works, while the overridden ones
 * complete synchronously.
 */
export function createSyncFs(): typeof fs {
  const shim: any = Object.create(fs);

  // --- output ------------------------------------------------------------
  // Go's `fsCall("write", fd, buf, offset, length, position, cb)` expects the
  // byte count back in args[1].
  shim.write = (
    fd: number,
    buf: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
    cb: Callback,
  ) => {
    sync(() => {
      const nodeBuf = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
      if (position === null || position === undefined) {
        return fs.writeSync(fd, nodeBuf, offset, length);
      }
      return fs.writeSync(fd, nodeBuf, offset, length, position);
    }, cb);
  };

  shim.writeSync = (
    fd: number,
    buf: Uint8Array | string,
    offset?: number,
    length?: number,
    position?: number | null,
  ) => {
    const nodeBuf =
      typeof buf === 'string'
        ? Buffer.from(buf)
        : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
    if (offset === undefined) return fs.writeSync(fd, nodeBuf);
    if (length === undefined) return fs.writeSync(fd, nodeBuf, offset);
    if (position === null || position === undefined)
      return fs.writeSync(fd, nodeBuf, offset, length);
    return fs.writeSync(fd, nodeBuf, offset, length, position);
  };

  shim.read = (
    fd: number,
    buf: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
    cb: Callback,
  ) => {
    sync(() => {
      const nodeBuf = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
      const bytesRead = fs.readSync(fd, nodeBuf, offset, length, position ?? null);
      // Go copies `length` bytes back into its buffer; the byte count is the
      // value it reads from args[1].
      return bytesRead;
    }, cb);
  };

  shim.readSync = (
    fd: number,
    buf: Uint8Array,
    offset?: number,
    length?: number,
    position?: number | null,
  ) => {
    const nodeBuf = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
    const readOffset = offset ?? 0;
    return fs.readSync(
      fd,
      nodeBuf,
      readOffset,
      length ?? nodeBuf.length - readOffset,
      position ?? null,
    );
  };

  // --- file operations ---------------------------------------------------
  shim.open = (path: string, flags: string | number, perm: number, cb: Callback) => {
    sync(() => fs.openSync(path, flags as any, perm), cb);
  };

  shim.close = (fd: number, cb: Callback) => {
    sync(() => fs.closeSync(fd), cb);
  };

  shim.stat = (path: string, cb: Callback) => {
    sync(() => fs.statSync(path), cb);
  };

  shim.lstat = (path: string, cb: Callback) => {
    sync(() => fs.lstatSync(path), cb);
  };

  shim.fstat = (fd: number, cb: Callback) => {
    sync(() => fs.fstatSync(fd), cb);
  };

  shim.fsync = (fd: number, cb: Callback) => {
    sync(() => fs.fsyncSync(fd), cb);
  };

  shim.ftruncate = (fd: number, length: number, cb: Callback) => {
    sync(() => fs.ftruncateSync(fd, length), cb);
  };

  shim.truncate = (path: string, length: number, cb: Callback) => {
    sync(() => fs.truncateSync(path, length), cb);
  };

  shim.readdir = (path: string, options: unknown, cb?: Callback) => {
    if (typeof options === 'function') {
      sync(() => fs.readdirSync(path), options as Callback);
    } else {
      sync(() => fs.readdirSync(path, options as any), cb!);
    }
  };

  shim.readlink = (path: string, cb: Callback) => {
    sync(() => fs.readlinkSync(path), cb);
  };

  shim.mkdir = (path: string, mode: number, cb: Callback) => {
    sync(() => fs.mkdirSync(path, mode), cb);
  };

  shim.rmdir = (path: string, cb: Callback) => {
    sync(() => fs.rmdirSync(path), cb);
  };

  shim.unlink = (path: string, cb: Callback) => {
    sync(() => fs.unlinkSync(path), cb);
  };

  shim.rename = (from: string, to: string, cb: Callback) => {
    sync(() => fs.renameSync(from, to), cb);
  };

  shim.symlink = (target: string, path: string, cb: Callback) => {
    sync(() => fs.symlinkSync(target, path), cb);
  };

  shim.link = (target: string, path: string, cb: Callback) => {
    sync(() => fs.linkSync(target, path), cb);
  };

  shim.chmod = (path: string, mode: number, cb: Callback) => {
    sync(() => fs.chmodSync(path, mode), cb);
  };

  shim.fchmod = (fd: number, mode: number, cb: Callback) => {
    sync(() => fs.fchmodSync(fd, mode), cb);
  };

  shim.chown = (path: string, uid: number, gid: number, cb: Callback) => {
    sync(() => fs.chownSync(path, uid, gid), cb);
  };

  shim.fchown = (fd: number, uid: number, gid: number, cb: Callback) => {
    sync(() => fs.fchownSync(fd, uid, gid), cb);
  };

  shim.lchown = (path: string, uid: number, gid: number, cb: Callback) => {
    sync(() => fs.lchownSync(path, uid, gid), cb);
  };

  shim.utimes = (path: string, atime: number, mtime: number, cb: Callback) => {
    sync(() => fs.utimesSync(path, atime, mtime), cb);
  };

  return shim as typeof fs;
}

/**
 * Install the synchronous `fs` shim on `globalThis`.
 *
 * MUST be called BEFORE `import('./wasm_exec.js')`, because wasm_exec.js only
 * installs its own stub `fs` when `globalThis.fs` is unset.
 */
export function installSyncFs(): void {
  (globalThis as any).fs = createSyncFs();
}
