import * as THREE from 'three';
import { PackedSplats, SplatEdit, SplatEditSdf, SplatEditSdfType, SplatFileType, SplatMesh, writeSpz } from '@sparkjsdev/spark';
import { extension } from './assetStore.js';
import { isLegacyKsplat, readLegacyKsplat } from './legacyKsplat.js';

// .splat has no recognizable header, so its type must be given
const FILE_TYPES = { splat: SplatFileType.SPLAT };

export async function loadSplatMesh(assets, ref, onProgress) {
    const type = extension(ref);
    let mesh;
    if (type === 'ksplat') {
        // Fetched by hand so an old-format file can be told apart from a current one
        const bytes = assets.isLocal(ref) ? await assets.bytes(ref) : await fetchWithProgress(assets.url(ref), onProgress);
        mesh = isLegacyKsplat(bytes)
            ? new SplatMesh({ packedSplats: readLegacyKsplat(bytes) })
            : new SplatMesh({ fileBytes: new Uint8Array(bytes), fileType: SplatFileType.KSPLAT });
    } else if (assets.isLocal(ref)) {
        mesh = new SplatMesh({ fileBytes: new Uint8Array(await assets.bytes(ref)), fileName: ref, fileType: FILE_TYPES[type] });
    } else {
        mesh = new SplatMesh({ url: assets.url(ref), fileType: FILE_TYPES[type], onProgress });
    }
    await mesh.initialized;
    return mesh;
}

async function fetchWithProgress(url, onProgress) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    if (!response.body) return response.arrayBuffer();
    // Content-Length counts the bytes on the wire. Hosts that gzip (GitHub Pages does) send
    // fewer than we end up with, so it is only good for a rough percentage, never for sizing.
    const total = Number(response.headers.get('content-length')) || 0;
    const chunks = [];
    let loaded = 0;
    for (const reader = response.body.getReader(); ;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.length;
        if (total) onProgress?.({ lengthComputable: true, loaded: Math.min(loaded, total * 0.99), total });
    }
    return new Blob(chunks).arrayBuffer();
}

// ---- Erase volumes ----
// A box or ellipsoid that hides the splats inside it (or, with keepInside, everything outside
// it: a crop). It is a shader-side edit, so nothing is lost and it can be moved at any time.
// The returned object is the volume itself: its position/quaternion/scale are the box's
// center, orientation and half-size, in the splat's own coordinates.
const helperMaterial = new THREE.LineBasicMaterial({ color: 0xc0563b, depthTest: false, transparent: true });
const boxLines = new THREE.EdgesGeometry(new THREE.BoxGeometry(2, 2, 2));
const sphereLines = new THREE.EdgesGeometry(new THREE.SphereGeometry(1, 16, 8));

export function createEraser(mesh) {
    const edit = new SplatEdit(); // defaults: multiply, hard edge
    const sdf = new SplatEditSdf({ type: SplatEditSdfType.BOX, opacity: 0 });
    const lines = new THREE.LineSegments(boxLines, helperMaterial);
    lines.renderOrder = 20;
    sdf.add(lines);
    sdf.userData.lines = lines;
    edit.add(sdf);
    mesh.add(edit);
    return sdf;
}

export function applyEraser(sdf, item, showHelper) {
    const sphere = item.shape === 'sphere';
    sdf.type = sphere ? SplatEditSdfType.ELLIPSOID : SplatEditSdfType.BOX;
    sdf.position.fromArray(item.position);
    sdf.quaternion.fromArray(item.quaternion);
    sdf.scale.fromArray(item.size);
    sdf.parent.invert = !!item.keepInside;
    sdf.parent.visible = !item.hidden; // Spark skips invisible edits
    sdf.userData.lines.geometry = sphere ? sphereLines : boxLines;
    sdf.userData.lines.visible = showHelper;
}

export function removeEraser(sdf) {
    sdf.parent.removeFromParent();
}

// ---- Brushed-away splats ----
// Spark packs each splat into four 32-bit words; opacity is the top byte of the first.
// Erasing a splat zeroes that byte. Which splats are erased is kept as one bit per splat.
const alphaView = mesh => {
    const packed = mesh.packedSplats?.packedArray;
    return packed ? new Uint8Array(packed.buffer, packed.byteOffset, packed.byteLength) : null;
};
export const splatCount = mesh => mesh.packedSplats?.numSplats ?? 0;

// The opacities as loaded, remembered the first time something is erased so it can be undone
function originalAlpha(mesh) {
    if (!mesh.userData.alpha0) {
        const bytes = alphaView(mesh), count = splatCount(mesh);
        const alpha0 = new Uint8Array(count);
        for (let i = 0; i < count; i++) alpha0[i] = bytes[i * 16 + 3];
        mesh.userData.alpha0 = alpha0;
    }
    return mesh.userData.alpha0;
}

// Make the mesh show exactly `bits` as erased (a Uint8Array bitset, or null for nothing erased)
export function applyMask(mesh, bits) {
    const bytes = alphaView(mesh);
    if (!bytes) return false;
    const count = splatCount(mesh), alpha0 = originalAlpha(mesh);
    for (let i = 0; i < count; i++) bytes[i * 16 + 3] = bits && (bits[i >> 3] & (1 << (i & 7))) ? 0 : alpha0[i];
    mesh.packedSplats.needsUpdate = true;
    return true;
}

// Erase or restore the listed splats, updating `bits` to match
export function setErased(mesh, bits, indices, erased) {
    const bytes = alphaView(mesh), alpha0 = originalAlpha(mesh);
    for (const i of indices) {
        if (erased) { bits[i >> 3] |= 1 << (i & 7); bytes[i * 16 + 3] = 0; }
        else { bits[i >> 3] &= ~(1 << (i & 7)); bytes[i * 16 + 3] = alpha0[i]; }
    }
    mesh.packedSplats.needsUpdate = true;
}

export function countErased(bits) {
    let n = 0;
    for (let b of bits ?? []) for (; b; b &= b - 1) n++;
    return n;
}

// Splat centers in the mesh's own coordinates, decoded once and cached (12 bytes per splat)
export function splatCenters(mesh) {
    if (!mesh.userData.centers) {
        const centers = new Float32Array(splatCount(mesh) * 3);
        mesh.packedSplats.forEachSplat((i, center) => {
            centers[i * 3] = center.x; centers[i * 3 + 1] = center.y; centers[i * 3 + 2] = center.z;
        });
        mesh.userData.centers = centers;
    }
    return mesh.userData.centers;
}

// A new .spz file without the erased splats. Smaller, but keeps base color only (any
// view-dependent lighting in the source file is dropped), so it is opt-in on export.
export async function bakeWithoutErased(mesh, bits) {
    const source = mesh.packedSplats, count = splatCount(mesh);
    const kept = count - countErased(bits);
    const alpha0 = originalAlpha(mesh);
    const cleaned = new PackedSplats({ splatEncoding: source.splatEncoding });
    const packed = cleaned.ensureSplats(kept);
    for (let i = 0, out = 0; i < count; i++) {
        if (bits[i >> 3] & (1 << (i & 7))) continue;
        packed.set(source.packedArray.subarray(i * 4, i * 4 + 4), out);
        // Take the opacity as loaded, in case the live array is mid-edit
        packed[out] = ((packed[out] & 0x00ffffff) | (alpha0[i] << 24)) >>> 0;
        out += 4;
    }
    cleaned.numSplats = kept;
    const { fileBytes } = await writeSpz(cleaned);
    cleaned.dispose();
    return fileBytes;
}
