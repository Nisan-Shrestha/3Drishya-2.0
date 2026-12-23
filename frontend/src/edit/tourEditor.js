import * as THREE from 'three';
import { createPath } from '../core/path.js';
import { uid } from '../core/schema.js';
import { splatCenters, splatCount } from '../core/splats.js';
import { tourViews } from '../core/tour.js';
import { h } from '../dom.js';
import { applyCameraView } from '../framing.js';

// The tour, as things in the scene. Every saved view is drawn as a small camera you can grab:
// drag it to move it, drag its diamond to aim it, click the route to add a view in between.
// "Look through" puts the editor's camera at a view, and moving around then edits that view.
// Playing or scrubbing moves the camera along the route, as a visitor's would.
export function createTourEditor(ed) {
    const { app } = ed, { stage, ex, nav } = app;
    const { camera, controls } = stage;
    const BRASS = new THREE.Color(0xd9ad55), PLASTER = new THREE.Color(0xcfc6b6), WHITE = new THREE.Color(0xffffff), BRICK = new THREE.Color(0xe0553a);

    const group = new THREE.Group();
    group.visible = false;
    group.renderOrder = 25;
    stage.scene.add(group);
    const material = new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true, opacity: 0.95 });

    const thumbs = new Map(); // view id -> small canvas
    const thumbKeys = new Map(); // view id -> the view its thumbnail shows, as JSON
    const markers = new Map(); // view id -> handle
    let targetHandle = null, insertHandle = null, insertAt = null;

    const tour = {
        mode: null, // null | 'through' (looking through a view) | 'play' (camera on the route)
        busy: false, // thumbnails are being made
        playing: false,
        time: 0,
        thumbs,
        update, enter, leave, exit, restored, selectionChanged, captured,
        viewOf, views, total, step, reorder, setStop, moveTo,
        toggleThrough, lookThrough, togglePlay, scrub, flagged: new Set(),
    };

    // ---- What there is ----
    // Tour views in order, then stops that are hotspots only
    function views() {
        const doc = ex.doc;
        if (!doc) return [];
        const list = tourViews(doc);
        for (const stop of doc.stops) if (!list.some(v => v.id === stop.id)) list.push({ id: stop.id, stop, view: stop.view, loose: true });
        return list;
    }
    function viewOf(id) { return id ? views().find(v => v.id === id) ?? null : null; }
    const inTour = () => views().filter(v => !v.loose);
    // Seconds of flight to reach view i from the one before
    const legSeconds = v => v.seconds || 3;
    function total() { return inTour().slice(1).reduce((sum, v) => sum + legSeconds(v), 0); }
    const vec = array => new THREE.Vector3().fromArray(array);

    // ---- Drawing ----
    function update() {
        const doc = ex.doc;
        for (const child of [...group.children]) { group.remove(child); child.geometry.dispose(); }
        if (!doc || !ed.active) { group.visible = false; syncHandles([]); return; }
        const list = views(), route = inTour();
        tour.flagged = findCollisions(route);

        const points = [], colors = [];
        const line = (a, b, color) => { points.push(a.x, a.y, a.z, b.x, b.y, b.z); colors.push(color.r, color.g, color.b, color.r, color.g, color.b); };
        // The route
        if (route.length > 1) {
            const path = createPath(route.map(v => v.view), route.map(v => v.smooth !== false));
            const a = new THREE.Vector3(), b = new THREE.Vector3();
            for (let leg = 0; leg < path.legs; leg++) {
                const color = tour.flagged.has(route[leg + 1].id) ? BRICK : BRASS;
                const steps = path.straight(leg) ? 1 : 24;
                for (let k = 0; k < steps; k++) { path.at(leg, k / steps, a); path.at(leg, (k + 1) / steps, b); line(a.clone(), b.clone(), color); }
            }
        }
        // A small camera at every view
        for (const item of list) {
            const selected = item.id === ed.state.selected;
            const color = selected ? WHITE : item.stop ? BRASS : PLASTER;
            const position = vec(item.view.position), target = vec(item.view.target);
            const forward = target.clone().sub(position);
            const reach = forward.length() || 1;
            forward.normalize();
            const right = new THREE.Vector3().crossVectors(forward, camera.up);
            if (right.lengthSq() < 1e-6) right.set(1, 0, 0);
            right.normalize();
            const up = new THREE.Vector3().crossVectors(right, forward);
            // Sized from how far the view looks, so it suits both tabletop and courtyard scenes
            const size = Math.max(0.02, reach * (selected ? 0.16 : 0.11));
            const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => position.clone().addScaledVector(forward, size).addScaledVector(right, x * size * 0.62).addScaledVector(up, y * size * 0.36));
            corners.forEach((corner, i) => { line(position, corner, color); line(corner, corners[(i + 1) % 4], color); });
            if (selected) line(position, target, new THREE.Color(0x8a8378));
        }
        if (points.length) {
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
            geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
            const lines = new THREE.LineSegments(geometry, material);
            lines.renderOrder = 25;
            lines.frustumCulled = false;
            group.add(lines);
        }
        group.visible = !tour.mode;
        syncHandles(list);
        noteStale(list);
    }

    function syncHandles(list) {
        const wanted = new Set(list.map(v => v.id));
        for (const [id, handle] of markers) if (!wanted.has(id)) { handle.remove(); markers.delete(id); }
        const route = inTour();
        for (const item of list) {
            const number = item.loose ? '' : String(route.findIndex(v => v.id === item.id) + 1);
            const cls = `view${item.stop ? ' stop' : ''}${item.id === ed.state.selected ? ' selected' : ''}${item.loose ? ' loose' : ''}`;
            const title = `${item.stop ? item.stop.title || 'Stop' : 'Waypoint'}: drag to move, Shift-drag for height, double-click to look through`;
            let handle = markers.get(item.id);
            if (!handle) {
                handle = ed.handles.add(viewHandle(item.id));
                markers.set(item.id, handle);
            }
            handle.set({ class: cls, label: number, title });
        }
        const selected = viewOf(ed.state.selected);
        if (selected && !targetHandle) targetHandle = ed.handles.add(aimHandle());
        if (!selected && targetHandle) { targetHandle.remove(); targetHandle = null; }
        ed.handles.show(!tour.mode && ed.active);
    }

    // Where a ray meets the plane a drag moves in: the floor plane through `point`, or with
    // Shift a wall facing the camera (so the drag changes height only)
    function dragPoint(ray, point, vertical) {
        const normal = vertical ? camera.getWorldDirection(new THREE.Vector3()).setY(0).normalize() : new THREE.Vector3(0, 1, 0);
        if (vertical && normal.lengthSq() < 1e-6) return null;
        const hit = ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(normal, point), new THREE.Vector3());
        // A ray nearly along the plane lands absurdly far away; ignore those
        if (!hit || hit.distanceTo(point) > camera.position.distanceTo(point) * 6) return null;
        return vertical ? point.clone().setY(hit.y) : hit;
    }

    let dragging = false;
    function dragHandle(key, getId, extra) {
        let before = null;
        return {
            position: () => { const item = viewOf(getId()); return item ? vec(item.view[key]) : null; },
            start: () => { before = ed.snapshot(); nav.enabled = false; dragging = true; },
            drag(ray, event) {
                const item = viewOf(getId());
                const next = item && dragPoint(ray, vec(item.view[key]), event.shiftKey);
                if (!next) return;
                item.view[key] = next.toArray();
                update();
            },
            end: () => { nav.enabled = true; dragging = false; ed.commit(before); },
            ...extra,
        };
    }
    const viewHandle = id => dragHandle('position', () => id, {
        click: () => ed.select(id),
        dblclick: () => lookThrough(id),
    });
    const aimHandle = () => {
        const handle = dragHandle('target', () => ed.state.selected, {
            class: 'aim', title: 'What this view looks at: drag to aim, Shift-drag for height',
        });
        // Standing in the view itself (just after saving it), its target is dead centre of the
        // screen, right where an orbit drag starts: keep it out of the way until you step back
        const position = handle.position;
        handle.position = () => {
            const item = viewOf(ed.state.selected);
            if (!item || camera.position.distanceTo(vec(item.view.position)) < vec(item.view.position).distanceTo(vec(item.view.target)) * 0.05) return null;
            return position();
        };
        return handle;
    };

    // Hovering the route offers a "+" there; clicking it adds a waypoint at that spot
    stage.canvas.addEventListener('pointermove', event => {
        if (!ed.active || tour.mode || event.buttons || !group.visible) return hideInsert();
        const route = inTour();
        if (route.length < 2) return hideInsert();
        const path = createPath(route.map(v => v.view), route.map(v => v.smooth !== false));
        const position = new THREE.Vector3(), target = new THREE.Vector3();
        let best = null;
        for (let leg = 0; leg < path.legs; leg++) for (let k = 3; k < 22; k++) {
            path.at(leg, k / 24, position, target);
            const at = stage.project(position);
            const distance = at ? Math.hypot(at[0] - event.offsetX, at[1] - event.offsetY) : Infinity;
            if (distance < 10 && (!best || distance < best.distance)) best = { distance, leg, t: k / 24, view: { position: position.toArray(), target: target.toArray() } };
        }
        if (!best) return hideInsert();
        insertAt = best;
        insertHandle ??= ed.handles.add({
            class: 'insert', label: '+', title: 'Add a waypoint here',
            position: () => insertAt && vec(insertAt.view.position),
            click: insertView,
        });
        insertHandle.el.onpointerleave = hideInsert;
    });
    function hideInsert() {
        insertAt = null;
        if (insertHandle) { insertHandle.remove(); insertHandle = null; }
    }
    async function insertView() {
        const at = insertAt, route = inTour();
        if (!at) return;
        hideInsert();
        const next = route[at.leg + 1];
        const index = ex.doc.tour.indexOf(next.step);
        const seconds = legSeconds(next);
        const half = share => Math.max(0.5, Math.round(seconds * share * 2) / 2);
        const step = { id: uid(), view: at.view, seconds: half(at.t) };
        await ed.change(doc => {
            // The leg's time is shared between its two parts
            next.step.seconds = half(1 - at.t);
            doc.tour.splice(index, 0, step);
        });
        ed.select(step.id);
    }

    // ---- Legs that fly through things ----
    // A coarse grid of where the splats are; a leg that passes through a crowded cell is drawn
    // in red. A hint, not a verdict: it knows nothing of doorways or of splats that are hidden.
    let grid = null, gridKey = '';
    function density() {
        const meshes = ex.splatMeshes().filter(m => m.visible && m.packedSplats?.packedArray);
        const key = meshes.map(m => `${m.userData.id}:${m.matrixWorld.elements.map(v => v.toFixed(3)).join()}`).join('|');
        if (key === gridKey) return grid;
        gridKey = key;
        grid = null;
        const points = [], world = new THREE.Vector3();
        for (const mesh of meshes) {
            const centers = splatCenters(mesh), count = splatCount(mesh), every = Math.max(1, Math.floor(count / 60000));
            mesh.updateMatrixWorld();
            for (let i = 0; i < count; i += every) {
                world.set(centers[i * 3], centers[i * 3 + 1], centers[i * 3 + 2]).applyMatrix4(mesh.matrixWorld);
                points.push(world.x, world.y, world.z);
            }
        }
        if (points.length < 3000) return null;
        const axis = k => { const values = []; for (let i = k; i < points.length; i += 3) values.push(points[i]); values.sort((a, b) => a - b); return values[Math.floor(values.length * 0.9)] - values[Math.floor(values.length * 0.1)]; };
        const cell = Math.max(axis(0), axis(1), axis(2)) / 40 || 1;
        const cells = new Map();
        const keyOf = (x, y, z) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
        for (let i = 0; i < points.length; i += 3) { const k = keyOf(points[i], points[i + 1], points[i + 2]); cells.set(k, (cells.get(k) ?? 0) + 1); }
        const counts = [...cells.values()].sort((a, b) => a - b);
        grid = { cells, keyOf, crowded: Math.max(4, counts[Math.floor(counts.length * 0.75)]) };
        return grid;
    }
    function findCollisions(route) {
        const flagged = new Set(), map = route.length > 1 && density();
        if (!map) return flagged;
        const path = createPath(route.map(v => v.view), route.map(v => v.smooth !== false));
        const point = new THREE.Vector3();
        for (let leg = 0; leg < path.legs; leg++) {
            let hits = 0;
            for (let k = 1; k < 16; k++) { path.at(leg, k / 16, point); if ((map.cells.get(map.keyOf(point.x, point.y, point.z)) ?? 0) >= map.crowded) hits++; }
            if (hits >= 2) flagged.add(route[leg + 1].id);
        }
        return flagged;
    }

    // ---- Thumbnails ----
    // A view's thumbnail is a copy of the main view taken while the camera is there. Views that
    // were moved from outside get theirs in a quick pass behind a frozen picture of the screen.
    let thumbTimer = null;
    function noteStale(list) {
        for (const id of [...thumbs.keys()]) if (!list.some(v => v.id === id)) { thumbs.delete(id); thumbKeys.delete(id); }
        if (list.some(v => thumbKeys.get(v.id) !== JSON.stringify(v.view))) {
            clearTimeout(thumbTimer);
            thumbTimer = setTimeout(refreshThumbs, 700);
        }
    }
    function capture(id) {
        const item = viewOf(id);
        if (!item) return;
        const shown = [group.visible, ed.gizmoHelper.visible];
        group.visible = ed.gizmoHelper.visible = false;
        thumbs.set(id, stage.snapshot());
        [group.visible, ed.gizmoHelper.visible] = shown;
        thumbKeys.set(id, JSON.stringify(item.view));
        ed.filmstrip.drawThumb(id);
    }
    // A view that was just saved from the editor's camera: the screen already shows it
    function captured(id) { capture(id); }

    async function refreshThumbs() {
        if (tour.busy || !ed.active || tour.mode || dragging || nav.flying || ed.modal.active || ed.gizmo.dragging || document.hidden) return;
        const todo = views().filter(v => thumbKeys.get(v.id) !== JSON.stringify(v.view));
        if (!todo.length || !ex.splatMeshes().length) return;
        tour.busy = true;
        // Hold a picture of the screen in front while the camera visits each view
        const rect = stage.rect();
        const cover = stage.snapshot(stage.canvas.width, stage.canvas.height);
        cover.className = 'ed-freeze';
        Object.assign(cover.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
        document.body.append(cover);
        const keep = nav.getView();
        nav.enabled = false;
        ed.handles.show(false);
        try {
            for (const item of todo) {
                if (!ed.active) break;
                applyCameraView(item.view, camera, controls);
                await stage.settled();
                capture(item.id);
            }
        } finally {
            applyCameraView(keep, camera, controls);
            await stage.settled(300);
            cover.remove();
            nav.enabled = true;
            tour.busy = false;
            ed.handles.show(!tour.mode && ed.active);
        }
    }

    // ---- Looking through a view ----
    let saved = null; // the editor's own camera, to come back to
    let throughId = null, throughBefore = null, dirtyAt = 0;
    const same = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-5);

    function begin(mode) {
        if (!tour.mode) saved = nav.getView();
        tour.mode = mode;
        nav.stopFlying();
        group.visible = false;
        ed.handles.show(false);
        ed.attachGizmo();
    }
    function lookThrough(id) {
        const item = viewOf(id);
        if (!item) return;
        if (tour.mode === 'through') settleThrough();
        tour.playing = false;
        nav.enabled = true;
        begin('through');
        throughId = id;
        applyCameraView(item.view, camera, controls);
        nav.setSceneScale();
        throughBefore = ed.snapshot();
        dirtyAt = 0;
        if (ed.state.selected !== id) ed.select(id); else ed.render();
    }
    // Write what the camera did into the view as one undo step
    function settleThrough() {
        if (!dirtyAt) return;
        dirtyAt = 0;
        capture(throughId);
        const before = throughBefore;
        throughBefore = ed.snapshot();
        ed.commit(before);
    }
    function toggleThrough() {
        if (tour.mode === 'through') return exit();
        lookThrough(ed.state.selected);
    }
    function exit() {
        if (!tour.mode) return;
        if (tour.mode === 'through') { settleThrough(); if (!dirtyAt) capture(throughId); }
        tour.mode = null;
        tour.playing = false;
        tour.time = 0;
        throughId = null;
        nav.enabled = true;
        if (saved) { applyCameraView(saved, camera, controls); nav.setSceneScale(); }
        saved = null;
        update();
        ed.attachGizmo();
        ed.render();
    }
    // Undo or redo changed the document under us: the camera follows the view, not the reverse
    function restored() {
        const item = tour.mode === 'through' && viewOf(throughId);
        if (tour.mode === 'through' && !item) return exit();
        if (item) { applyCameraView(item.view, camera, controls); dirtyAt = 0; throughBefore = ed.snapshot(); }
    }
    function selectionChanged() {
        if (tour.mode === 'through' && ed.state.selected !== throughId) {
            if (viewOf(ed.state.selected)) lookThrough(ed.state.selected); else exit();
        }
        update();
    }

    // ---- Playing and scrubbing ----
    const ease = t => t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    function startOf(id) {
        let time = 0;
        for (const [i, v] of inTour().entries()) { if (i) time += legSeconds(v); if (v.id === id) return time; }
        return 0;
    }
    function cameraAt(time) {
        const route = inTour();
        if (!route.length) return;
        const path = createPath(route.map(v => v.view), route.map(v => v.smooth !== false));
        let leg = 0, left = Math.max(0, Math.min(total(), time));
        while (leg < path.legs - 1 && left > legSeconds(route[leg + 1])) left -= legSeconds(route[leg + 1]), leg++;
        const t = path.legs ? Math.min(1, left / legSeconds(route[leg + 1])) : 0;
        path.at(leg, ease(t), camera.position, controls.target);
    }
    function scrub(time) {
        if (inTour().length < 2) return;
        if (tour.mode === 'through') exit();
        if (tour.mode !== 'play') begin('play');
        tour.playing = false;
        nav.enabled = true;
        tour.time = time;
        cameraAt(time);
        ed.render();
    }
    function togglePlay() {
        if (inTour().length < 2) return app.toast('Add at least two views to play the tour. K adds the view you are looking from.');
        if (tour.mode === 'through') exit();
        if (tour.playing) { tour.playing = false; nav.enabled = true; return ed.render(); }
        if (tour.mode !== 'play') {
            const selected = viewOf(ed.state.selected);
            tour.time = selected && !selected.loose ? startOf(selected.id) : 0;
            begin('play');
        }
        if (tour.time >= total() - 0.01) tour.time = 0;
        tour.playing = true;
        nav.enabled = false;
        ed.render();
    }

    stage.onFrame(dt => {
        if (tour.mode === 'play' && tour.playing) {
            tour.time += dt;
            if (tour.time >= total()) { tour.time = total(); tour.playing = false; nav.enabled = true; ed.render(); }
            cameraAt(tour.time);
            ed.filmstrip.tick();
        } else if (tour.mode === 'through' && !nav.flying) {
            const item = viewOf(throughId);
            if (!item) return;
            const now = nav.getView();
            if (!same(now.position, item.view.position) || !same(now.target, item.view.target)) {
                item.view.position = now.position;
                item.view.target = now.target;
                dirtyAt = performance.now();
            } else if (dirtyAt && performance.now() - dirtyAt > 450) settleThrough();
        }
    });

    // ---- Changes to the tour itself ----
    function step(by) {
        const route = inTour();
        if (!route.length) return;
        const index = route.findIndex(v => v.id === ed.state.selected);
        const next = route[Math.max(0, Math.min(route.length - 1, index === -1 ? (by > 0 ? 0 : route.length - 1) : index + by))];
        ed.select(next.id);
        if (!tour.mode) nav.flyTo(next.view, 0.6).then(() => nav.setSceneScale());
    }
    // Move a tour view to another place in the order
    function moveTo(id, index) {
        const item = viewOf(id);
        if (!item || item.loose) return;
        return ed.change(doc => {
            const from = doc.tour.indexOf(item.step);
            doc.tour.splice(from, 1);
            doc.tour.splice(Math.max(0, Math.min(doc.tour.length, index)), 0, item.step);
        });
    }
    function reorder(by) {
        const item = viewOf(ed.state.selected);
        if (item && !item.loose) moveTo(item.id, ex.doc.tour.indexOf(item.step) + by);
    }
    // A waypoint becomes a stop (gaining a title, text and a marker), or the reverse
    async function setStop(id, on) {
        const item = viewOf(id);
        if (!item || !!item.stop === on) return;
        let selected = id;
        await ed.change(doc => {
            if (on) {
                const stop = { id: uid(), title: `Stop ${doc.stops.length + 1}`, body: '', marker: item.view.target.slice(), showMarker: true, view: item.view, lock: 'orbit' };
                doc.stops.push(stop);
                delete item.step.view;
                item.step.stop = stop.id;
                selected = stop.id;
            } else {
                doc.stops.splice(doc.stops.indexOf(item.stop), 1);
                delete item.step.stop;
                item.step.view = item.stop.view;
                selected = item.step.id;
            }
        });
        // The same view, under its new id
        for (const map of [thumbs, thumbKeys]) if (map.has(id)) { map.set(selected, map.get(id)); map.delete(id); }
        ed.select(selected);
    }

    function enter() {
        update();
        clearTimeout(thumbTimer);
        thumbTimer = setTimeout(refreshThumbs, 1200);
    }
    function leave() {
        if (tour.mode) exit();
        clearTimeout(thumbTimer);
        hideInsert();
        group.visible = false;
        ed.handles.show(false);
    }

    // The label over the view while the camera is not the editor's own
    const badge = h('div', { class: 'ed-badge', hidden: true });
    ed.root.append(badge);
    tour.badge = () => {
        const item = viewOf(throughId);
        badge.hidden = !tour.mode;
        badge.textContent = tour.mode === 'through'
            ? `Looking through ${item?.stop ? item.stop.title || 'this stop' : 'this waypoint'}. Move around to frame it. Esc to leave.`
            : 'Previewing the tour. Esc to return.';
    };

    return tour;
}
