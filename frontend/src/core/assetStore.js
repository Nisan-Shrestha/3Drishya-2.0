import { assetUrl, isPhone } from '../assets.js';
import { uid } from './schema.js';

// Where the bytes behind an asset string come from. Files the visitor adds never leave the
// browser: they are held here as Blobs under a "bundle:" name, and written into the .drishya
// on export. Anything else is a URL and is fetched.
export class AssetStore {
    constructor() {
        this.blobs = new Map(); // "bundle:assets/x.ksplat" -> Blob
        this.urls = new Map(); // same key -> object URL, made on demand
        this.base = null; // folder URL that "./" paths are read from (an exhibition opened by address)
    }

    isLocal(ref) { return ref.startsWith('bundle:'); }
    isRelative(ref) { return ref.startsWith('./'); }
    // The address a hosted file is fetched from
    address(ref) {
        if (!this.isRelative(ref)) return assetUrl(ref);
        if (!this.base) throw new Error(`Missing file: ${ref}`);
        return new URL(ref, this.base).href;
    }

    // Keep a file and return the asset string that names it
    add(file, folder = 'assets') {
        const safe = file.name.replace(/[^\w.\-]+/g, '_');
        const ref = `bundle:${folder}/${uid()}-${safe}`;
        this.blobs.set(ref, file);
        return ref;
    }

    set(ref, blob) {
        this.blobs.set(ref, blob);
        const old = this.urls.get(ref);
        if (old) { URL.revokeObjectURL(old); this.urls.delete(ref); }
    }

    get(ref) { return this.blobs.get(ref); }

    // A URL three.js loaders can read
    url(ref) {
        if (!this.isLocal(ref)) return this.address(ref);
        if (!this.urls.has(ref)) {
            const blob = this.blobs.get(ref);
            if (!blob) throw new Error(`Missing file: ${ref}`);
            this.urls.set(ref, URL.createObjectURL(blob));
        }
        return this.urls.get(ref);
    }

    async bytes(ref) {
        if (this.isLocal(ref)) {
            const blob = this.blobs.get(ref);
            if (!blob) throw new Error(`Missing file: ${ref}`);
            return blob.arrayBuffer();
        }
        const response = await fetch(this.address(ref));
        if (!response.ok) throw new Error(`HTTP ${response.status} for ${ref}`);
        return response.arrayBuffer();
    }

    // Phones load the lighter copy when a scene names one
    splatRef(item) { return isPhone && item.mobileAsset ? item.mobileAsset : item.asset; }

    dispose() {
        for (const url of this.urls.values()) URL.revokeObjectURL(url);
        this.urls.clear();
        this.blobs.clear();
        this.base = null;
    }
}

export const extension = name => (name.split(/[?#]/)[0].split('.').pop() ?? '').toLowerCase();
export const SPLAT_EXTENSIONS = ['ksplat', 'splat', 'ply', 'spz', 'sog'];
export const MODEL_EXTENSIONS = ['glb', 'gltf'];
export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif'];
