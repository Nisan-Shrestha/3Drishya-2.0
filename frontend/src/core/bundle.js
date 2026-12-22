import { unzip, Zip, ZipPassThrough } from 'fflate';
import { assetRefs } from './schema.js';

// A .drishya file is a zip: exhibition.json, thumb.webp, and every file the exhibition uses
// (assets/..., masks/...). Splats are already compressed, so entries are stored, not deflated.
export const BUNDLE_EXTENSION = 'drishya';

export async function writeBundle(doc, assets, thumb, onProgress) {
    doc = structuredClone(doc);
    const entries = []; // [path, () => Promise<Uint8Array>]
    const rename = new Map();

    for (const ref of assetRefs(doc)) {
        if (assets.isLocal(ref)) {
            entries.push([ref.slice('bundle:'.length), async () => new Uint8Array(await assets.bytes(ref))]);
        } else {
            // A file hosted with the site: copy it in, so the exhibition also opens offline
            const path = `assets/${ref.split(/[?#]/)[0].split('/').pop()}`;
            rename.set(ref, `bundle:${path}`);
            entries.push([path, async () => new Uint8Array(await assets.bytes(ref))]);
        }
    }
    for (const splat of doc.splats) {
        splat.asset = rename.get(splat.asset) ?? splat.asset;
        delete splat.mobileAsset; // the lighter phone copy is a hosting detail
    }
    for (const object of doc.objects) object.asset = rename.get(object.asset) ?? object.asset;

    const files = [['exhibition.json', async () => new TextEncoder().encode(JSON.stringify(doc))]];
    if (thumb) files.push(['thumb.webp', async () => new Uint8Array(await thumb.arrayBuffer())]);
    return zip([...files, ...entries], onProgress);
}

// A zip of [path, () => Promise<Uint8Array>] entries, stored without compression
function zip(entries, onProgress) {
    const chunks = [];
    return new Promise((resolve, reject) => {
        const archive = new Zip((error, chunk, final) => {
            if (error) return reject(error);
            chunks.push(chunk);
            if (final) resolve(new Blob(chunks, { type: 'application/zip' }));
        });
        (async () => {
            // One at a time, so only one file is in flight on top of what is already packed
            for (const [i, [path, read]] of entries.entries()) {
                if (entries.length > 3) onProgress?.(`Packing ${i + 1} of ${entries.length}…`);
                const entry = new ZipPassThrough(path);
                archive.add(entry);
                entry.push(await read(), true);
            }
            archive.end();
        })().catch(reject);
    });
}

// The shareable form of an exhibition: a small folder that names its splats and models by
// address and holds none of them. Returns the files of that folder as [path, bytes] pairs:
// exhibition.json, thumb.webp, and the brush masks. Every splat and model must be hosted.
export async function configFiles(doc, assets, thumb) {
    doc = structuredClone(doc);
    const files = [];
    for (const splat of doc.splats) {
        if (!splat.mask) continue;
        const path = `masks/${splat.id}.bin`;
        files.push([path, new Uint8Array(await assets.bytes(splat.mask))]);
        splat.mask = `./${path}`;
    }
    const local = [...assetRefs(doc)].filter(ref => assets.isLocal(ref));
    if (local.length) throw new Error(`${local.length} file${local.length > 1 ? 's are' : ' is'} only on this computer.`);
    files.unshift(['exhibition.json', new TextEncoder().encode(JSON.stringify(doc, null, 1))]);
    if (thumb) files.push(['thumb.webp', new Uint8Array(await thumb.arrayBuffer())]);
    return files;
}
export const zipFiles = files => zip(files.map(([path, bytes]) => [path, async () => bytes]));

// Reads a .drishya into the asset store and returns the raw document and thumbnail
export async function readBundle(file, assets) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const files = await new Promise((resolve, reject) => unzip(bytes, (error, data) => error ? reject(error) : resolve(data)));
    if (!files['exhibition.json']) throw new Error('This file is not a 3Drishya exhibition.');
    const doc = JSON.parse(new TextDecoder().decode(files['exhibition.json']));
    const refs = [];
    for (const [path, data] of Object.entries(files)) {
        if (path === 'exhibition.json' || path === 'thumb.webp' || path.endsWith('/')) continue;
        assets.set(`bundle:${path}`, new Blob([data]));
        refs.push(`bundle:${path}`);
    }
    const thumb = files['thumb.webp'] ? new Blob([files['thumb.webp']], { type: 'image/webp' }) : null;
    return { doc, thumb, refs };
}
