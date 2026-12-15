// "My exhibitions": everything a visitor builds is kept in this browser (IndexedDB), so a
// reload or a closed tab loses nothing. No server is involved.
//   projects: { id, title, updated, doc, thumb }
//   files:    key "<projectId>|<asset ref>" -> Blob
// The homepage (public/index.js, a plain script) reads the same database; keep the names in step.
const DB_NAME = '3drishya', DB_VERSION = 1;

let dbPromise = null;
function database() {
    dbPromise ??= new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            request.result.createObjectStore('projects', { keyPath: 'id' });
            request.result.createObjectStore('files');
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    return dbPromise;
}

async function run(stores, mode, work) {
    const db = await database();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(stores, mode);
        let result;
        transaction.oncomplete = () => resolve(result);
        transaction.onerror = transaction.onabort = () => reject(transaction.error);
        result = work(transaction);
    });
}
const request = r => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

export const library = {
    async saveProject(project) {
        await run(['projects'], 'readwrite', t => { t.objectStore('projects').put({ ...project, updated: Date.now() }); });
    },

    async putFile(projectId, ref, blob) {
        await run(['files'], 'readwrite', t => { t.objectStore('files').put(blob, `${projectId}|${ref}`); });
    },

    // Returns the project record and fills the asset store with its files
    async loadProject(id, assets) {
        const db = await database();
        const transaction = db.transaction(['projects', 'files']);
        const project = await request(transaction.objectStore('projects').get(id));
        if (!project) return null;
        const range = IDBKeyRange.bound(`${id}|`, `${id}|￿`);
        const files = transaction.objectStore('files');
        const [keys, blobs] = await Promise.all([request(files.getAllKeys(range)), request(files.getAll(range))]);
        keys.forEach((key, i) => assets.set(key.slice(id.length + 1), blobs[i]));
        return project;
    },

    async deleteProject(id) {
        await run(['projects', 'files'], 'readwrite', t => {
            t.objectStore('projects').delete(id);
            t.objectStore('files').delete(IDBKeyRange.bound(`${id}|`, `${id}|￿`));
        });
    },

    // Remove stored files the document no longer uses (deleted splats, replaced masks)
    async pruneFiles(id, keepRefs) {
        const db = await database();
        const keys = await request(db.transaction(['files']).objectStore('files').getAllKeys(IDBKeyRange.bound(`${id}|`, `${id}|￿`)));
        const stale = keys.filter(key => !keepRefs.has(key.slice(id.length + 1)));
        if (stale.length) await run(['files'], 'readwrite', t => { for (const key of stale) t.objectStore('files').delete(key); });
    },

    // Ask the browser not to evict our data under storage pressure (it may say no)
    persist() { return navigator.storage?.persist?.().catch(() => false); },
};
