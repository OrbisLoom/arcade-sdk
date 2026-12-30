import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[i] = c >>> 0;
    }
    return table;
})();

function crc32(buf: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function collectFiles(rootDir: string, currentDir = rootDir, out: Array<{ rel: string; abs: string }> = []) {
    for (const ent of fs.readdirSync(currentDir, { withFileTypes: true })) {
        const abs = path.join(currentDir, ent.name);
        if (ent.isDirectory()) {
            collectFiles(rootDir, abs, out);
        } else if (ent.isFile()) {
            const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
            out.push({ rel, abs });
        }
    }
    return out;
}

/**
 * Pure Node.js zero-dependency PKZIP builder (`DEFLATE` / `STORE`, UTF-8 paths, Unix `0100644` regular file mode).
 * Ensures identical cross-platform `.zip` output across Windows, macOS, and Linux without external `zip` binaries.
 */
export function createDirectoryZipBuffer(rootDir: string): Buffer {
    const files = collectFiles(rootDir).sort((a, b) => a.rel.localeCompare(b.rel));
    const localChunks: Buffer[] = [];
    const centralChunks: Buffer[] = [];
    let localOffset = 0;

    const now = new Date();
    const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
    const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);
    const versionMadeBy = (3 << 8) | 20; // Unix (3), PKZIP 2.0 (20)
    const versionNeeded = 20;
    const flags = 0x0800; // Bit 11: UTF-8 filename
    const unixRegularFileAttr = (0o100644 << 16) >>> 0;

    for (const item of files) {
        const raw = fs.readFileSync(item.abs);
        const checksum = crc32(raw);
        const deflated = raw.length > 64 ? zlib.deflateRawSync(raw, { level: 6 }) : raw;
        const useDeflate = raw.length > 64 && deflated.length < raw.length;
        const method = useDeflate ? 8 : 0;
        const payload = useDeflate ? deflated : raw;
        const nameBuf = Buffer.from(item.rel, 'utf8');

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0);
        localHeader.writeUInt16LE(versionNeeded, 4);
        localHeader.writeUInt16LE(flags, 6);
        localHeader.writeUInt16LE(method, 8);
        localHeader.writeUInt16LE(dosTime, 10);
        localHeader.writeUInt16LE(dosDate, 12);
        localHeader.writeUInt32LE(checksum, 14);
        localHeader.writeUInt32LE(payload.length, 18);
        localHeader.writeUInt32LE(raw.length, 22);
        localHeader.writeUInt16LE(nameBuf.length, 26);
        localHeader.writeUInt16LE(0, 28);

        localChunks.push(localHeader, nameBuf, payload);

        const centralHeader = Buffer.alloc(46);
        centralHeader.writeUInt32LE(0x02014b50, 0);
        centralHeader.writeUInt16LE(versionMadeBy, 4);
        centralHeader.writeUInt16LE(versionNeeded, 6);
        centralHeader.writeUInt16LE(flags, 8);
        centralHeader.writeUInt16LE(method, 10);
        centralHeader.writeUInt16LE(dosTime, 12);
        centralHeader.writeUInt16LE(dosDate, 14);
        centralHeader.writeUInt32LE(checksum, 16);
        centralHeader.writeUInt32LE(payload.length, 20);
        centralHeader.writeUInt32LE(raw.length, 24);
        centralHeader.writeUInt16LE(nameBuf.length, 28);
        centralHeader.writeUInt16LE(0, 30); // extra len
        centralHeader.writeUInt16LE(0, 32); // comment len
        centralHeader.writeUInt16LE(0, 34); // disk number
        centralHeader.writeUInt16LE(0, 36); // internal attrs
        centralHeader.writeUInt32LE(unixRegularFileAttr, 38);
        centralHeader.writeUInt32LE(localOffset, 42);

        centralChunks.push(centralHeader, nameBuf);
        localOffset += localHeader.length + nameBuf.length + payload.length;
    }

    const centralBuf = Buffer.concat(centralChunks);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(localOffset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localChunks, centralBuf, eocd]);
}
