import * as THREE from 'three';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { extension, IMAGE_EXTENSIONS, MODEL_EXTENSIONS, SPLAT_EXTENSIONS } from '../core/assetStore.js';
import { BUNDLE_EXTENSION } from '../core/bundle.js';
import { library } from '../core/library.js';
import { findItem, uid } from '../core/schema.js';
import { countErased, setErased, splatCount } from '../core/splats.js';
import { $, h } from '../dom.js';
import { frameSplats } from '../framing.js';
import { createBrush } from './brush.js';
import { createCommands } from './commands.js';
import './editor.css';
import { createFilmstrip } from './filmstrip.js';
import { createHandles } from './handles.js';
import { createHistory } from './history.js';
import { createInspector } from './inspector.js';
import { createModalMoves } from './modal.js';
import { createPanels } from './panels.js';
import { createShare } from './share.js';
import { createSplatTools } from './splatTools.js';
import { createTourEditor } from './tourEditor.js';

// Edit mode. The document is the source of truth: every change goes through change(), which
// records it for undo, rebuilds what the scene needs, redraws the panels and saves.
//
// This file holds the core (selection, undo, the gizmo, adding and removing things, saving) and
// wires the parts together. Each part gets `ed`, the editor's own interface:
//   panels.js      top bar, tool rail, scene list        inspector.js   properties of the selection
//   tourEditor.js  views in the scene, look-through      filmstrip.js   the tour along the bottom
//   splatTools.js  crop, level, measure, align, specks   modal.js       G and R moves
//   share.js       Share and Add-from-library dialogs    commands.js    keys, search, shortcut sheet
export function createEditor(app) {
    const { stage, ex, nav, assets } = app;
    const root = $('editor-root');
    const state = {
        selected: null,
        tool: 'move', // move | rotate | scale | crop | brush | lasso | measure | level | align
        placing: null, // { apply(point, hit), hint } while the next click on a surface places something
        panels: true, // the side panels (Tab)
        strip: true, // the tour filmstrip is open (T)
        isolated: null, // id of the only thing shown (/), or null
    };
    let active = false;

    const history = createHistory(() => ed.render());
    const snapshot = () => JSON.stringify(ex.doc);

    async function restore(json) {
        ex.doc = JSON.parse(json);
        await afterChange();
        ed.tour.restored();
    }

    // Run an edit on the document and make it one undo step
    async function change(edit) {
        const before = snapshot();
        await edit(ex.doc);
        await commit(before);
    }
    // For edits made directly while dragging: call with the snapshot taken before the drag
    async function commit(before) {
        const after = snapshot();
        if (before === after) return;
        history.push({ undo: () => restore(before), redo: () => restore(after) });
        await afterChange();
    }

    async function afterChange() {
        const failed = await ex.sync();
        if (failed.length) app.toast(`Couldn't load a file: ${failed[0].message ?? failed[0]}`, 8);
        if (state.selected && !findItem(ex.doc, state.selected)) state.selected = null;
        if (state.isolated && !findItem(ex.doc, state.isolated)) state.isolated = null;
        applyIsolation();
        attachGizmo();
        ed.tour.update();
        ed.splats.update();
        ed.render();
        scheduleSave();
    }

    // "Show only this": everything else is hidden in the editor, without touching the document
    function applyIsolation() {
        if (!state.isolated) return;
        const doc = ex.doc;
        for (const item of [...doc.splats, ...doc.objects, ...doc.texts]) {
            const node = ex.nodes.get(item.id);
            if (node && item.id !== state.isolated) node.visible = false;
        }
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
            commit(dragBefore);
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
    // Hold Ctrl while dragging the gizmo to move in steps
    function setSnap(on) {
        gizmo.setTranslationSnap(on ? 0.1 : null);
        gizmo.setRotationSnap(on ? THREE.MathUtils.degToRad(15) : null);
        gizmo.setScaleSnap(on ? 0.1 : null);
    }
    addEventListener('keydown', event => { if (event.key === 'Control') setSnap(true); });
    addEventListener('keyup', event => { if (event.key === 'Control') setSnap(false); });
    addEventListener('blur', () => setSnap(false));

    const TOOL_MODES = { move: 'translate', rotate: 'rotate', scale: 'scale' };
    function attachGizmo() {
        const found = findItem(ex.doc, state.selected);
        const node = found && ex.nodes.get(state.selected);
        const usable = active && node && TOOL_MODES[state.tool] && found.kind !== 'waypoint' && !found.item.hidden && !ed.tour.mode && !ed.modal.active;
        if (!usable) { gizmo.detach(); gizmoHelper.visible = false; return; }
        // A stop's marker is a point: it can only be moved
        gizmo.setMode(found.kind === 'stop' ? 'translate' : TOOL_MODES[state.tool]);
        gizmo.setSpace(gizmo.mode === 'scale' || found.kind === 'eraser' ? 'local' : 'world');
        gizmo.attach(node);
        gizmoHelper.visible = true;
    }

    function select(id) {
        state.selected = id;
        ed.tour.selectionChanged();
        attachGizmo();
        ed.render();
    }

    const SPLAT_TOOLS = ['crop', 'brush', 'lasso', 'measure', 'level', 'align'];
    function setTool(tool) {
        if (state.tool === tool && SPLAT_TOOLS.includes(tool)) tool = 'move'; // pressing a tool's key again leaves it
        const previous = state.tool;
        state.tool = tool;
        state.placing = null;
        brush.setTool(tool === 'brush' || tool === 'lasso' ? tool : null);
        if (brush.tool && !brushTarget()) app.toast('Select a splat to erase from.');
        ed.splats.toolChanged(tool, previous);
        attachGizmo();
        ed.render();
    }

    // The splat a splat tool works on: the selected one, the one the selected volume belongs
    // to, or the only one there is
    function targetSplat() {
        const found = findItem(ex.doc, state.selected);
        return found?.kind === 'splat' ? found.item : found?.kind === 'eraser' ? found.parent : ex.doc.splats.length === 1 ? ex.doc.splats[0] : null;
    }

    // Nearest surface under a view point: { point, object, id } or null
    function surfaceAt(x, y, targets) {
        const hit = stage.pick(x, y, targets ?? [...ex.splatMeshes(), ...ex.objectNodes()]);
        return hit ? { point: hit.point, object: hit.object, id: ex.idOf(hit.object) } : null;
    }

    // Clicking in the view selects what is under the cursor (or does what the tool does there)
    let press = null;
    const pointer = { x: 0, y: 0, inside: false }; // last known cursor position over the view
    stage.canvas.addEventListener('pointerdown', event => { press = { x: event.clientX, y: event.clientY, button: event.button }; });
    stage.canvas.addEventListener('pointermove', event => { pointer.x = event.offsetX; pointer.y = event.offsetY; pointer.inside = true; });
    stage.canvas.addEventListener('pointerleave', () => { pointer.inside = false; });
    stage.canvas.addEventListener('pointerup', event => {
        if (!active || !press || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 5) return;
        const x = event.offsetX, y = event.offsetY;
        // A right-click that didn't drag: the short menu for that spot
        if (press.button === 2) return ed.panels.contextMenu(event.clientX, event.clientY, surfaceAt(x, y));
        if (press.button !== 0) return;
        if (gizmo.dragging || gizmo.axis) return; // the click was on a gizmo handle
        if (ed.tour.mode) return; // looking through a view or previewing: clicks don't select

        if (state.placing) {
            const hit = surfaceAt(x, y);
            if (!hit) return app.toast('Click on a surface to place it.');
            const place = state.placing;
            state.placing = event.shiftKey && place.repeat ? place : null;
            place.apply(hit.point, hit);
            return ed.render();
        }
        if (ed.splats.click(x, y, event)) return;
        const hit = stage.pick(x, y, ex.markerNodes())
            ?? stage.pick(x, y, [...ex.objectNodes(), ...ex.textNodes()])
            ?? stage.pick(x, y, ex.splatMeshes());
        select(hit ? ex.idOf(hit.object) : null);
    });

    // ---- Adding things ----
    const inFront = () => stage.controls.target.toArray();
    const viewDistance = () => stage.camera.position.distanceTo(stage.controls.target);
    const baseName = name => name.replace(/\.[^.]+$/, '');

    // New models, pictures and text start in front of the camera, then wait for a click that
    // says where they go. Esc leaves them where they are.
    function placeNew(id) {
        const found = findItem(ex.doc, id);
        if (!found || !ex.splatMeshes().length) return;
        state.placing = {
            hint: 'Click a surface to put it there. Esc leaves it where it is.',
            apply: point => change(() => {
                const node = ex.nodes.get(id);
                const position = point.clone();
                // Stand it on the surface, not half way through it
                if (node && found.kind === 'object') position.y += point.y - new THREE.Box3().setFromObject(node).min.y;
                else if (found.kind === 'text') position.y += viewDistance() * 0.05;
                found.item.position = position.toArray();
            }),
        };
        ed.render();
    }

    // Size new models and pictures to the current view: files come in any unit, and something
    // 100x too big or small is hard to even find
    async function fitNew(added) {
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
    }

    function afterAdding(added, firstSplat) {
        if (firstSplat && ex.doc.splats.length) { frameSplats(ex.splatMeshes(), stage.camera, stage.controls); nav.setSceneScale(); }
        // Once the new files are on screen, save again so the thumbnail shows them
        lastLoad = performance.now();
        setTimeout(() => { wantThumb = true; scheduleSave(); }, 3500);
        const last = added.at(-1);
        if (!last) return;
        select(last.id);
        if (last.kind) placeNew(last.id); // a model or picture
    }

    // Most trainers export y-down, so a new splat starts flipped on X
    const newSplat = (name, asset) => ({ id: uid(), name, asset, position: [0, 0, 0], quaternion: [1, 0, 0, 0], scale: 1, erasers: [] });
    const newObject = (kind, name, asset) => ({
        id: uid(), kind, name, asset, position: inFront(),
        quaternion: kind === 'image' ? stage.camera.quaternion.toArray() : [0, 0, 0, 1], scale: [1, 1, 1], title: '', content: '', fit: true,
    });

    // Files from this computer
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
                const item = newSplat(baseName(file.name), await keep(file));
                doc.splats.push(item);
                added.push(item);
            }
            // A .gltf comes with loose .bin and texture files; they belong to it, not to the scene
            const gltfs = byType(['gltf']);
            const loose = gltfs.length ? files.filter(f => ['bin', ...IMAGE_EXTENSIONS].includes(extension(f.name))) : [];
            for (const file of byType(MODEL_EXTENSIONS)) {
                const item = newObject('model', baseName(file.name), await keep(file));
                if (extension(file.name) === 'gltf' && loose.length) item.files = await Promise.all(loose.map(f => keep(f)));
                doc.objects.push(item);
                added.push(item);
            }
            for (const file of byType(IMAGE_EXTENSIONS).filter(f => !loose.includes(f))) {
                const item = newObject('image', baseName(file.name), await keep(file));
                doc.objects.push(item);
                added.push(item);
            }
            await fitNew(added);
        });
        afterAdding(added, firstSplat);
    }

    // Files that are already hosted: nothing is copied, the exhibition just names them
    async function addHosted(paths) {
        const added = [];
        const firstSplat = ex.doc.splats.length === 0;
        await change(async doc => {
            for (const path of paths) {
                const type = extension(path), name = baseName(decodeURIComponent(path.split('/').pop()));
                if (SPLAT_EXTENSIONS.includes(type)) { const item = newSplat(name, path); doc.splats.push(item); added.push(item); }
                else if (MODEL_EXTENSIONS.includes(type)) { const item = newObject('model', name, path); doc.objects.push(item); added.push(item); }
                else if (IMAGE_EXTENSIONS.includes(type)) { const item = newObject('image', name, path); doc.objects.push(item); added.push(item); }
            }
            await fitNew(added);
        });
        afterAdding(added, firstSplat);
    }

    async function addText(position) {
        const item = { id: uid(), text: 'New text', position: position ?? inFront(), quaternion: stage.camera.quaternion.toArray(), scale: Math.max(0.2, viewDistance() * 0.25), billboard: false, color: '#f1ebe1', background: 'rgba(14,13,12,0.78)' };
        await change(doc => { doc.texts.push(item); });
        select(item.id);
        if (!position) placeNew(item.id);
    }

    // Where a new view goes in the tour: after the selected one, or at the end
    function insertIndex(doc) {
        const index = doc.tour.findIndex(s => s.id === state.selected || s.stop === state.selected);
        return index === -1 ? doc.tour.length : index + 1;
    }

    // A stop remembers the view you are looking from right now. `marker` (a point) puts its
    // hotspot there; an object's stop sits on the object.
    async function addStop({ objectId, marker } = {}) {
        const view = nav.getView();
        const object = objectId && ex.doc.objects.find(o => o.id === objectId);
        const item = {
            id: uid(), title: object?.title || `Stop ${ex.doc.stops.length + 1}`, body: object?.content || '',
            marker: object ? object.position.slice() : marker ?? view.target.slice(), showMarker: true, view, lock: 'orbit',
            ...(object ? { objectId } : {}),
        };
        await change(doc => {
            doc.stops.push(item);
            doc.tour.splice(insertIndex(doc), 0, { id: uid(), stop: item.id, seconds: 3 });
        });
        ed.tour.captured(item.id);
        select(item.id);
    }

    // A waypoint: a view the camera passes through without stopping
    async function addView(view = nav.getView(), index) {
        const step = { id: uid(), view, seconds: 3 };
        await change(doc => { doc.tour.splice(index ?? insertIndex(doc), 0, step); });
        if (index === undefined) ed.tour.captured(step.id);
        select(step.id);
        return step;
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

    function toggleHidden(id) {
        const item = findItem(ex.doc, id)?.item;
        if (!item || !('position' in item)) return;
        change(() => { if (item.hidden) delete item.hidden; else item.hidden = true; });
    }

    function isolate(id) {
        state.isolated = state.isolated || !id ? null : id;
        afterChange();
    }

    // Put the selection (or everything) in the middle of the view
    function frame() {
        const found = findItem(ex.doc, state.selected), node = found && ex.nodes.get(state.selected);
        const view = found && (found.kind === 'waypoint' ? found.item.view : found.kind === 'stop' && !node ? found.item.view : null);
        if (found?.kind === 'waypoint' && view) return nav.flyTo(view, 0.7);
        if (!node) { frameSplats(ex.splatMeshes(), stage.camera, stage.controls); nav.setSceneScale(); return; }
        const sphere = new THREE.Sphere();
        if (found.kind === 'splat') node.getBoundingBox(true).applyMatrix4(node.matrixWorld).getBoundingSphere(sphere);
        else if (found.kind === 'object' || found.kind === 'text') new THREE.Box3().setFromObject(node).getBoundingSphere(sphere);
        else sphere.set(node.getWorldPosition(new THREE.Vector3()), viewDistance() * 0.25);
        const direction = stage.camera.position.clone().sub(stage.controls.target).normalize();
        const distance = Math.max(sphere.radius, 0.05) / Math.tan(THREE.MathUtils.degToRad(stage.camera.fov / 2)) * 1.15;
        nav.flyTo({ position: sphere.center.clone().addScaledVector(direction, distance).toArray(), target: sphere.center.toArray() }, 0.6).then(() => nav.setSceneScale());
    }

    // ---- Brush and lasso ----
    function brushTarget() {
        const item = targetSplat();
        const mesh = item && !item.hidden && ex.nodes.get(item.id);
        if (!mesh?.packedSplats?.packedArray) return null;
        if (!ex.masks.has(item.id)) ex.masks.set(item.id, new Uint8Array(Math.ceil(splatCount(mesh) / 8)));
        return { id: item.id, mesh, bits: ex.masks.get(item.id) };
    }
    // Erase (or bring back) a list of splats as one undo step
    function eraseSplats({ id, mesh, bits, indices, erased = true, applied = false }) {
        if (!indices.length) return;
        const apply = on => () => { setErased(mesh, bits, indices, on); masksChanged(id); };
        if (!applied) setErased(mesh, bits, indices, erased);
        history.push({ undo: apply(!erased), redo: apply(erased) });
        masksChanged(id);
    }
    const brush = createBrush(app, { getTarget: brushTarget, onStroke: stroke => eraseSplats({ ...stroke, applied: true }) });
    const dirtyMasks = new Set();
    function masksChanged(id) {
        dirtyMasks.add(id);
        ed.render();
        scheduleSave();
    }
    function restoreErased(id) {
        const mesh = ex.nodes.get(id), bits = ex.masks.get(id);
        if (!mesh || !bits) return;
        const indices = [];
        for (let i = 0, n = splatCount(mesh); i < n; i++) if (bits[i >> 3] & (1 << (i & 7))) indices.push(i);
        eraseSplats({ id, mesh, bits, indices: Uint32Array.from(indices), erased: false });
    }

    // ---- Saving (to this browser) ----
    let saveTimer = null, lastThumb = 0, lastLoad = 0, wantThumb = false, saving = Promise.resolve();
    function scheduleSave() {
        setSaved(false);
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => { saving = saving.then(save).catch(reportSaveError); }, 800);
    }
    function reportSaveError(error) {
        console.error(error);
        app.toast(error?.name === 'QuotaExceededError'
            ? 'This browser is out of storage for the site. Use Share to keep your work.'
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
        // view may still be blank, and not while the camera is somewhere on the tour
        const now = performance.now();
        if (active && !ed.tour.mode && !ed.tour.busy && doc.splats.length && now - lastLoad > 3000 && (wantThumb || now - lastThumb > 15000)) {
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

    // ---- Layout: panels docked at the edges, the view in what is left ----
    const SIZES = { top: 46, left: 232, right: 296, strip: 172, stripClosed: 40 };
    function layout() {
        const insets = active
            ? { top: SIZES.top, left: state.panels ? SIZES.left : 0, right: state.panels ? SIZES.right : 0, bottom: state.strip ? SIZES.strip : SIZES.stripClosed }
            : {};
        for (const side of ['top', 'left', 'right', 'bottom']) document.body.style.setProperty(`--ed-${side}`, `${insets[side] ?? 0}px`);
        root.classList.toggle('no-panels', !state.panels);
        root.classList.toggle('strip-closed', !state.strip);
        stage.setInsets(insets);
    }

    // ---- The editor's own interface, shared with its parts ----
    const ed = {
        app, state, history, root,
        get active() { return active; },
        gizmo, gizmoHelper, pointer,
        snapshot, change, commit, afterChange,
        select, setTool, attachGizmo, targetSplat, surfaceAt, viewDistance,
        addFiles, addHosted, addText, addStop, addView, addEraser, remove, duplicate, toggleHidden, isolate, frame,
        eraseSplats, restoreErased, brushTarget, flushSave, layout,
        placeOnSurface(apply, hint = 'Click a surface in the view to place it. Esc cancels.') { state.placing = { apply, hint }; ed.render(); },
        erasedCount: id => countErased(ex.masks.get(id)),
        render() {
            if (!active || !ex.doc) return;
            ed.panels.render();
            ed.inspector.render();
            ed.filmstrip.render();
        },
    };
    ed.brush = brush;
    ed.handles = createHandles(stage);
    ed.commands = createCommands(ed);
    ed.modal = createModalMoves(ed);
    ed.tour = createTourEditor(ed);
    ed.splats = createSplatTools(ed);
    ed.panels = createPanels(ed);
    ed.inspector = createInspector(ed, ed.panels.inspectorPanel);
    ed.filmstrip = createFilmstrip(ed, ed.panels.stripPanel);
    ed.share = createShare(ed);

    // ---- Commands: every action, its key, and where it shows up in search ----
    const add = ed.commands.add;
    const has = () => !!state.selected;
    add({ id: 'move', group: 'Tools', label: 'Move', keys: '1', run: () => setTool('move') });
    add({ id: 'rotate', group: 'Tools', label: 'Rotate', keys: '2', run: () => setTool('rotate') });
    add({ id: 'scale', group: 'Tools', label: 'Scale', keys: '3', run: () => setTool('scale') });
    add({ id: 'grab', group: 'Tools', label: 'Move now, following the mouse', keys: 'G', when: has, run: () => ed.modal.start('move') });
    add({ id: 'turn', group: 'Tools', label: 'Rotate now, following the mouse', keys: 'R', when: has, run: () => ed.modal.start('rotate') });
    add({ id: 'crop', group: 'Splat tools', label: 'Crop box', keys: 'C', run: () => setTool('crop') });
    add({ id: 'brush', group: 'Splat tools', label: 'Brush: erase splats', keys: 'B', run: () => setTool('brush') });
    add({ id: 'lasso', group: 'Splat tools', label: 'Lasso: erase inside a loop', keys: 'L', run: () => setTool('lasso') });
    add({ id: 'measure', group: 'Splat tools', label: 'Measure and set real scale', keys: 'M', run: () => setTool('measure') });
    add({ id: 'level', group: 'Splat tools', label: 'Level the floor', run: () => setTool('level') });
    add({ id: 'brush-smaller', group: 'Splat tools', label: 'Smaller brush', keys: '[', when: () => state.tool === 'brush', run: () => { brush.radius = Math.max(4, brush.radius - 6); ed.render(); } });
    add({ id: 'brush-larger', group: 'Splat tools', label: 'Larger brush', keys: ']', when: () => state.tool === 'brush', run: () => { brush.radius = Math.min(160, brush.radius + 6); ed.render(); } });

    add({ id: 'add-view', group: 'Tour', label: 'Add a view from where you are looking', keys: 'K', run: () => addView() });
    add({ id: 'add-stop', group: 'Tour', label: 'Add a stop at the surface under the cursor', keys: 'N', run: () => { const hit = pointer.inside ? surfaceAt(pointer.x, pointer.y) : null; addStop({ marker: hit?.point.toArray() }); } });
    add({ id: 'through', group: 'Tour', label: 'Look through the selected view', keys: '0', when: () => !!ed.tour.viewOf(state.selected), run: () => ed.tour.toggleThrough() });
    add({ id: 'previous-view', group: 'Tour', label: 'Previous view', keys: ',', run: () => ed.tour.step(-1) });
    add({ id: 'next-view', group: 'Tour', label: 'Next view', keys: '.', run: () => ed.tour.step(1) });
    add({ id: 'earlier', group: 'Tour', label: 'Move the view earlier', keys: 'Alt+ArrowLeft', run: () => ed.tour.reorder(-1) });
    add({ id: 'later', group: 'Tour', label: 'Move the view later', keys: 'Alt+ArrowRight', run: () => ed.tour.reorder(1) });
    add({ id: 'play', group: 'Tour', label: 'Play the tour from the selected view', keys: 'Space', run: () => ed.tour.togglePlay() });
    add({ id: 'strip', group: 'Tour', label: 'Open or collapse the filmstrip', keys: 'T', run: () => { state.strip = !state.strip; layout(); ed.render(); } });

    add({ id: 'frame', group: 'View', label: 'Frame the selection', keys: 'F', run: frame });
    add({ id: 'panels', group: 'View', label: 'Hide or show the panels', keys: 'Tab', run: () => { state.panels = !state.panels; layout(); } });
    add({ id: 'hide', group: 'View', label: 'Hide or show the selection', keys: 'H', when: has, run: () => toggleHidden(state.selected) });
    add({ id: 'isolate', group: 'View', label: 'Show only the selection', keys: '/', when: () => has() || !!state.isolated, run: () => isolate(state.selected) });
    add({ id: 'preview', group: 'View', label: 'Preview as a visitor', keys: 'P', run: () => app.setMode('view') });

    add({ id: 'undo', group: 'Edit', label: 'Undo', keys: 'Mod+Z', run: () => history.undo() });
    add({ id: 'redo', group: 'Edit', label: 'Redo', keys: ['Mod+Shift+Z', 'Mod+Y'], run: () => history.redo() });
    add({ id: 'duplicate', group: 'Edit', label: 'Duplicate', keys: 'Mod+D', when: has, run: () => duplicate(state.selected) });
    add({ id: 'delete', group: 'Edit', label: 'Delete', keys: ['Delete', 'Backspace'], when: has, run: () => remove(state.selected) });
    add({
        id: 'escape', group: 'Edit', label: 'Cancel what is in progress, then deselect', keys: 'Escape', run() {
            if (ed.panels.closeOverlays()) return;
            if (state.placing) { state.placing = null; ed.render(); }
            else if (ed.tour.mode) ed.tour.exit();
            else if (SPLAT_TOOLS.includes(state.tool)) setTool('move');
            else if (state.isolated) isolate(null);
            else select(null);
        },
    });

    add({ id: 'add-library', group: 'Add', label: 'Add a splat or model from the hosted library', run: () => ed.share.openLibrary() });
    add({ id: 'add-files', group: 'Add', label: 'Add files from this computer', run: () => ed.panels.pickFiles() });
    add({ id: 'add-text', group: 'Add', label: 'Add text', run: () => addText() });
    add({ id: 'share', group: 'App', label: 'Share', keys: 'Mod+S', run: () => ed.share.open() });
    add({ id: 'search', group: 'App', label: 'Search every command', keys: 'Mod+K', run: () => ed.commands.openPalette() });
    add({ id: 'shortcuts', group: 'App', label: 'Shortcut sheet', keys: '?', run: () => ed.commands.openSheet() });

    addEventListener('keydown', event => {
        if (!active) {
            // P returns from a preview to editing
            if (event.key.toLowerCase() === 'p' && app.project && app.mode === 'view' && !/^(INPUT|TEXTAREA)$/.test(event.target.tagName)) app.setMode('edit');
            return;
        }
        ed.commands.handle(event);
    });

    // Leaving with a save still pending would lose the last edit
    addEventListener('beforeunload', () => { if (active && saveTimer) flushSave(); });
    addEventListener('visibilitychange', () => { if (active && document.hidden) flushSave(); });

    return {
        addFiles,
        ed, // for the console and for tests
        enter() {
            active = true;
            root.hidden = false;
            nav.focusOnDoubleClick = true;
            layout();
            setTool('move');
            ed.tour.enter();
        },
        leave() {
            active = false;
            root.hidden = true;
            brush.setTool(null);
            state.placing = null;
            state.isolated = null;
            ed.modal.cancel();
            ed.panels.closeOverlays();
            ed.splats.toolChanged(null, state.tool);
            ed.tour.leave();
            gizmo.detach();
            gizmoHelper.visible = false;
            layout();
            flushSave();
        },
    };
}
