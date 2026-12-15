import { DataUtils } from 'three';
import { PackedSplats, setPackedSplat } from '@sparkjsdev/spark';

// The site's own .ksplat files were written by GaussianSplats3D 0.2.3 (scripts/ply-to-ksplat.mjs),
// which is format version 0.0. Spark only reads the later versions, so this reads the old one.
// Layout: a 1024-byte header, then all centers, all scales, all colors, all rotations, then
// (at compression level 1) one base position per bucket of splats.
const HEADER_BYTES = 1024;

export const isLegacyKsplat = bytes => bytes.byteLength > HEADER_BYTES && new Uint8Array(bytes, 0, 2).every(b => b === 0);

export function readLegacyKsplat(buffer) {
    const header8 = new Uint8Array(buffer, 0, 4);
    const header32 = new Uint32Array(buffer, 0, 7);
    const headerFloat = new Float32Array(buffer, 0, 7);
    const level = header8[3];
    if (level > 1) throw new Error(`Unsupported .ksplat compression level ${level}`);
    const count = header32[1], bucketSize = header32[2], bytesPerBucket = header32[5];
    const scaleRange = header32[6] || (level ? 32767 : 1);
    const scaleFactor = headerFloat[4] / 2 / scaleRange;

    // Level 0 stores floats; level 1 stores half floats, and centers as offsets inside a bucket
    const Numbers = level ? Uint16Array : Float32Array;
    const size = Numbers.BYTES_PER_ELEMENT;
    const read = level ? DataUtils.fromHalfFloat : (v => v);
    let offset = HEADER_BYTES;
    const section = (Type, perSplat) => {
        const view = new Type(buffer, offset, count * perSplat);
        offset += count * perSplat * Type.BYTES_PER_ELEMENT;
        return view;
    };
    if (buffer.byteLength < HEADER_BYTES + count * (size * 10 + 4)) throw new Error('This .ksplat file is cut short.');
    const centers = section(Numbers, 3), scales = section(Numbers, 3), colors = section(Uint8Array, 4), rotations = section(Numbers, 4);
    const bucketsBase = offset;
    const buckets = new DataView(buffer);

    const splats = new PackedSplats();
    const packed = splats.ensureSplats(count);
    let bx = 0, by = 0, bz = 0;
    for (let i = 0; i < count; i++) {
        let x = centers[i * 3], y = centers[i * 3 + 1], z = centers[i * 3 + 2];
        if (level) {
            if (i % bucketSize === 0) {
                const base = bucketsBase + (i / bucketSize) * bytesPerBucket;
                bx = buckets.getFloat32(base, true); by = buckets.getFloat32(base + 4, true); bz = buckets.getFloat32(base + 8, true);
            }
            x = (x - scaleRange) * scaleFactor + bx;
            y = (y - scaleRange) * scaleFactor + by;
            z = (z - scaleRange) * scaleFactor + bz;
        }
        setPackedSplat(packed, i, x, y, z,
            read(scales[i * 3]), read(scales[i * 3 + 1]), read(scales[i * 3 + 2]),
            // Stored w first
            read(rotations[i * 4 + 1]), read(rotations[i * 4 + 2]), read(rotations[i * 4 + 3]), read(rotations[i * 4]),
            colors[i * 4 + 3] / 255, colors[i * 4] / 255, colors[i * 4 + 1] / 255, colors[i * 4 + 2] / 255);
    }
    splats.numSplats = count;
    splats.needsUpdate = true;
    return splats;
}
