/** Unpacking of the zip files GitHub Actions stores artifacts in, with limits on what is taken. */

import { unzipSync } from "fflate";

export interface ZipEntry {
  name: string;
  data: Buffer;
}

/**
 * Unpack the files whose name passes `want`. Files larger than `maxBytes` unpacked are skipped,
 * and at most `maxFiles` are returned. Throws when the data is not a zip file.
 */
export function unzip(zip: Buffer, want: (name: string) => boolean, maxBytes: number, maxFiles: number): ZipEntry[] {
  let taken = 0;
  const files = unzipSync(zip, {
    filter(file) {
      const readable = file.compression === 0 || file.compression === 8;
      // the unpacked size is only a claim, but fflate unpacks into a buffer of that size and never
      // grows it; a stored file is as long as its packed size
      if (taken >= maxFiles || file.name.endsWith("/") || !readable) return false;
      if (file.originalSize > maxBytes || file.size > maxBytes || !want(file.name)) return false;
      taken++;
      return true;
    },
  });
  return Object.entries(files).map(([name, data]) => ({
    name,
    data: Buffer.from(data.buffer, data.byteOffset, data.length),
  }));
}
