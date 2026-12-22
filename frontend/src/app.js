import { publicAssetBase, siteUrl } from './assets.js';
import { AssetStore, extension, SPLAT_EXTENSIONS } from './core/assetStore.js';
import { BUNDLE_EXTENSION, readBundle } from './core/bundle.js';
import { createExhibition } from './core/exhibition.js';
import { library } from './core/library.js';
import { createNavigation } from './core/navigation.js';
import { assetRefs, newDoc, normalize, uid } from './core/schema.js';
import { createStage } from './core/stage.js';
import { createTour } from './core/tour.js';
import { $, pickFiles } from './dom.js';
import { applyCameraView, frameSplats } from './framing.js';
import { createViewerUI } from './view/viewer.js';

// One page, two modes. View mode is what a visitor gets; edit mode is loaded on demand, so
// visitors never download the editor.
//   viewer.html?scene=<name>           a scene hosted with the site (public/data/scenes)
//   viewer.html?src=<url>              an exhibition.json at any address (a folder URL works too);
//                                      add &stop=3 to open at its third stop
//   viewer.html?project=<id>           an exhibition saved in this browser
//   viewer.html?mode=edit              a new, empty exhibition
//   viewer.html                        asks for a .drishya or a splat file
const params = new URLSearchParams(location.search);
const stage = createStage($('viewer-canvas'));
const assets = new AssetStore();
const ex = createExhibition(stage, assets);
const nav = createNavigation(stage, { splatMeshes: ex.splatMeshes });

const app = {
    stage, assets, ex, nav,
    mode: 'view',
    project: null, // { id } once the exhibition lives in this browser's library
    sceneName: null, // set when showing a scene hosted with the site
    source: null, // address of the exhibition.json, when opened with ?src=
    editor: null,
    thumb: null,

    status(text) {
        $('status').textContent = text;
        $('status').hidden = !text;
    },

    toast(text, seconds = 4) {
        $('toast').textContent = text;
        $('toast').hidden = false;
        clearTimeout(app.toastTimer);
        app.toastTimer = setTimeout(() => { $('toast').hidden = true; }, seconds * 1000);
    },

    // Show a document. Files it refers to must already be in the asset store (or be URLs).
    async show(doc) {
        app.tour.exit();
        app.ui.reset();
        const failed = await ex.load(doc);
        // Nothing to look at: say so instead of showing a black view
        if (failed.length && doc.splats.length && !ex.splatMeshes().length) {
            ex.clear();
            throw new Error(`The splat files of "${doc.title}" couldn't be loaded. Check your connection and try again.`);
        }
        if (failed.length) app.toast(`${failed.length} file${failed.length > 1 ? 's' : ''} couldn't be loaded.`, 8);
        app.resetView();
        document.title = `${doc.title} · 3Drishya`;
        app.ui.refresh();
    },

    resetView() {
        const start = ex.doc?.start;
        // Visitors on tall phone screens get the saved view from a step further back
        if (start) applyCameraView(start, stage.camera, stage.controls, app.mode === 'view');
        else frameSplats(ex.splatMeshes(), stage.camera, stage.controls);
        nav.setSceneScale();
    },

    async setMode(mode) {
        if (mode === app.mode) return;
        if (mode === 'edit') {
            app.status('Opening the editor…');
            const { createEditor } = await import('./edit/editor.js');
            app.editor ??= createEditor(app);
            app.status('');
            app.tour.exit();
            // Editing always works on a copy kept in this browser
            if (!app.project) await app.adopt();
        }
        app.mode = mode;
        ex.editMode = mode === 'edit';
        document.body.dataset.mode = mode;
        if (mode === 'edit') app.editor.enter(); else app.editor?.leave();
        await ex.sync();
        app.ui.refresh();
        const url = new URL(location.href);
        if (mode === 'edit') url.searchParams.set('mode', 'edit'); else url.searchParams.delete('mode');
        history.replaceState(null, '', url);
    },

    // Turn whatever is showing (a hosted scene, an opened file) into a project in the library
    async adopt() {
        const id = uid() + uid();
        app.project = { id };
        app.sceneName = null;
        // The copy has no folder of its own: files beside the original are named by full address.
        // (Brush masks are already in memory; the editor saves them into the library.)
        const absolute = ref => ref && assets.isRelative(ref) ? assets.address(ref) : ref;
        for (const splat of ex.doc.splats) {
            splat.asset = absolute(splat.asset);
            if (splat.mobileAsset) splat.mobileAsset = absolute(splat.mobileAsset);
            if (splat.mask && assets.isRelative(splat.mask)) splat.mask = `bundle:${splat.mask.slice(2)}`;
        }
        for (const object of ex.doc.objects) {
            object.asset = absolute(object.asset);
            if (object.files) object.files = object.files.map(absolute);
        }
        for (const [ref, blob] of assets.blobs) await library.putFile(id, ref, blob);
        await library.saveProject({ id, title: ex.doc.title, doc: ex.doc, thumb: app.thumb });
        library.persist();
        const url = new URL(location.href);
        url.search = `?project=${id}`;
        history.replaceState(null, '', url);
        app.source = null;
    },
};
app.tour = createTour(app);
app.ui = createViewerUI(app);
window.app = app; // handy in the console

