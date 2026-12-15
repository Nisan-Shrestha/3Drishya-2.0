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

    const chunks = [];
    const done = new Promise((resolve, reject) => {
        const zip = new Zip((error, chunk, final) => {
            if (error) return reject(error);
            chunks.push(chunk);
            if (final) resolve();
        });
        (async () => {
            const add = (path, bytes) => {
                const entry = new ZipPassThrough(path);
                zip.add(entry);
                entry.push(bytes, true);
            };
            add('exhibition.json', new TextEncoder().encode(JSON.stringify(doc)));
            if (thumb) add('thumb.webp', new Uint8Array(await thumb.arrayBuffer()));
            // One at a time, so only one file is in flight on top of what is already packed
            for (const [i, [path, read]] of entries.entries()) {
                onProgress?.(`Packing ${i + 1} of ${entries.length}…`);
                add(path, await read());
            }
            zip.end();
        })().catch(reject);
    });
    await done;
    return new Blob(chunks, { type: 'application/zip' });
}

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
