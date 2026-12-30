import { Platform } from 'obsidian';
import type { DataAdapter, Stat } from 'obsidian';
import { assertTransferChunkBytes, MAX_TRANSFER_CHUNK_BYTES } from './transfer-settings';

export const LOCAL_READ_CHUNK_SIZE = 1024 * 1024;
export type Snapshot = Pick<Stat, 'size' | 'mtime' | 'type'> | null;
export function sameStat(a: Snapshot, b: Snapshot): boolean {
  return a === null ? b === null : b !== null && a.type === b.type && a.size === b.size && a.mtime === b.mtime;
}

export async function assertLocalUnchanged(adapter: DataAdapter, path: string, expected: Snapshot): Promise<void> {
  if (expected && expected.type !== 'file') throw new Error('Destination is not a file');
  if (!sameStat(expected, await adapter.stat(path))) throw new Error('Local file changed during sync; retry sync');
}

async function* yieldBufferChunks(
  adapter: DataAdapter,
  path: string,
  before: NonNullable<Snapshot>,
  data: ArrayBuffer,
  chunkSize: number
): AsyncGenerator<ArrayBuffer> {
  if (data.byteLength !== before.size) throw new Error('Incomplete local file stream');
  await assertLocalUnchanged(adapter, path, before);
  const bytes = new Uint8Array(data);
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize));
    yield slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
  }
}

export async function* readLocalChunks(adapter: DataAdapter, path: string, chunkSize = LOCAL_READ_CHUNK_SIZE): AsyncGenerator<ArrayBuffer> {
  assertTransferChunkBytes(chunkSize);
  const streamAdapter = adapter as DataAdapter & { readLocalStream?: (p: string, chunkBytes: number) => AsyncGenerator<ArrayBuffer> };
  if (typeof streamAdapter.readLocalStream === 'function') {
    yield* streamAdapter.readLocalStream(path, chunkSize);
    return;
  }
  const before = await adapter.stat(path);
  if (!before || before.type !== 'file') throw new Error('Local file is missing');
  // Obsidian's Android/iOS adapter exposes a local resource URL for binary streaming.
  // Local adapter URL: requestUrl is not a streaming file reader.
  let response: Response;
  try {
    response = await fetch(adapter.getResourcePath(path), { cache: 'no-store' });
  } catch (e) {
    // On iOS WKWebView, capacitor:// fetch can occasionally reject on hidden dot-paths (e.g. .claude/skills/...).
    // For reasonably sized files, safely fall back to adapter.readBinary with stat-integrity validation.
    if (Platform.isIosApp && before.size <= MAX_TRANSFER_CHUNK_BYTES && typeof adapter.readBinary === 'function') {
      const fallback = await adapter.readBinary(path);
      yield* yieldBufferChunks(adapter, path, before, fallback, chunkSize);
      return;
    }
    throw e;
  }
  if (!response.ok) throw new Error('Cannot stream local file');
  if (!response.body) {
    // Older/specific WebKit Response objects may omit ReadableStream body while still providing arrayBuffer().
    if (before.size <= MAX_TRANSFER_CHUNK_BYTES && typeof response.arrayBuffer === 'function') {
      const fallback = await response.arrayBuffer();
      yield* yieldBufferChunks(adapter, path, before, fallback, chunkSize);
      return;
    }
    throw new Error('Cannot stream local file');
  }
  const reader = response.body.getReader();
  let buffer = new Uint8Array(chunkSize);
  let used = 0;
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > before.size) throw new Error('Local file changed during read');
      let offset = 0;
      while (offset < value.byteLength) {
        if (used === buffer.length) {
          yield buffer.buffer;
          buffer = new Uint8Array(chunkSize);
          used = 0;
        }
        const count = Math.min(buffer.length - used, value.byteLength - offset);
        buffer.set(value.subarray(offset, offset + count), used);
        offset += count;
        used += count;
      }
    }
    if (total !== before.size) throw new Error('Incomplete local file stream');
    await assertLocalUnchanged(adapter, path, before);
    // Hold the final block until size and modification checks have passed.
    if (used) yield used === buffer.length ? buffer.buffer : buffer.slice(0, used).buffer;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
