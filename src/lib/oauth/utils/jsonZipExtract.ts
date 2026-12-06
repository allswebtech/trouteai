import path from "path";
import { unzipSync, type Unzipped } from "fflate";

export interface ExtractedZipFile {
  name: string;
  content: string;
}

export interface ExtractZipOptions {
  maxFiles?: number;
  maxFileSizeBytes?: number;
  maxTotalSizeBytes?: number;
}

const DEFAULT_MAX_FILES = 50;
const DEFAULT_MAX_FILE_SIZE = 256 * 1024;
const DEFAULT_MAX_TOTAL = 10 * 1024 * 1024;

function isSafeEntryName(name: string): boolean {
  if (!name.toLowerCase().endsWith(".json")) return false;
  if (name.includes("..")) return false;
  if (path.isAbsolute(name)) return false;
  if (/[\r\n\0]/.test(name)) return false;
  return true;
}

export function extractJsonZip(
  zipBuffer: Buffer,
  options: ExtractZipOptions = {}
): ExtractedZipFile[] {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileSize = options.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE;
  const maxTotal = options.maxTotalSizeBytes ?? DEFAULT_MAX_TOTAL;

  const zipData = new Uint8Array(zipBuffer);

  // Every limit is checked on the sizes the archive's directory declares, before anything is
  // unpacked: unzipSync reserves each entry's declared size up front, so checking the unpacked
  // bytes afterwards let a small upload make the server reserve and inflate gigabytes, also for
  // entries the import ignores. This first pass only lists the entries (the filter unpacks
  // nothing). A later entry of the same name replaces an earlier one, as in unzipSync's result.
  const listed = new Map<string, { size: number; copies: number }>();
  try {
    unzipSync(zipData, {
      filter: (file) => {
        if (file.compression !== 0 && file.compression !== 8) throw new Error("compression");
        const size = file.compression === 0 ? file.size : file.originalSize;
        listed.set(file.name, { size, copies: (listed.get(file.name)?.copies ?? 0) + 1 });
        return false;
      },
    });
  } catch {
    throw new Error("Could not parse ZIP archive — file may be corrupt or not a valid ZIP");
  }

  const jsonEntries = [...listed].filter(([name]) => name.toLowerCase().endsWith(".json"));

  if (jsonEntries.length === 0) {
    throw new Error("ZIP archive contains no .json files");
  }

  if (jsonEntries.length > maxFiles) {
    throw new Error(
      `ZIP archive contains ${jsonEntries.length} .json files — max allowed is ${maxFiles}`
    );
  }

  let totalBytes = 0;

  for (const [entryName, { size }] of jsonEntries) {
    const baseName = path.basename(entryName);

    if (!isSafeEntryName(baseName)) {
      throw new Error(
        `ZIP entry "${baseName}" has an unsafe filename (must be a .json file without path traversal)`
      );
    }

    if (!isSafeEntryName(entryName)) {
      throw new Error(
        `ZIP entry path "${entryName}" is unsafe (no "..", absolute paths, or control characters allowed)`
      );
    }

    if (size > maxFileSize) {
      throw new Error(
        `ZIP entry "${baseName}" is ${size} bytes — exceeds ${maxFileSize} byte limit per file`
      );
    }

    totalBytes += size;
    if (totalBytes > maxTotal) {
      throw new Error(`ZIP archive total uncompressed size exceeds ${maxTotal} byte limit`);
    }
  }

  // Second pass: unpack only the accepted .json entries, and of a repeated name only its last
  // copy (the one whose size was checked). A declared size bounds what fflate writes.
  const seen = new Map<string, number>();
  let unzipped: Unzipped;
  try {
    unzipped = unzipSync(zipData, {
      filter: (file) => {
        const entry = listed.get(file.name);
        if (!entry || !file.name.toLowerCase().endsWith(".json")) return false;
        const copy = (seen.get(file.name) ?? 0) + 1;
        seen.set(file.name, copy);
        return copy === entry.copies;
      },
    });
  } catch {
    throw new Error("Could not parse ZIP archive — file may be corrupt or not a valid ZIP");
  }

  return jsonEntries.map(([entryName]) => ({
    name: path.basename(entryName),
    content: new TextDecoder("utf-8").decode(unzipped[entryName]),
  }));
}