stage.onFrame(dt => { ex.faceCamera(stage.camera); if (ex.doc) ex.advanceMorphs(dt); });
ex.onProgress = text => app.status(text);

// ---- Opening things ----
async function openScene(name) {
    app.sceneName = name;
    const response = await fetch(siteUrl(`/data/scenes/${encodeURIComponent(name)}.conf`));
    if (!response.ok) throw new Error(`There is no scene called "${name}".`);
    await app.show(normalize(await response.json(), name));
}

// An exhibition folder anywhere on the web: exhibition.json names the splats, and paths
// starting "./" are read from the same folder. The JSON is untrusted: it is only ever used as
// data, and its text only ever shown as text.
const trustedOrigins = new Set([location.origin, publicAssetBase && new URL(publicAssetBase).origin].filter(Boolean));
async function openSource(src) {
    const url = new URL(src, location.href);
    if (!/^https?:$/.test(url.protocol)) throw new Error('That address can\'t be opened.');
    if (url.pathname.endsWith('/')) url.pathname += 'exhibition.json';
    if (!trustedOrigins.has(url.origin) && !await confirmSource(url.host)) return showOpenCard();
    app.status('Opening…');
    let raw;
    try {
        const response = await fetch(url, { credentials: 'omit' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        raw = await response.json();
    } catch (error) {
        throw new Error(`The exhibition at ${url.host} couldn't be read (${error.message}). Check the link, and that the host allows other sites to read it.`);
    }
    assets.base = new URL('.', url).href;
    app.source = url.href;
    const folder = decodeURIComponent(url.pathname.split('/').at(-2) ?? '') || 'Exhibition';
    await app.show(normalize(raw, folder));
}
function confirmSource(host) {
    app.status('');
    $('source-host').textContent = host;
    $('source-card').hidden = false;
    return new Promise(resolve => {
        const done = answer => { $('source-card').hidden = true; resolve(answer); };
        $('sourceOpen').onclick = () => done(true);
        $('sourceCancel').onclick = () => done(false);
    });
}

async function openProject(id) {
    const project = await library.loadProject(id, assets);
    if (!project) throw new Error('That exhibition is not saved in this browser.');
    app.project = { id };
    app.thumb = project.thumb ?? null;
    const doc = normalize(project.doc, project.title);
    await app.show(doc);
    // Files left behind by deleted items; safe to drop now, with no undo history to bring them back
    library.pruneFiles(id, assetRefs(doc)).catch(console.warn);
}

async function openFile(file) {
    const type = extension(file.name);
    const title = file.name.replace(/\.[^.]+$/, '');
    if (type === BUNDLE_EXTENSION || type === 'zip') {
        app.status('Opening…');
        const { doc, thumb } = await readBundle(file, assets);
        app.thumb = thumb;
        await app.show(normalize(doc, title));
    } else if (SPLAT_EXTENSIONS.includes(type)) {
        // A lone splat becomes a one-item exhibition. Most trainers export y-down, so start
        // it flipped on X; the editor can flip it back.
        const doc = newDoc(title);
        doc.splats.push({ id: uid(), name: title, asset: assets.add(file), position: [0, 0, 0], quaternion: [1, 0, 0, 0], scale: 1, erasers: [] });
        await app.show(doc);
    } else {
        throw new Error(`"${file.name}" isn't a .drishya exhibition or a splat file.`);
    }
}

function showOpenCard(message) {
    app.status('');
    $('open-card').hidden = false;
    $('open-error').textContent = message ?? '';
    $('open-error').hidden = !message;
}

async function openPicked(file) {
    if (!file) return;
    $('open-card').hidden = true;
    try {
        await openFile(file);
        $('openAnotherButton').hidden = false;
    } catch (error) {
        console.error(error);
        assets.dispose();
        showOpenCard(error.message || `Couldn't read "${file.name}".`);
    }
}

$('openFileButton').addEventListener('click', async () => openPicked((await pickFiles())[0]));
$('openAnotherButton').addEventListener('click', () => { location.href = 'viewer.html'; });
$('editButton').addEventListener('click', () => app.setMode('edit'));

// Drop a file anywhere: in the editor it is added to the exhibition, otherwise it is opened
addEventListener('dragover', event => event.preventDefault());
addEventListener('drop', event => {
    event.preventDefault();
    const files = [...event.dataTransfer.files];
    if (!files.length) return;
    if (app.mode === 'edit') app.editor.addFiles(files);
    else if (!ex.doc) openPicked(files[0]);
});

async function main() {
    stage.start();
    try {
        if (params.get('src')) await openSource(params.get('src'));
        else if (params.get('scene')) await openScene(params.get('scene'));
        else if (params.get('project')) await openProject(params.get('project'));
        else if (params.get('mode') === 'edit') await app.show(newDoc());
        else return showOpenCard();
        if (params.get('mode') === 'edit') await app.setMode('edit');
        // A link to one stop: go straight there
        const stop = ex.doc?.stops[Number(params.get('stop')) - 1];
        if (stop && app.mode === 'view') { app.ui.skipIntro(); app.tour.openStop(stop); }
    } catch (error) {
        console.error(error);
        showOpenCard(error.message || 'That couldn\'t be opened.');
    }
}
main();
