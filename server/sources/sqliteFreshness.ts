// Read-only change detection for SQLite databases, including WAL sidecars (-wal and -shm).
// Commits in WAL mode land in `<db>-wal` while the main database file keeps its size and mtime,
// so any freshness check that skips opening SQLite must inspect both the main file and `-wal`.

import fs from "node:fs";

const SQLITE_MAIN_HEADER_BYTES = 100;
const WAL_HEADER_BYTES = 32;
const WAL_FRAME_HEADER_BYTES = 24;
const SHM_HEADER_BYTES = 48;

export interface WalHeaderInfo {
  magic: number;
  formatVersion: number;
  pageSize: number;
  checkpointSeq: number;
  salt1: number;
  salt2: number;
  checksum1: number;
  checksum2: number;
  frameCount: number;
}

export interface SqliteFreshnessInfo {
  main: {
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    changeCounter: number | null;
    versionValidFor: number | null;
  };
  wal: {
    present: boolean;
    dev?: number;
    ino?: number;
    size?: number;
    mtimeMs?: number;
    ctimeMs?: number;
    header?: WalHeaderInfo | null;
    lastFrameHex?: string | null;
  };
  shm: {
    present: boolean;
    dev?: number;
    ino?: number;
    size?: number;
    mtimeMs?: number;
    ctimeMs?: number;
    headerHex?: string | null;
  };
}

/** Parses a 32-byte SQLite WAL header and computes the frame count from `walSize`. */
export function parseWalHeader(buf: Buffer, walSize: number): WalHeaderInfo | null {
  if (buf.length < WAL_HEADER_BYTES) return null;
  const magic = buf.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) return null;
  const formatVersion = buf.readUInt32BE(4);
  const pageSize = buf.readUInt32BE(8);
  const checkpointSeq = buf.readUInt32BE(12);
  const salt1 = buf.readUInt32BE(16);
  const salt2 = buf.readUInt32BE(20);
  const checksum1 = buf.readUInt32BE(24);
  const checksum2 = buf.readUInt32BE(28);
  const frameBytes = WAL_FRAME_HEADER_BYTES + pageSize;
  const frameCount = pageSize > 0 && walSize >= WAL_HEADER_BYTES ? Math.floor((walSize - WAL_HEADER_BYTES) / frameBytes) : 0;
  return {
    magic,
    formatVersion,
    pageSize,
    checkpointSeq,
    salt1,
    salt2,
    checksum1,
    checksum2,
    frameCount,
  };
}

function readBytesAt(filePath: string, offset: number, length: number): Buffer | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, offset);
    if (bytesRead < length) return null;
    return buf;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors on read-only probes.
      }
    }
  }
}

