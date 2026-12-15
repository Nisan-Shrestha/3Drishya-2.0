import * as THREE from 'three';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { extension, IMAGE_EXTENSIONS, MODEL_EXTENSIONS, SPLAT_EXTENSIONS } from '../core/assetStore.js';
import { BUNDLE_EXTENSION, writeBundle } from '../core/bundle.js';
import { library } from '../core/library.js';
import { findItem, uid } from '../core/schema.js';
import { bakeWithoutErased, countErased, setErased, splatCount } from '../core/splats.js';
import { $, download, fill, h, pickFiles } from '../dom.js';
import { frameSplats } from '../framing.js';
import { createBrush } from './brush.js';
import './editor.css';
import { createHistory } from './history.js';
import { createInspector } from './inspector.js';
import { createTourHelpers } from './tourHelpers.js';

// Edit mode. The document is the source of truth: every change goes through change(), which
// records it for undo, rebuilds what the scene needs, redraws the panels and saves.
export function createEditor(app) {
    const { stage, ex, nav, assets } = app;
    const root = $('editor-root');
    const state = { selected: null, tool: 'move', snap: false, placing: null };
    let active = false;

    const history = createHistory(() => renderToolbar());
    const snapshot = () => JSON.stringify(ex.doc);

    async function restore(json) {
        ex.doc = JSON.parse(json);
        await afterChange();
    }

    // Run an edit on the document and make it one undo step
    async function change(edit) {
        const before = snapshot();
        await edit(ex.doc);
        const after = snapshot();
        if (before === after) return;
        history.push({ undo: () => restore(before), redo: () => restore(after) });
        await afterChange();
    }

    async function afterChange() {
        const failed = await ex.sync();
        if (failed.length) app.toast(`Couldn't load a file: ${failed[0].message ?? failed[0]}`, 8);
        if (state.selected && !findItem(ex.doc, state.selected)) state.selected = null;
        attachGizmo();
        tourHelpers.update();
        render();
        scheduleSave();
    }

    // ---- Selection and the gizmo ----
    const gizmo = new TransformControls(stage.camera, stage.canvas);
    const gizmoHelper = gizmo.getHelper();
    stage.scene.add(gizmoHelper);
    let dragBefore = null, dragScale = null;

    gizmo.addEventListener('dragging-changed', event => {
        nav.enabled = !event.value;
        const node = gizmo.object;
        if (event.value) {
            dragBefore = snapshot();
            dragScale = node.scale.clone();
        } else if (node) {
            ex.read(node.userData.id);
            const before = dragBefore, after = snapshot();
            if (before !== after) history.push({ undo: () => restore(before), redo: () => restore(after) });
            afterChange();
        }
    });
    // Splats (a Spark limit) and text panels only scale evenly: follow whichever axis was pulled
    gizmo.addEventListener('objectChange', () => {
        const node = gizmo.object;
        if (gizmo.mode !== 'scale' || !['splat', 'text'].includes(node.userData.kind)) return;
        const ratios = ['x', 'y', 'z'].map(axis => node.scale[axis] / dragScale[axis]);
        const ratio = ratios.reduce((best, r) => Math.abs(r - 1) > Math.abs(best - 1) ? r : best, 1);
        node.scale.copy(dragScale).multiplyScalar(Math.max(ratio, 1e-3));
    });

    const TOOL_MODES = { move: 'translate', rotate: 'rotate', scale: 'scale' };
    function attachGizmo() {
        const found = findItem(ex.doc, state.selected);
        const node = found && ex.nodes.get(state.selected);
        const usable = active && node && TOOL_MODES[state.tool] && found.kind !== 'waypoint' && !found.item.hidden;
        if (!usable) { gizmo.detach(); gizmoHelper.visible = false; return; }
        // A stop's marker is a point: it can only be moved
        gizmo.setMode(found.kind === 'stop' ? 'translate' : TOOL_MODES[state.tool]);
        gizmo.setSpace(gizmo.mode === 'scale' || found.kind === 'eraser' ? 'local' : 'world');
        gizmo.setTranslationSnap(state.snap ? 0.1 : null);
        gizmo.setRotationSnap(state.snap ? THREE.MathUtils.degToRad(15) : null);
        gizmo.attach(node);
        gizmoHelper.visible = true;
    }

    function select(id) {
        state.selected = id;
        attachGizmo();
        render();
    }

    function setTool(tool) {
        state.tool = tool;
        state.placing = null;
        brush.setTool(tool === 'brush' || tool === 'lasso' ? tool : null);
        if (brush.tool && !brushTarget()) app.toast('Select a splat to erase from.');
        attachGizmo();
        render();
    }

    // Clicking in the view selects what is under the cursor
    let press = null;
    stage.canvas.addEventListener('pointerdown', event => { press = { x: event.clientX, y: event.clientY, button: event.button }; });
    stage.canvas.addEventListener('pointerup', event => {
        if (!active || !press || press.button !== 0 || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 5) return;
        if (gizmo.dragging || gizmo.axis) return; // the click was on a gizmo handle
        const x = event.offsetX, y = event.offsetY;

        if (state.placing) {
            const hit = stage.pick(x, y, [...ex.splatMeshes(), ...ex.objectNodes()]);
            const place = state.placing;
            state.placing = null;
            if (hit) place(hit.point);
            else app.toast('Click on a surface to place it.');
            return render();
        }
        const hit = stage.pick(x, y, ex.markerNodes())
            ?? stage.pick(x, y, [...ex.objectNodes(), ...ex.textNodes()])
            ?? stage.pick(x, y, ex.splatMeshes());
        select(hit ? ex.idOf(hit.object) : null);
    });

    // ---- Adding things ----
    const inFront = () => stage.controls.target.toArray();
    const viewDistance = () => stage.camera.position.distanceTo(stage.controls.target);

    async function addFiles(files) {
        const byType = types => files.filter(f => types.includes(extension(f.name)));
        const unknown = files.filter(f => ![...SPLAT_EXTENSIONS, ...MODEL_EXTENSIONS, ...IMAGE_EXTENSIONS, 'bin', BUNDLE_EXTENSION].includes(extension(f.name)));
        if (files.some(f => extension(f.name) === BUNDLE_EXTENSION)) app.toast('To open a .drishya exhibition, use "Open" on the home page.', 7);
        else if (unknown.length) app.toast(`Skipped ${unknown.map(f => f.name).join(', ')}: not a splat, model or image.`, 7);

        const keep = async (file, folder) => {
            const ref = assets.add(file, folder);
            await library.putFile(app.project.id, ref, file);
            return ref;
        };
        const added = [];
        const firstSplat = ex.doc.splats.length === 0;
        await change(async doc => {
            for (const file of byType(SPLAT_EXTENSIONS)) {
                // Most trainers export y-down, so a new splat starts flipped on X
                const item = { id: uid(), name: baseName(file), asset: await keep(file), position: [0, 0, 0], quaternion: [1, 0, 0, 0], scale: 1, erasers: [] };
                doc.splats.push(item);
                added.push(item);
            }
            // A .gltf comes with loose .bin and texture files; they belong to it, not to the scene
            const gltfs = byType(['gltf']);
            const loose = gltfs.length ? files.filter(f => ['bin', ...IMAGE_EXTENSIONS].includes(extension(f.name))) : [];
            for (const file of byType(MODEL_EXTENSIONS)) {
                const item = { id: uid(), kind: 'model', name: baseName(file), asset: await keep(file), position: inFront(), quaternion: [0, 0, 0, 1], scale: [1, 1, 1], title: '', content: '', fit: true };
                if (extension(file.name) === 'gltf' && loose.length) item.files = await Promise.all(loose.map(f => keep(f)));
                doc.objects.push(item);
                added.push(item);
            }
            for (const file of byType(IMAGE_EXTENSIONS).filter(f => !loose.includes(f))) {
                const item = { id: uid(), kind: 'image', name: baseName(file), asset: await keep(file), position: inFront(), quaternion: stage.camera.quaternion.toArray(), scale: [1, 1, 1], title: '', content: '', fit: true };
                doc.objects.push(item);
                added.push(item);
            }
            // Load them, then size new models and pictures to the current view: files come in
            // any unit, and something 100x too big or small is hard to even find
            await ex.sync();
            const viewSize = viewDistance() * 0.35;
            for (const item of added.filter(i => i.fit)) {
                delete item.fit;
                const node = ex.nodes.get(item.id);
                if (!node) continue;
                const size = new THREE.Box3().setFromObject(node).getSize(new THREE.Vector3());
                const factor = viewSize / (Math.max(size.x, size.y, size.z) || 1);
                item.scale = [factor, factor, factor];
            }
        });
        if (firstSplat && ex.doc.splats.length) { frameSplats(ex.splatMeshes(), stage.camera, stage.controls); nav.setSceneScale(); }
        // Once the new files are on screen, save again so the thumbnail shows them
        lastLoad = performance.now();
        setTimeout(() => { wantThumb = true; scheduleSave(); }, 3500);
        if (added.length) select(added.at(-1).id);
    }
    const baseName = file => file.name.replace(/\.[^.]+$/, '');

    async function addText() {
        const item = { id: uid(), text: 'New text', position: inFront(), quaternion: stage.camera.quaternion.toArray(), scale: Math.max(0.2, viewDistance() * 0.25), billboard: false, color: '#f1ebe1', background: 'rgba(14,13,12,0.78)' };
        await change(doc => { doc.texts.push(item); });
        select(item.id);
    }

    // A stop remembers the view you are looking from right now
    async function addStop(objectId) {
        const view = nav.getView();
        const object = objectId && ex.doc.objects.find(o => o.id === objectId);
        const item = {
            id: uid(), title: object?.title || `Stop ${ex.doc.stops.length + 1}`, body: object?.content || '',
            marker: object ? object.position.slice() : view.target.slice(), showMarker: true, view, lock: 'orbit',
            ...(object ? { objectId } : {}),
        };
        await change(doc => {
            doc.stops.push(item);
            doc.tour.push({ id: uid(), stop: item.id });
        });
        select(item.id);
    }

    async function addWaypoint() {
        const step = { id: uid(), view: nav.getView() };
        await change(doc => {
            // After the selected tour step, or at the end
            const index = doc.tour.findIndex(s => s.id === state.selected || s.stop === state.selected);
            doc.tour.splice(index === -1 ? doc.tour.length : index + 1, 0, step);
        });
        select(step.id);
    }

    async function addEraser(splatId, shape) {
        const mesh = ex.nodes.get(splatId), item = findItem(ex.doc, splatId)?.item;
        if (!mesh || !item) return;
        // Start as a box a third of the splat's size at its middle, in the splat's own space
        const box = mesh.getBoundingBox(true);
        const size = box.getSize(new THREE.Vector3()).multiplyScalar(1 / 6);
        const eraser = { id: uid(), shape, position: box.getCenter(new THREE.Vector3()).toArray(), quaternion: [0, 0, 0, 1], size: size.toArray().map(v => Math.max(v, 0.01)), keepInside: false };
        await change(() => { item.erasers.push(eraser); });
        state.tool = 'move';
        select(eraser.id);
    }

    async function remove(id) {
        const found = findItem(ex.doc, id);
        if (!found) return;
        await change(doc => {
            found.list.splice(found.list.indexOf(found.item), 1);
            if (found.kind === 'stop') doc.tour = doc.tour.filter(step => step.stop !== id);
            if (found.kind === 'object') for (const stop of doc.stops) if (stop.objectId === id) delete stop.objectId;
            if (found.kind === 'splat') {
                // Morphs into it, and what stops said about its own morph, go with it
                for (const splat of doc.splats) if (splat.morph?.to === id) { delete splat.morph; for (const stop of doc.stops) delete stop.morph?.[splat.id]; }
                for (const stop of doc.stops) delete stop.morph?.[id];
            }
        });
    }

    async function duplicate(id) {
        const found = findItem(ex.doc, id);
        if (!found || found.kind === 'waypoint' || found.kind === 'stop') return;
        const copy = structuredClone(found.item);
        copy.id = uid();
        if (copy.name) copy.name += ' copy';
        delete copy.mask; // brushed-away splats belong to the original
        delete copy.morph;
        for (const eraser of copy.erasers ?? []) eraser.id = uid();
        if (found.kind !== 'eraser') copy.position[0] += viewDistance() * 0.15; // beside the original, not on top of it
        await change(() => { found.list.push(copy); });
        select(copy.id);
    }

    // ---- Brush and lasso ----
    // They work on the selected splat (or the splat of the selected erase volume, or the only one)
    function brushTarget() {
        const found = findItem(ex.doc, state.selected);
        const item = found?.kind === 'splat' ? found.item : found?.kind === 'eraser' ? found.parent : ex.doc.splats.length === 1 ? ex.doc.splats[0] : null;
        const mesh = item && !item.hidden && ex.nodes.get(item.id);
        if (!mesh?.packedSplats?.packedArray) return null;
        if (!ex.masks.has(item.id)) ex.masks.set(item.id, new Uint8Array(Math.ceil(splatCount(mesh) / 8)));
        return { id: item.id, mesh, bits: ex.masks.get(item.id) };
    }
    const brush = createBrush(app, {
        getTarget: brushTarget,
        onStroke({ id, mesh, bits, indices }) {
            const apply = erased => () => { setErased(mesh, bits, indices, erased); masksChanged(id); };
            history.push({ undo: apply(false), redo: apply(true) });
            masksChanged(id);
        },
    });
    const dirtyMasks = new Set();
    function masksChanged(id) {
        dirtyMasks.add(id);
        render();
        scheduleSave();
    }
    function restoreErased(id) {
        const mesh = ex.nodes.get(id), bits = ex.masks.get(id);
        if (!mesh || !bits) return;
        const indices = [];
        for (let i = 0, n = splatCount(mesh); i < n; i++) if (bits[i >> 3] & (1 << (i & 7))) indices.push(i);
        if (!indices.length) return;
        const list = Uint32Array.from(indices);
        const apply = erased => () => { setErased(mesh, bits, list, erased); masksChanged(id); };
        apply(false)();
        history.push({ undo: apply(true), redo: apply(false) });
    }

    // ---- Saving (to this browser) and exporting (to a file) ----
    let saveTimer = null, lastThumb = 0, lastLoad = 0, wantThumb = false, saving = Promise.resolve();
    function scheduleSave() {
        setSaved(false);
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => { saving = saving.then(save).catch(reportSaveError); }, 800);
    }
    function reportSaveError(error) {
        console.error(error);
        app.toast(error?.name === 'QuotaExceededError'
            ? 'This browser is out of storage for the site. Export the exhibition to keep your work.'
            : `Couldn't save: ${error?.message ?? error}`, 10);
    }
    async function save() {
        const id = app.project.id, doc = ex.doc;
        // The erased-splat masks are files of their own; the document just names them
        for (const splat of doc.splats) {
            const bits = ex.masks.get(splat.id);
            const ref = `bundle:masks/${splat.id}.bin`;
            if (bits && countErased(bits)) {
                if (dirtyMasks.has(splat.id) || !assets.get(ref)) {
                    const blob = new Blob([bits]);
                    assets.set(ref, blob);
                    await library.putFile(id, ref, blob);
                }
                splat.mask = ref;
            } else {
                delete splat.mask;
            }
            dirtyMasks.delete(splat.id);
        }
        // A fresh thumbnail now and then, but not in the moments after a file loads, when the
        // view may still be blank
        const now = performance.now();
        if (active && doc.splats.length && now - lastLoad > 3000 && (wantThumb || now - lastThumb > 15000)) {
            app.thumb = await stage.thumbnail();
            lastThumb = now;
            wantThumb = false;
        }
        await library.saveProject({ id, title: doc.title, doc, thumb: app.thumb });
        setSaved(true);
    }
    function setSaved(saved) {
        const label = root.querySelector('.save-state');
        if (label) label.textContent = saved ? 'Saved in this browser' : 'Saving…';
    }
    async function flushSave() {
        clearTimeout(saveTimer);
        wantThumb = true; // leaving the editor: keep a picture of how it looks now
        saving = saving.then(save).catch(reportSaveError);
        await saving;
    }

    async function exportBundle({ bake }) {
        app.status('Preparing the file…');
        try {
            await flushSave();
            let doc = ex.doc;
            const temporary = [];
            if (bake) {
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

    // Dev server only: write the exhibition into public/data as a scene of the site itself.
    // It has to use files hosted with the site (/data/...), not files added from disk.
    async function publishToSite() {
        const name = ex.doc.title.trim();
        if ([...ex.doc.splats, ...ex.doc.objects].some(item => assets.isLocal(item.asset)))
            return app.toast('Site scenes must use files from public/data (asset paths starting with /data/).', 9);
        const post = (kind, body) => fetch(`/__save?kind=${kind}&name=${encodeURIComponent(name)}`, { method: 'POST', body }).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); });
        try {
            await post('scene', JSON.stringify(ex.doc));
            await post('thumb', await stage.thumbnail());
            app.toast(`Wrote public/data/scenes/${name}.conf. Commit it to publish.`, 8);
        } catch (error) { app.toast(`Couldn't write the scene: ${error.message}`, 8); }
    }

    // ---- Panels ----
    const toolbar = h('div', { class: 'ed-toolbar panel' });
    const outliner = h('div', { class: 'ed-outliner panel' });
    const inspectorPanel = h('div', { class: 'ed-inspector panel' });
    const hint = h('div', { class: 'ed-hint panel' });
    root.append(toolbar, outliner, inspectorPanel, hint);

    const api = {
        app, state, change, select, remove, duplicate, addEraser, addStop, addWaypoint, restoreErased, setTool,
        placeOnSurface(apply) { state.placing = apply; render(); },
        erasedCount: id => countErased(ex.masks.get(id)),
    };
    const inspector = createInspector(api, inspectorPanel);
    const tourHelpers = createTourHelpers(app);

    const button = (label, onclick, options = {}) => h('button', { onclick, title: options.title, class: options.on ? 'on' : options.class, disabled: options.disabled }, label);

    let exportOpen = false, bakeOnExport = false;
    function renderToolbar() {
        const hasMasks = ex.doc?.splats.some(s => countErased(ex.masks.get(s.id)));
        fill(toolbar,
            h('a', { class: 'back', href: '../' }, '← Home'),
            h('input', {
                class: 'ed-title', value: ex.doc?.title ?? '', placeholder: 'Exhibition title', 'aria-label': 'Exhibition title',
                onchange: event => change(doc => { doc.title = event.target.value.trim() || 'Untitled exhibition'; document.title = `${doc.title} · 3Drishya`; }),
            }),
            h('span', { class: 'ed-group' },
                button('Add files', async () => addFiles(await pickFiles({ multiple: true })), { title: 'Splats (.ksplat .splat .ply .spz .sog), models (.glb .gltf) and images. You can also drop them on the page.', class: 'primary' }),
                button('Text', addText, { title: 'Add a text panel' }),
                button('Stop', () => addStop(), { title: 'Add a stop at the current view: a place the camera locks, with text' })),
            h('span', { class: 'ed-group' },
                button('Move', () => setTool('move'), { on: state.tool === 'move', title: 'Move the selection (1)' }),
                button('Rotate', () => setTool('rotate'), { on: state.tool === 'rotate', title: 'Rotate the selection (2)' }),
                button('Scale', () => setTool('scale'), { on: state.tool === 'scale', title: 'Scale the selection (3)' }),
                button('Snap', () => { state.snap = !state.snap; attachGizmo(); render(); }, { on: state.snap, title: 'Move in steps of 0.1 and rotate in steps of 15°' })),
            h('span', { class: 'ed-group' },
                button('Brush', () => setTool(state.tool === 'brush' ? 'move' : 'brush'), { on: state.tool === 'brush', title: 'Erase splats under a brush (B)' }),
                button('Lasso', () => setTool(state.tool === 'lasso' ? 'move' : 'lasso'), { on: state.tool === 'lasso', title: 'Erase splats inside a loop you draw (L)' }),
                state.tool === 'brush' && h('input', { type: 'range', min: 4, max: 120, value: brush.radius, title: 'Brush size', oninput: event => { brush.radius = Number(event.target.value); } })),
            h('span', { class: 'ed-group' },
                button('Undo', () => history.undo(), { disabled: !history.canUndo, title: 'Undo (Ctrl/Cmd+Z)' }),
                button('Redo', () => history.redo(), { disabled: !history.canRedo, title: 'Redo (Ctrl/Cmd+Shift+Z)' })),
            h('span', { class: 'ed-spacer' }),
            h('span', { class: 'save-state' }, 'Saved in this browser'),
            button('Preview', () => app.setMode('view'), { title: 'See it as a visitor would (P)' }),
            h('span', { class: 'ed-export' },
                button('Export', () => { exportOpen = !exportOpen; renderToolbar(); }, { class: 'primary', title: 'Save the exhibition as one file you can share' }),
                exportOpen && h('div', { class: 'ed-popover panel' },
                    h('p', {}, 'Saves everything (splats, models, text, tour) into one .drishya file. Anyone can open it from the home page; nothing is uploaded.'),
                    hasMasks && h('label', { class: 'ed-check' },
                        h('input', { type: 'checkbox', checked: bakeOnExport, onchange: event => { bakeOnExport = event.target.checked; } }),
                        'Remove brushed-away splats from the file (smaller; drops view-dependent shine)'),
                    button('Download .drishya', () => { exportOpen = false; renderToolbar(); exportBundle({ bake: bakeOnExport && hasMasks }); }, { class: 'primary' }),
                    import.meta.env.DEV && button('Write as a site scene (dev)', () => { exportOpen = false; renderToolbar(); publishToSite(); }))));
    }

    function renderOutliner() {
        const doc = ex.doc;
        const row = (id, label, options = {}) => h('div', {
            class: `ed-row${state.selected === id ? ' selected' : ''}${options.indent ? ' indent' : ''}${options.item?.hidden ? ' dim' : ''}`,
            onclick: () => select(id),
        },
            h('span', { class: 'ed-row-label' }, label),
            options.item && h('button', {
                class: 'ed-icon', title: options.item.hidden ? 'Show' : 'Hide',
                onclick: event => { event.stopPropagation(); change(() => { if (options.item.hidden) delete options.item.hidden; else options.item.hidden = true; }); },
            }, options.item.hidden ? '○' : '●'),
            options.actions);
        const section = (title, rows, empty) => [h('h3', {}, title), rows.length ? rows : h('p', { class: 'ed-empty' }, empty)];

        const tourRows = doc.tour.map((step, index) => {
            const stop = step.stop && doc.stops.find(s => s.id === step.stop);
            const move = by => event => {
                event.stopPropagation();
                change(d => { const [moved] = d.tour.splice(index, 1); d.tour.splice(index + by, 0, moved); });
            };
            return row(stop ? stop.id : step.id, stop ? `${doc.stops.indexOf(stop) + 1}. ${stop.title || 'Stop'}` : 'Waypoint', {
                actions: [
                    h('button', { class: 'ed-icon', title: 'Earlier', disabled: index === 0, onclick: move(-1) }, '↑'),
                    h('button', { class: 'ed-icon', title: 'Later', disabled: index === doc.tour.length - 1, onclick: move(1) }, '↓'),
                    stop && h('button', { class: 'ed-icon', title: 'Take out of the tour (stays a hotspot)', onclick: event => { event.stopPropagation(); change(d => { d.tour.splice(index, 1); }); } }, '×'),
                ],
            });
        });
        const hotspotsOnly = doc.stops.filter(stop => !doc.tour.some(step => step.stop === stop.id));

        fill(outliner,
            h('div', { class: `ed-row${state.selected ? '' : ' selected'}`, onclick: () => select(null) }, h('span', { class: 'ed-row-label' }, 'Exhibition settings')),
            ...section('Splats', doc.splats.flatMap(splat => [
                row(splat.id, splat.name, { item: splat }),
                ...splat.erasers.map(eraser => row(eraser.id, eraser.keepInside ? 'Crop volume' : 'Erase volume', { indent: true, item: eraser })),
            ]), 'Add a splat file to begin.'),
            ...section('Objects', doc.objects.map(object => row(object.id, object.name, { item: object })), 'Models and pictures.'),
            ...section('Text', doc.texts.map(text => row(text.id, text.text.split('\n')[0] || 'Text', { item: text })), 'Labels and captions.'),
            ...section('Tour', tourRows, 'Add stops; the tour visits them in this order.'),
            h('div', { class: 'ed-actions' },
                button('Add waypoint here', addWaypoint, { title: 'A point the camera flies through on its way to the next stop, using the current view' }),
                doc.tour.length > 0 && button('Play', () => { app.setMode('view').then(() => app.tour.start()); }, { title: 'Preview the tour' })),
            hotspotsOnly.length > 0 && [
                h('h3', {}, 'Hotspots (not in the tour)'),
                hotspotsOnly.map(stop => row(stop.id, `${doc.stops.indexOf(stop) + 1}. ${stop.title || 'Stop'}`, {
                    actions: h('button', { class: 'ed-icon', title: 'Add to the tour', onclick: event => { event.stopPropagation(); change(d => { d.tour.push({ id: uid(), stop: stop.id }); }); } }, '+'),
                })),
            ]);
    }

    const HINTS = {
        brush: 'Brush: drag to erase splats (it goes through everything under the brush). Right-drag and scroll still move the camera.',
        lasso: 'Lasso: draw a loop around splats to erase them. Right-drag and scroll still move the camera.',
    };
    function render() {
        if (!active || !ex.doc) return;
        renderToolbar();
        renderOutliner();
        inspector.render();
        hint.textContent = state.placing ? 'Click a surface in the view to place it. Esc cancels.' : HINTS[state.tool] ?? '';
        hint.hidden = !hint.textContent;
    }

    // ---- Keyboard ----
    addEventListener('keydown', event => {
        if (!active) {
            // P returns from a preview to editing
            if (event.key.toLowerCase() === 'p' && app.project && app.mode === 'view' && !/^(INPUT|TEXTAREA)$/.test(event.target.tagName)) app.setMode('edit');
            return;
        }
        if (/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return;
        const command = event.metaKey || event.ctrlKey;
        const key = event.key.toLowerCase();
        if (command && key === 'z') { event.preventDefault(); return event.shiftKey ? history.redo() : history.undo(); }
        if (command && key === 'y') { event.preventDefault(); return history.redo(); }
        if (command && key === 'd') { event.preventDefault(); return duplicate(state.selected); }
        if (command || event.altKey) return;
        if (key === '1') setTool('move');
        else if (key === '2') setTool('rotate');
        else if (key === '3') setTool('scale');
        else if (key === 'b') setTool(state.tool === 'brush' ? 'move' : 'brush');
        else if (key === 'l') setTool(state.tool === 'lasso' ? 'move' : 'lasso');
        else if (key === 'p') app.setMode('view');
        else if (key === 'escape') {
            if (state.placing) { state.placing = null; render(); }
            else if (brush.tool) setTool('move');
            else select(null);
        } else if ((key === 'delete' || key === 'backspace') && state.selected) remove(state.selected);
    });

    // Leaving with a save still pending would lose the last edit
    addEventListener('beforeunload', () => { if (active && saveTimer) flushSave(); });
    addEventListener('visibilitychange', () => { if (active && document.hidden) flushSave(); });

    return {
        addFiles,
        enter() {
            active = true;
            root.hidden = false;
            nav.focusOnDoubleClick = true;
            tourHelpers.update();
            setTool('move');
        },
        leave() {
            active = false;
            root.hidden = true;
            brush.setTool(null);
            state.placing = null;
            gizmo.detach();
            gizmoHelper.visible = false;
            tourHelpers.hide();
            flushSave();
        },
    };
}
