import qrcode from 'qrcode-generator';
import { assetUrl, publicAssetBase, siteUrl } from '../assets.js';
import { extension, IMAGE_EXTENSIONS, MODEL_EXTENSIONS, SPLAT_EXTENSIONS } from '../core/assetStore.js';
import { BUNDLE_EXTENSION, configFiles, writeBundle, zipFiles } from '../core/bundle.js';
import { bakeWithoutErased, countErased } from '../core/splats.js';
import { download, fill, h } from '../dom.js';

// Sharing. An exhibition is shared as a small folder (exhibition.json, a thumbnail, the brush
// masks) that names its splats and models by address and holds none of them. It goes into the
// asset repo under exhibitions/<name>/, and a link to that folder opens it on any device.
// The one-file .drishya, with everything inside, stays for offline use.
//
// Also here: the list of files already hosted, for adding to an exhibition without uploading.
export function createShare(ed) {
    const { app } = ed, { ex, assets, stage } = app;
    const dev = import.meta.env.DEV;
    const fileName = ref => decodeURIComponent(ref.split(/[?#]/)[0].split('/').pop());
    const slugOf = title => title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'exhibition';
    const close = () => ed.commands.close();
    const header = title => h('header', {}, h('h2', {}, title), h('button', { class: 'ed-icon', onclick: close, 'aria-label': 'Close' }, '×'));

    // Every splat and model the exhibition uses, and whether other devices can reach it
    function files() {
        const list = [];
        const add = (ref, owner, key, folder) => { if (ref) list.push({ ref, owner, key, folder, local: assets.isLocal(ref) }); };
        for (const splat of ex.doc.splats) { add(splat.asset, splat, 'asset', 'ksplats'); add(splat.mobileAsset, splat, 'mobileAsset', 'ksplats'); }
        for (const object of ex.doc.objects) {
            add(object.asset, object, 'asset', 'objs');
            (object.files ?? []).forEach((ref, i) => { if (assets.isLocal(ref)) list.push({ ref, owner: object.files, key: i, folder: 'objs', local: true }); });
        }
        return list;
    }
    // Names in the asset store carry a random prefix; hosted names shouldn't
    const hostedPath = file => `/data/${file.folder}/${fileName(file.ref).replace(/^[a-z0-9]{8}-/, '')}`;

    // ---- The dev server can write straight into a checkout of the asset repo ----
    let devInfo = null;
    async function devTarget() {
        if (!dev) return null;
        devInfo ??= await fetch('/__save?kind=info').then(r => r.ok ? r.json() : null).catch(() => null);
        return devInfo;
    }
    const devWrite = (query, body) => fetch(`/__save?${new URLSearchParams(query)}`, { method: 'POST', body }).then(async r => { if (!r.ok) throw new Error(await r.text() || `HTTP ${r.status}`); });

    // ---- Share dialog ----
    let slug = null, bake = false, written = false;
    async function open() {
        await ed.flushSave();
        slug ??= slugOf(ex.doc.title);
        written = false;
        draw(await devTarget());
    }

    function draw(target) {
        const list = files(), local = list.filter(f => f.local);
        const hasMasks = ex.doc.splats.some(s => countErased(ex.masks.get(s.id)));
        const folder = `${publicAssetBase}/exhibitions/${slug}/`;
        // The live site's address, if this build knows it (VITE_PUBLIC_SITE); otherwise wherever we are
        const viewer = new URL('src/viewer.html', import.meta.env.VITE_PUBLIC_SITE ? `${import.meta.env.VITE_PUBLIC_SITE.replace(/\/$/, '')}/` : new URL(siteUrl('/'), location.href));
        viewer.search = `?src=${encodeURIComponent(folder)}`;
        const here = new URL(siteUrl('/src/viewer.html'), location.href);
        here.search = `?src=${encodeURIComponent(`/exhibitions/${slug}/`)}`;
        const redraw = () => draw(target);

        const fileRow = file => {
            const path = h('input', { type: 'text', value: hostedPath(file), 'aria-label': 'Where the hosted copy is' });
            return h('div', { class: `sh-file${file.local ? ' local' : ''}` },
                h('span', { class: 'sh-name', title: file.ref }, fileName(file.ref).replace(/^[a-z0-9]{8}-/, '')),
                h('span', { class: `ed-tag ${file.local ? 'warn' : 'ok'}` }, file.local ? 'Only on this computer' : 'Hosted'),
                file.local && h('div', { class: 'sh-fix' },
                    path,
                    target && h('button', { onclick: () => hostFile(file, path.value, true).then(redraw), title: `Copy the file into ${target.root} and use it from there` }, 'Copy into the asset repo'),
                    h('button', { onclick: () => download(assets.get(file.ref), fileName(path.value)), title: 'Save the file, to add it to the asset repo yourself' }, 'Download'),
                    h('button', { onclick: () => hostFile(file, path.value, false).then(redraw), title: 'Check that the file is at this address, then use it from there' }, 'It is hosted here')));
        };

        ed.commands.show(h('div', { class: 'ed-dialog ed-share' },
            header('Share'),
            h('div', { class: 'ed-dialog-body' },
                h('h3', {}, 'A link that opens anywhere'),
                h('p', { class: 'ed-note' }, 'The link carries the arrangement, text and tour. The splats and models are loaded from where they are hosted, so each one has to be on the asset host first.'),
                h('div', { class: 'sh-files' }, list.length ? list.map(fileRow) : h('p', { class: 'ed-empty' }, 'No splats or models yet.')),
                local.length > 0 && h('p', { class: 'ed-note warn' }, `${local.length} file${local.length > 1 ? 's are' : ' is'} only on this computer. Put ${local.length > 1 ? 'them' : 'it'} in the asset repo at the path shown, push, then press "It is hosted here".`),
                h('label', { class: 'ed-field' }, h('span', {}, 'Folder name'),
                    h('input', { type: 'text', value: slug, onchange: event => { slug = slugOf(event.target.value); redraw(); } })),
                h('div', { class: 'ed-actions' },
                    h('button', { class: 'primary', disabled: local.length > 0 || !list.length, onclick: () => exportConfig(null), title: 'A small zip: exhibition.json, the thumbnail and the brush masks' }, 'Download the folder (.zip)'),
                    target && h('button', { disabled: local.length > 0 || !list.length, onclick: () => exportConfig(target).then(() => { written = true; redraw(); }) }, `Write into ${target.label}`)),
                h('ol', { class: 'ed-note sh-steps' },
                    h('li', {}, target ? `"Write into ${target.label}" puts the folder at exhibitions/${slug}/ and lists it in exhibitions/index.json.` : `Unzip into exhibitions/${slug}/ in the asset repo. Run scripts/build-asset-index.mjs there to list it on the home page.`),
                    h('li', {}, 'Commit and push the asset repo.'),
                    h('li', {}, 'Once GitHub Pages has published it, this link opens the exhibition:')),
                h('div', { class: 'sh-link' },
                    qr(viewer.href),
                    h('div', {},
                        h('input', { type: 'text', readOnly: true, value: viewer.href, onfocus: event => event.target.select(), 'aria-label': 'Link to the exhibition' }),
                        h('div', { class: 'ed-actions' },
                            h('button', { onclick: () => navigator.clipboard.writeText(viewer.href).then(() => app.toast('Link copied.'), () => app.toast('Select the link and copy it by hand.')) }, 'Copy the link'),
                            written && h('a', { class: 'button-like', href: here.href, target: '_blank' }, 'Open it from this dev server')),
                        h('p', { class: 'ed-note' }, `Add &stop=3 to the link to open at the third stop.${dev && !import.meta.env.VITE_PUBLIC_SITE ? ' This link points at the dev server: on the live site it starts with the site\'s address (set VITE_PUBLIC_SITE in .env.development to show that here).' : ''}`),
                        target && !target.repo && h('p', { class: 'ed-note warn' }, 'No checkout of the asset repo was found beside this one, so "Write into" goes to public/, which only this dev server serves. Set ASSET_REPO to the checkout\'s path and restart to write there.'))),

                h('h3', {}, 'One file with everything'),
                h('p', { class: 'ed-note' }, 'A .drishya holds the splats too: large, but it opens offline and needs no hosting. Send it to anyone; they open it from the home page.'),
                hasMasks && h('label', { class: 'ed-check' },
                    h('input', { type: 'checkbox', checked: bake, onchange: event => { bake = event.target.checked; } }),
                    'Remove brushed-away splats from the file (smaller; drops view-dependent shine)'),
                h('div', { class: 'ed-actions' }, h('button', { onclick: () => { close(); exportBundle(bake && hasMasks); } }, 'Download .drishya')))));
    }

    function qr(text) {
        const code = qrcode(0, 'M');
        code.addData(text);
        code.make();
        const count = code.getModuleCount(), scale = Math.max(2, Math.floor(148 / count)), size = count * scale + 16;
        const canvas = h('canvas', { width: size, height: size, class: 'sh-qr', title: 'Scan to open the exhibition' });
        const pen = canvas.getContext('2d');
        pen.fillStyle = '#f1ebe1';
        pen.fillRect(0, 0, size, size);
        pen.fillStyle = '#0e0d0c';
        for (let row = 0; row < count; row++) for (let column = 0; column < count; column++) if (code.isDark(row, column)) pen.fillRect(8 + column * scale, 8 + row * scale, scale, scale);
        return canvas;
    }

    // Switch a file from the copy on this computer to a hosted one at `path`
    async function hostFile(file, path, copy) {
        path = path.trim();
        if (!/^(\/data\/|https?:\/\/)/.test(path)) return app.toast('The address should start with /data/ or https://');
        try {
            if (copy) {
                app.status(`Copying ${fileName(path)}…`);
                await devWrite({ kind: 'asset', path }, assets.get(file.ref));
            }
            const response = await fetch(assetUrl(path), { method: 'HEAD' });
            if (!response.ok) throw new Error(`nothing is at ${assetUrl(path)} yet (HTTP ${response.status})`);
            // The same bytes at a new address: brush masks stay valid
            await ed.change(() => { file.owner[file.key] = path; });
            app.toast(`Using the hosted copy of ${fileName(path)}.`);
        } catch (error) {
            app.toast(`Couldn't switch: ${error.message ?? error}`, 9);
        }
        app.status('');
    }

    async function exportConfig(target) {
        try {
            await ed.flushSave();
            const entries = await configFiles(ex.doc, assets, app.thumb ?? await stage.thumbnail());
            if (!target) {
                download(await zipFiles(entries), `${slug}.zip`);
                return app.toast(`Downloaded ${slug}.zip (${(entries.reduce((sum, [, bytes]) => sum + bytes.length, 0) / 1024).toFixed(0)} KB). Unzip it into exhibitions/${slug}/ in the asset repo.`, 9);
            }
            for (const [path, bytes] of entries) await devWrite({ kind: 'exhibition', slug, file: path, title: ex.doc.title }, bytes);
            app.toast(`Wrote exhibitions/${slug}/ into ${target.label}. Commit and push it to publish.`, 9);
        } catch (error) {
            console.error(error);
            app.toast(`Couldn't export: ${error.message ?? error}`, 9);
        }
    }

    async function exportBundle(baked) {
        app.status('Preparing the file…');
        try {
            await ed.flushSave();
            let doc = ex.doc;
            const temporary = [];
            if (baked) {
                // Write each brushed splat out again without the erased ones
                doc = structuredClone(doc);
                for (const splat of doc.splats) {
                    const bits = ex.masks.get(splat.id), mesh = ex.nodes.get(splat.id);
                    if (!mesh || !bits || !countErased(bits)) continue;
                    app.status(`Cleaning ${splat.name}…`);
                    const ref = `bundle:assets/${splat.id}-cleaned.spz`;
                    assets.set(ref, new Blob([await bakeWithoutErased(mesh, bits)]));
                    temporary.push(ref);
                    splat.asset = ref;
                    delete splat.mask;
                }
            }
            const blob = await writeBundle(doc, assets, app.thumb, text => app.status(text));
            for (const ref of temporary) assets.blobs.delete(ref);
            download(blob, `${ex.doc.title.replace(/[^\w \-]+/g, '').trim() || 'exhibition'}.${BUNDLE_EXTENSION}`);
            app.toast(`Exported (${(blob.size / 1e6).toFixed(1)} MB). Send the file to anyone; they open it from the home page.`, 9);
        } catch (error) {
            console.error(error);
            app.toast(`Export failed: ${error.message ?? error}`, 10);
        }
        app.status('');
    }

    // ---- Hosted library ----
    // What is on the asset host. Its data/index.json lists it; without one, fall back to the
    // files the site's own scenes use.
    let hosted = null;
    async function hostedFiles() {
        const kinds = path => SPLAT_EXTENSIONS.includes(extension(path)) ? 'Splat' : MODEL_EXTENSIONS.includes(extension(path)) ? 'Model' : IMAGE_EXTENSIONS.includes(extension(path)) ? 'Picture' : null;
        try {
            const index = await fetch(assetUrl('/data/index.json')).then(r => r.json());
            return index.files.filter(f => kinds(f.path) && !/-phone\.|_mobile\./.test(f.path)).map(f => ({ path: f.path, kind: kinds(f.path), size: f.size }));
        } catch { /* no index there: use the scenes */ }
        const found = new Map();
        const note = (path, scene) => { if (path && kinds(path) && !found.has(path)) found.set(path, { path, kind: kinds(path), scene }); };
        const { files: scenes } = await fetch(siteUrl('/data/scenes/index.json')).then(r => r.json());
        await Promise.all(scenes.map(async file => {
            const scene = file.replace(/\.conf$/, '');
            const conf = await fetch(siteUrl(`/data/scenes/${encodeURIComponent(file)}`)).then(r => r.json()).catch(() => null);
            for (const item of [...conf?.ksplats ?? [], ...conf?.objects ?? []]) note(item.path, scene);
            for (const item of [...conf?.splats ?? [], ...(conf?.version ? conf.objects ?? [] : [])]) note(item.asset, scene);
        }));
        return [...found.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.path.localeCompare(b.path));
    }

    async function openLibrary() {
        const chosen = new Set();
        const search = h('input', { type: 'text', placeholder: 'Filter by name…', 'aria-label': 'Filter the library' });
        const rows = h('div', { class: 'lib-list' }, h('p', { class: 'ed-empty' }, 'Looking at what is hosted…'));
        const addButton = h('button', { class: 'primary', disabled: true, onclick: () => { close(); ed.addHosted([...chosen]); } }, 'Add');
        const draw = () => {
            const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
            const shown = (hosted ?? []).filter(f => words.every(w => f.path.toLowerCase().includes(w)));
            addButton.disabled = !chosen.size;
            addButton.textContent = chosen.size ? `Add ${chosen.size}` : 'Add';
            fill(rows, shown.length ? shown.map(f => h('label', { class: 'lib-row' },
                h('input', { type: 'checkbox', checked: chosen.has(f.path), onchange: event => { if (event.target.checked) chosen.add(f.path); else chosen.delete(f.path); draw(); } }),
                h('span', { class: 'lib-name' }, fileName(f.path)),
                h('span', { class: 'ed-tag' }, f.kind),
                h('span', { class: 'lib-meta' }, f.size ? `${(f.size / 1e6).toFixed(0)} MB` : f.scene ? `in ${f.scene}` : '')))
                : h('p', { class: 'ed-empty' }, hosted ? 'Nothing matches.' : 'The library couldn\'t be read. Add files from this computer instead.'));
        };
        search.addEventListener('input', draw);
        ed.commands.show(h('div', { class: 'ed-dialog ed-library' },
            header('Add from the hosted library'),
            h('div', { class: 'ed-dialog-body' },
                h('p', { class: 'ed-note' }, 'These files are already on the asset host, so an exhibition built from them can be shared with a link straight away.'),
                search, rows,
                h('div', { class: 'ed-actions' }, addButton, h('button', { onclick: () => { close(); ed.panels.pickFiles(); } }, 'From this computer instead…')))));
        search.focus();
        hosted ??= await hostedFiles().catch(error => { console.warn(error); return null; });
        draw();
    }

    return { open, openLibrary };
}
