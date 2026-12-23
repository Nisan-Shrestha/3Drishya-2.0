// Homepage: builds the scene grid from data/scenes/index.json. The first listed scene is the
// recommended one; the hero's button and preview point at it.
// Plain script (not bundled), so it stays in public/ and uses relative URLs.

const viewerUrl = name => `src/viewer.html?scene=${encodeURIComponent(name)}`;

// Thumbnails are .webp; older scenes only have a .png
function thumbnail(img, name) {
    const base = `data/splashImages/${encodeURIComponent(name)}`;
    img.src = `${base}.webp`;
    img.onerror = () => {
        img.onerror = () => { img.onerror = null; img.src = 'images/editor/defaultImage.png'; };
        img.src = `${base}.png`;
    };
}

function sceneCard(name, recommended) {
    const li = document.createElement('li');
    li.className = 'scene-card';

    const link = document.createElement('a');
    link.href = viewerUrl(name);

    const thumb = document.createElement('span');
    thumb.className = 'scene-thumb';
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    thumbnail(img, name);
    thumb.appendChild(img);

    const text = document.createElement('span');
    text.className = 'scene-text';
    const title = document.createElement('span');
    title.className = 'scene-name';
    title.textContent = name;
    if (recommended) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = 'Recommended';
        title.appendChild(badge);
    }
    text.appendChild(title);

    link.append(thumb, text);
    li.appendChild(link);
    return li;
}

// Exhibitions shared from the editor live on the asset host, one folder each, listed in
// exhibitions/index.json there. They open by address, so adding one needs no change to this site.
function showSharedExhibitions() {
    // Vite fills the tag in; a variable that isn't set is left as the literal %NAME%
    const base = (document.querySelector('meta[name="asset-base"]')?.content ?? '').replace(/%[A-Z_]+%/g, '').replace(/\/$/, '');
    const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    const root = local || !base ? '' : base; // the dev server serves /exhibitions/ itself
    fetch(`${root}/exhibitions/index.json`)
        .then(response => response.ok ? response.json() : { exhibitions: [] })
        .then(({ exhibitions }) => {
            const grid = document.getElementById('sceneGrid');
            const ownCard = grid.querySelector('.scene-card-own');
            for (const { slug, title } of exhibitions ?? []) {
                const folder = `${root}/exhibitions/${encodeURIComponent(slug)}/`;
                const card = sceneCard(title || slug, false);
                card.querySelector('a').href = `src/viewer.html?src=${encodeURIComponent(folder)}`;
                const img = card.querySelector('img');
                img.onerror = () => { img.onerror = null; img.src = 'images/editor/defaultImage.png'; };
                img.src = `${folder}thumb.webp`;
                grid.insertBefore(card, ownCard);
            }
        })
        .catch(() => { /* no shared exhibitions yet */ });
}

document.addEventListener('DOMContentLoaded', () => {
    showMyExhibitions();
    showSharedExhibitions();

    fetch('data/scenes/index.json')
        .then(response => {
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return response.json();
        })
        .then(({ files }) => {
            const names = files.map(f => f.replace(/\.conf$/, ''));
            const grid = document.getElementById('sceneGrid');
            const ownCard = grid.querySelector('.scene-card-own');
            names.forEach((name, i) => grid.insertBefore(sceneCard(name, i === 0), ownCard));

            const [recommended] = names;
            if (recommended) {
                document.getElementById('heroCta').href = viewerUrl(recommended);
                document.getElementById('heroPreview').href = viewerUrl(recommended);
                document.getElementById('heroPreviewName').textContent = recommended;
                thumbnail(document.getElementById('heroPreviewImg'), recommended);
            }
        })
        // The hero and "open your own" tile still work without the list
        .catch(error => console.error('Could not load the scene list:', error));
});

// Exhibitions the visitor made live in this browser's IndexedDB (see src/core/library.js, which
// owns the database; the names here must match it).
function showMyExhibitions() {
    const open = indexedDB.open('3drishya', 1);
    open.onupgradeneeded = () => {
        open.result.createObjectStore('projects', { keyPath: 'id' });
        open.result.createObjectStore('files');
    };
    open.onsuccess = () => {
        const db = open.result;
        const all = db.transaction('projects').objectStore('projects').getAll();
        all.onsuccess = () => {
            const projects = all.result.sort((a, b) => b.updated - a.updated);
            if (!projects.length) return;
            const grid = document.getElementById('mineGrid');
            for (const project of projects) grid.appendChild(myCard(db, project));
            document.getElementById('mine').hidden = false;
        };
    };
}

function myCard(db, project) {
    const li = document.createElement('li');
    li.className = 'scene-card';
    const url = `src/viewer.html?project=${encodeURIComponent(project.id)}`;

    const link = document.createElement('a');
    link.href = `${url}&mode=edit`;
    const thumb = document.createElement('span');
    thumb.className = 'scene-thumb';
    if (project.thumb) {
        const img = document.createElement('img');
        img.alt = '';
        img.src = URL.createObjectURL(project.thumb);
        thumb.appendChild(img);
    }
    const text = document.createElement('span');
    text.className = 'scene-text';
    const title = document.createElement('span');
    title.className = 'scene-name';
    title.textContent = project.title || 'Untitled exhibition';
    const meta = document.createElement('span');
    meta.className = 'scene-meta';
    meta.textContent = `Edited ${new Date(project.updated).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`;
    text.append(title, meta);
    link.append(thumb, text);

    const actions = document.createElement('div');
    actions.className = 'scene-actions';
    const view = document.createElement('a');
    view.href = url;
    view.textContent = 'View';
    // Deleting asks twice in place, rather than with a browser dialog
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Delete';
    remove.addEventListener('click', () => {
        if (remove.dataset.armed !== 'yes') {
            remove.dataset.armed = 'yes';
            remove.textContent = 'Delete for good?';
            setTimeout(() => { remove.dataset.armed = ''; remove.textContent = 'Delete'; }, 4000);
            return;
        }
        const transaction = db.transaction(['projects', 'files'], 'readwrite');
        transaction.objectStore('projects').delete(project.id);
        transaction.objectStore('files').delete(IDBKeyRange.bound(`${project.id}|`, `${project.id}|\uffff`));
        transaction.oncomplete = () => {
            li.remove();
            if (!document.getElementById('mineGrid').children.length) document.getElementById('mine').hidden = true;
        };
    });
    actions.append(view, remove);

    li.append(link, actions);
    return li;
}