function statOptional(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Inspects a SQLite database and its `-wal` / `-shm` sidecars without opening SQLite or creating
 * any sidecar files. Returns null if the main file does not exist or cannot be stat'd.
 */
export function sqliteFingerprintDetails(dbPath: string): SqliteFreshnessInfo | null {
  const mainStat = statOptional(dbPath);
  if (!mainStat || !mainStat.isFile()) return null;

  let changeCounter: number | null = null;
  let versionValidFor: number | null = null;
  if (mainStat.size >= SQLITE_MAIN_HEADER_BYTES) {
    const hdr = readBytesAt(dbPath, 0, SQLITE_MAIN_HEADER_BYTES);
    if (hdr) {
      changeCounter = hdr.readUInt32BE(24);
      versionValidFor = hdr.readUInt32BE(92);
    }
  }

  const walPath = `${dbPath}-wal`;
  const walStat = statOptional(walPath);
  let wal: SqliteFreshnessInfo["wal"];
  if (!walStat || !walStat.isFile()) {
    wal = { present: false };
  } else {
    let header: WalHeaderInfo | null = null;
    let lastFrameHex: string | null = null;
    if (walStat.size >= WAL_HEADER_BYTES) {
      let fd: number | null = null;
      try {
        fd = fs.openSync(walPath, "r");
        const hdrBuf = Buffer.allocUnsafe(WAL_HEADER_BYTES);
        if (fs.readSync(fd, hdrBuf, 0, WAL_HEADER_BYTES, 0) === WAL_HEADER_BYTES) {
          header = parseWalHeader(hdrBuf, walStat.size);
          if (header && header.frameCount > 0) {
            const lastFrameOffset =
              WAL_HEADER_BYTES + (header.frameCount - 1) * (WAL_FRAME_HEADER_BYTES + header.pageSize);
            const frameBuf = Buffer.allocUnsafe(WAL_FRAME_HEADER_BYTES);
            if (fs.readSync(fd, frameBuf, 0, WAL_FRAME_HEADER_BYTES, lastFrameOffset) === WAL_FRAME_HEADER_BYTES) {
              lastFrameHex = frameBuf.toString("hex");
            }
          }
        }
      } catch {
        // Transient read failure while writer checkpoints/truncates; treat header as absent so cache misses safely.
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            // Ignore close error.
          }
        }
      }
    }
    wal = {
      present: true,
      dev: walStat.dev,
      ino: walStat.ino,
      size: walStat.size,
      mtimeMs: walStat.mtimeMs,
      ctimeMs: walStat.ctimeMs,
      header,
      lastFrameHex,
    };
  }

  const shmPath = `${dbPath}-shm`;
  const shmStat = statOptional(shmPath);
  let shm: SqliteFreshnessInfo["shm"];
  if (!shmStat || !shmStat.isFile()) {
    shm = { present: false };
  } else {
    let headerHex: string | null = null;
    if (shmStat.size >= SHM_HEADER_BYTES) {
      const shmBuf = readBytesAt(shmPath, 0, SHM_HEADER_BYTES);
      if (shmBuf) headerHex = shmBuf.toString("hex");
    }
    shm = {
      present: true,
      dev: shmStat.dev,
      ino: shmStat.ino,
      size: shmStat.size,
      mtimeMs: shmStat.mtimeMs,
      ctimeMs: shmStat.ctimeMs,
      headerHex,
    };
  }

  return {
    main: {
      dev: mainStat.dev,
      ino: mainStat.ino,
      size: mainStat.size,
      mtimeMs: mainStat.mtimeMs,
      ctimeMs: mainStat.ctimeMs,
      changeCounter,
      versionValidFor,
    },
    wal,
    shm,
  };
}

/**
 * Returns a stable string fingerprint covering the main SQLite file, its `-wal` file
 * (stat, WAL header salt/checkpointSeq/frameCount, and last-frame header), and its `-shm` header.
 * Returns null if the database cannot be stat'd or a present WAL header could not be read reliably.
 */
export function sqliteFingerprint(dbPath: string): string | null {
  const info = sqliteFingerprintDetails(dbPath);
  if (!info) return null;
  if (info.main.size >= SQLITE_MAIN_HEADER_BYTES && info.main.changeCounter === null) return null;
  if (info.wal.present && (info.wal.size ?? 0) >= WAL_HEADER_BYTES && !info.wal.header) return null;
  if (info.wal.present && info.wal.header && info.wal.header.frameCount > 0 && info.wal.lastFrameHex === null) return null;
  if (info.shm.present && (info.shm.size ?? 0) >= SHM_HEADER_BYTES && info.shm.headerHex === null) return null;

  const m = info.main;
  const mainPart = `m:${m.dev}:${m.ino}:${m.size}:${m.mtimeMs}:${m.ctimeMs}:${m.changeCounter ?? "-"}:${m.versionValidFor ?? "-"}`;

  let walPart = "w:none";
  if (info.wal.present) {
    const w = info.wal;
    const h = w.header;
    const hPart = h
      ? `${h.magic}:${h.pageSize}:${h.checkpointSeq}:${h.salt1}:${h.salt2}:${h.checksum1}:${h.checksum2}:${h.frameCount}`
      : "nohdr";
    walPart = `w:${w.dev}:${w.ino}:${w.size}:${w.mtimeMs}:${w.ctimeMs}:${hPart}:${w.lastFrameHex ?? "-"}`;
  }

  let shmPart = "s:none";
  if (info.shm.present) {
    const s = info.shm;
    shmPart = `s:${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.headerHex ?? "-"}`;
  }

  return `${mainPart}|${walPart}|${shmPart}`;
}
