import * as THREE from 'three';
import { PackedSplats, writeSpz } from '@sparkjsdev/spark';
import { library } from '../core/library.js';
import { splatCenters, splatCount } from '../core/splats.js';
import { h } from '../dom.js';

// Getting a raw scan ready to exhibit: crop it, level its floor, give it real-world scale,
// line it up with another scan, clear stray specks, and make a lighter copy for phones.
// Each tool works on one splat: the selected one, or the only one there is.
export function createSplatTools(ed) {
    const { app, state } = ed, { stage, ex, nav } = app;
    const vec = array => new THREE.Vector3().fromArray(array);
    const meshOf = item => item && ex.nodes.get(item.id);
    const isErased = (bits, i) => bits && (bits[i >> 3] & (1 << (i & 7)));

    // Points picked in the view, shown as numbered dots
    let dots = [];
    function clearDots() { for (const dot of dots) dot.remove(); dots = []; }
    function addDot(point, label, cls = '') { dots.push(ed.handles.add({ class: `dot ${cls}`, label, position: () => point })); }

    // Where splats are, in the mesh's own coordinates, by percentile along each axis
    function percentileBox(mesh, low = 0.02, high = 0.98) {
        const centers = splatCenters(mesh), count = splatCount(mesh), every = Math.max(1, Math.floor(count / 40000));
        const axes = [[], [], []];
        for (let i = 0; i < count; i += every) for (let k = 0; k < 3; k++) axes[k].push(centers[i * 3 + k]);
        const box = new THREE.Box3();
        axes.forEach((values, k) => {
            values.sort((a, b) => a - b);
            box.min.setComponent(k, values[Math.floor(values.length * low)]);
            box.max.setComponent(k, values[Math.min(values.length - 1, Math.floor(values.length * high))]);
        });
        return box;
    }

    // ---- Crop box ----
    // One box per splat; what is outside it is hidden. Its six faces can be dragged.
    let cropHandles = [], cropFor = null;
    function ensureCrop(item) {
        if (item.crop) return;
        const mesh = meshOf(item);
        if (!mesh?.packedSplats) return;
        // Start just inside the bulk of the scan, which already drops far-off floaters
        const box = percentileBox(mesh);
        ed.change(() => {
            item.crop = { position: box.getCenter(new THREE.Vector3()).toArray(), quaternion: [0, 0, 0, 1], size: box.getSize(new THREE.Vector3()).multiplyScalar(0.5).toArray().map(v => Math.max(v, 0.01)) };
        });
    }
    function showCrop(item) {
        for (const handle of cropHandles) handle.remove();
        cropHandles = [];
        cropFor = item?.id ?? null;
        ex.showCrop = cropFor;
        if (!item) return;
        const mesh = meshOf(item);
        // A face's middle, in the world: the box lives in the splat's own space
        const facePoint = (axis, sign) => {
            const crop = item.crop;
            if (!crop || !mesh) return null;
            const local = new THREE.Vector3().setComponent(axis, sign * crop.size[axis]).applyQuaternion(new THREE.Quaternion().fromArray(crop.quaternion)).add(vec(crop.position));
            return mesh.localToWorld(local);
        };
        for (const axis of [0, 1, 2]) for (const sign of [-1, 1]) {
            let before = null;
            cropHandles.push(ed.handles.add({
                class: 'face', title: 'Drag to move this side of the crop box',
                position: () => facePoint(axis, sign),
                start: () => { before = ed.snapshot(); nav.enabled = false; },
                drag(ray) {
                    const crop = item.crop;
                    const rotation = new THREE.Quaternion().fromArray(crop.quaternion);
                    const normal = new THREE.Vector3().setComponent(axis, 1).applyQuaternion(rotation);
                    // Work in the splat's space: the drag slides the face along the box's own axis
                    const inverse = mesh.matrixWorld.clone().invert();
                    const local = ray.clone().applyMatrix4(inverse);
                    const center = vec(crop.position), on = new THREE.Vector3();
                    local.distanceSqToSegment(center.clone().addScaledVector(normal, -1e4), center.clone().addScaledVector(normal, 1e4), undefined, on);
                    const face = on.sub(center).dot(normal); // where this face now is along the axis
                    const opposite = -sign * crop.size[axis]; // the other face stays put
                    if (Math.abs(face - opposite) < 0.01) return;
                    crop.size[axis] = Math.abs(face - opposite) / 2;
                    crop.position = center.addScaledVector(normal, (face + opposite) / 2).toArray();
                    ex.sync();
                },
                end: () => { nav.enabled = true; ed.commit(before); },
            }));
        }
    }

    // ---- Level the floor ----
    let levelPoints = [];
    // Turn the splat so `normal` points up, about `point`, and put that point at height 0
    function levelTo(item, point, normal) {
        const turn = new THREE.Quaternion().setFromUnitVectors(normal.clone().normalize(), new THREE.Vector3(0, 1, 0));
        return ed.change(() => {
            const position = vec(item.position).sub(point).applyQuaternion(turn).add(point);
            position.y -= point.y;
            item.position = position.toArray();
            item.quaternion = turn.multiply(new THREE.Quaternion().fromArray(item.quaternion)).toArray();
        });
    }
    function levelClick(x, y) {
        const item = ed.targetSplat(), mesh = meshOf(item);
        if (!mesh) { app.toast('Select the splat to level.'); return true; }
        const hit = ed.surfaceAt(x, y, [mesh]);
        if (!hit) { app.toast('Click on the floor of the scan.'); return true; }
        levelPoints.push(hit.point.clone());
        addDot(levelPoints.at(-1), String(levelPoints.length));
        if (levelPoints.length === 3) {
            const [a, b, c] = levelPoints;
            const normal = new THREE.Vector3().crossVectors(b.clone().sub(a), c.clone().sub(a));
            if (normal.length() < 1e-9) app.toast('Those three points are in a line. Pick three that make a triangle.');
            else {
                // You are looking at the floor from above it, so "up" is the side the camera is on
                if (normal.dot(stage.camera.position.clone().sub(a)) < 0) normal.negate();
                levelTo(item, a.clone().add(b).add(c).divideScalar(3), normal);
                app.toast('Levelled. Views saved before this may need a second look.', 6);
            }
            ed.setTool('move');
        }
        ed.render();
        return true;
    }
    // Find the floor without clicks: the flat plane with the most splats on it and nearly all
    // the rest on one side
    function levelAuto() {
        const item = ed.targetSplat(), mesh = meshOf(item);
        if (!mesh?.packedSplats) return app.toast('Select the splat to level.');
        const centers = splatCenters(mesh), count = splatCount(mesh), every = Math.max(1, Math.floor(count / 15000));
        mesh.updateMatrixWorld();
        const points = [];
        for (let i = 0; i < count; i += every) points.push(new THREE.Vector3(centers[i * 3], centers[i * 3 + 1], centers[i * 3 + 2]).applyMatrix4(mesh.matrixWorld));
        if (points.length < 200) return app.toast('This scan is too small to find a floor in.');
        const box = new THREE.Box3().setFromPoints(points);
        const tolerance = box.getSize(new THREE.Vector3()).length() * 0.006;
        let seed = 12345;
        const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        const pickOne = () => points[Math.floor(random() * points.length)];
        let best = null;
        const plane = new THREE.Plane(), normal = new THREE.Vector3();
        for (let attempt = 0; attempt < 400; attempt++) {
            const a = pickOne(), b = pickOne(), c = pickOne();
            normal.crossVectors(b.clone().sub(a), c.clone().sub(a));
            if (normal.lengthSq() < 1e-12) continue;
            plane.setFromNormalAndCoplanarPoint(normal.normalize(), a);
            let on = 0, above = 0, below = 0;
            for (let i = 0; i < points.length; i += 4) {
                const d = plane.distanceToPoint(points[i]);
                if (Math.abs(d) < tolerance) on++; else if (d > 0) above++; else below++;
            }
            const oneSided = Math.max(above, below) / Math.max(1, above + below);
            const score = on * oneSided * oneSided;
            if (!best || score > best.score) best = { score, normal: normal.clone().multiplyScalar(above >= below ? 1 : -1), point: a.clone() };
        }
        if (!best) return app.toast('No flat floor found. Click three points on it instead.');
        levelTo(item, best.point, best.normal);
        app.toast('Levelled to the largest flat area. Undo if that was a wall, and click three floor points instead.', 8);
        ed.setTool('move');
    }

    // ---- Measure and real scale ----
    let measure = null; // { points: [Vector3], splatId }
    const measureLine = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xecc677, depthTest: false, transparent: true }));
    measureLine.renderOrder = 26;
    measureLine.visible = false;
    measureLine.frustumCulled = false;
    stage.scene.add(measureLine);
    const measuredLength = () => measure?.points.length === 2 ? measure.points[0].distanceTo(measure.points[1]) : null;
    function measureClick(x, y) {
        const hit = ed.surfaceAt(x, y);
        if (!hit) { app.toast('Click on a surface.'); return true; }
        if (!measure || measure.points.length === 2) { measure = { points: [], splatId: null }; clearDots(); }
        measure.points.push(hit.point.clone());
        if (measure.points.length === 1) measure.splatId = ex.doc.splats.some(s => s.id === hit.id) ? hit.id : ed.targetSplat()?.id ?? null;
        addDot(measure.points.at(-1), '');
        measureLine.visible = measure.points.length === 2;
        if (measureLine.visible) {
            measureLine.geometry.setFromPoints(measure.points);
            const middle = measure.points[0].clone().lerp(measure.points[1], 0.5);
            addDot(middle, measuredLength().toFixed(3), 'label');
        }
        ed.render();
        return true;
    }
    // The measured length is really `real` long: rescale the splat it was measured on
    function setRealLength(real) {
        const length = measuredLength(), item = ex.doc.splats.find(s => s.id === measure?.splatId);
        if (!length || !(real > 0)) return;
        if (!item) return app.toast('Measure on a splat to rescale it.');
        const factor = real / length, anchor = measure.points[0].clone();
        ed.change(() => {
            // Grow about the first point, so the place you measured from stays where it is
            item.position = vec(item.position).sub(anchor).multiplyScalar(factor).add(anchor).toArray();
            item.scale *= factor;
        });
        app.toast(`${item.name} is now ${factor.toFixed(3)}× its size. One unit is one of whatever you typed in.`, 7);
        measure = null;
        measureLine.visible = false;
        clearDots();
        ed.setTool('move');
    }

    // ---- Line up two splats ----
    // Three matching points on each. The first splat is moved, turned and resized so its three
    // land on the other's three.
    let align = null; // { moving, fixed, from: [Vector3], to: [Vector3] }
    function startAlign(movingId, fixedId) {
        align = { moving: movingId, fixed: fixedId, from: [], to: [] };
        ed.setTool('align');
    }
    function alignClick(x, y) {
        if (!align) return false;
        const onMoving = align.from.length < 3;
        const item = ex.doc.splats.find(s => s.id === (onMoving ? align.moving : align.fixed)), mesh = meshOf(item);
        const hit = mesh && ed.surfaceAt(x, y, [mesh]);
        if (!hit) { app.toast(`Click on "${item?.name}".`); return true; }
        (onMoving ? align.from : align.to).push(hit.point.clone());
        addDot(hit.point.clone(), String((onMoving ? align.from : align.to).length), onMoving ? '' : 'second');
        if (align.to.length === 3) finishAlign();
        ed.render();
        return true;
    }
    // A frame of three perpendicular directions built from a triangle
    function frame([a, b, c]) {
        const x = b.clone().sub(a).normalize();
        const z = new THREE.Vector3().crossVectors(x, c.clone().sub(a)).normalize();
        return new THREE.Matrix4().makeBasis(x, new THREE.Vector3().crossVectors(z, x), z);
    }
    function finishAlign() {
        const { from, to, moving } = align;
        const item = ex.doc.splats.find(s => s.id === moving);
        const spread = points => points[0].distanceTo(points[1]) + points[1].distanceTo(points[2]) + points[2].distanceTo(points[0]);
        const degenerate = points => new THREE.Vector3().crossVectors(points[1].clone().sub(points[0]), points[2].clone().sub(points[0])).length() < 1e-9;
        align = null;
        if (degenerate(from) || degenerate(to)) { app.toast('The three points must make a triangle, not a line.'); return ed.setTool('move'); }
        const scale = spread(to) / spread(from);
        const turn = new THREE.Quaternion().setFromRotationMatrix(frame(to).multiply(frame(from).transpose()));
        const middle = points => points[0].clone().add(points[1]).add(points[2]).divideScalar(3);
        const fromMiddle = middle(from), toMiddle = middle(to);
        ed.change(() => {
            item.position = vec(item.position).sub(fromMiddle).multiplyScalar(scale).applyQuaternion(turn).add(toMiddle).toArray();
            item.quaternion = turn.clone().multiply(new THREE.Quaternion().fromArray(item.quaternion)).toArray();
            item.scale *= scale;
        });
        app.toast(`Lined up "${item.name}".`);
        ed.setTool('move');
    }

    // ---- Stray specks ----
    // Splats that are nearly see-through, far larger than the rest, or far from any neighbour.
    // `strength` 0..1 moves all three thresholds together. Returns the indices to erase.
    const speckCache = new WeakMap();
    function speckData(mesh) {
        if (speckCache.has(mesh)) return speckCache.get(mesh);
        const count = splatCount(mesh), opacity = new Float32Array(count), size = new Float32Array(count);
        mesh.packedSplats.forEachSplat((i, center, scales, quaternion, alpha) => { opacity[i] = alpha; size[i] = Math.max(scales.x, scales.y, scales.z); });
        const sorted = Float32Array.from(size).sort(), faint = Float32Array.from(opacity).sort();
        // Neighbours: how many splats share a cell of a grid about 1/60 of the scan across
        const centers = splatCenters(mesh), box = percentileBox(mesh, 0.05, 0.95);
        const cell = Math.max(...box.getSize(new THREE.Vector3()).toArray()) / 60 || 1;
        const cells = new Map(), keys = new Array(count);
        for (let i = 0; i < count; i++) {
            const key = `${Math.floor(centers[i * 3] / cell)},${Math.floor(centers[i * 3 + 1] / cell)},${Math.floor(centers[i * 3 + 2] / cell)}`;
            keys[i] = key;
            cells.set(key, (cells.get(key) ?? 0) + 1);
        }
        const neighbours = new Uint32Array(count);
        for (let i = 0; i < count; i++) neighbours[i] = cells.get(keys[i]);
        // Thresholds are looked up by share of the scan: "the faintest 3%", "the largest 1%"
        const quantile = (values, share) => values[Math.max(0, Math.min(count - 1, Math.floor(share * (count - 1))))];
        const data = { opacity, size, neighbours, faintest: share => quantile(faint, share), largest: share => quantile(sorted, 1 - share) };
        speckCache.set(mesh, data);
        return data;
    }
    function findSpecks(item, strength) {
        const mesh = meshOf(item), bits = ex.masks.get(item.id);
        if (!mesh?.packedSplats?.packedArray || strength <= 0) return [];
        const { opacity, size, neighbours, faintest, largest } = speckData(mesh);
        // At full strength: the faintest 6%, the largest 2%, and splats with at most 3 others nearby
        const minOpacity = Math.min(0.2, faintest(strength * 0.06));
        const maxSize = largest(strength * 0.02);
        const minNeighbours = Math.round(strength * 3);
        const found = [];
        for (let i = 0, n = splatCount(mesh); i < n; i++) {
            if (isErased(bits, i)) continue;
            if (opacity[i] < minOpacity || size[i] > maxSize || neighbours[i] - 1 < minNeighbours) found.push(i);
        }
        return found;
    }
    function removeSpecks(item, strength) {
        const indices = findSpecks(item, strength);
        if (!indices.length) return app.toast('Nothing to remove at that strength.');
        const target = { ...ed.brushTargetFor(item) };
        if (!target.mesh) return;
        ed.eraseSplats({ ...target, indices: Uint32Array.from(indices) });
        app.toast(`Removed ${indices.length.toLocaleString()} splats. Undo brings them back.`, 6);
    }

    // ---- A lighter copy for phones ----
    // Keeps the splats that matter most (opaque and large), about a third of them, capped at
    // 400,000, and writes them as a new file. Brushed-away splats are left out.
    async function makePhoneCopy(item) {
        const mesh = meshOf(item), source = mesh?.packedSplats;
        if (!source?.packedArray) return app.toast('This splat can\'t be copied (it is still loading, or streamed).');
        app.status(`Making a phone copy of ${item.name}…`);
        try {
            const count = splatCount(mesh), bits = ex.masks.get(item.id);
            const weight = new Float32Array(count);
            source.forEachSplat((i, center, scales, quaternion, alpha) => { weight[i] = isErased(bits, i) ? -1 : alpha * Math.cbrt(scales.x * scales.y * scales.z); });
            const keep = Math.min(400000, Math.ceil(count * 0.35));
            const order = Uint32Array.from({ length: count }, (_, i) => i).sort((a, b) => weight[b] - weight[a]).subarray(0, keep).filter(i => weight[i] >= 0).sort();
            const lighter = new PackedSplats({ splatEncoding: source.splatEncoding });
            const packed = lighter.ensureSplats(order.length);
            order.forEach((index, out) => packed.set(source.packedArray.subarray(index * 4, index * 4 + 4), out * 4));
            // Opacity as loaded, in case a brush stroke zeroed it in the live array
            const alpha0 = mesh.userData.alpha0;
            if (alpha0) order.forEach((index, out) => { packed[out * 4] = ((packed[out * 4] & 0x00ffffff) | (alpha0[index] << 24)) >>> 0; });
            lighter.numSplats = order.length;
            const { fileBytes } = await writeSpz(lighter);
            lighter.dispose();
            const file = new File([fileBytes], `${item.name}-phone.spz`);
            const ref = app.assets.add(file);
            await library.putFile(app.project.id, ref, file);
            await ed.change(() => { item.mobileAsset = ref; });
            app.toast(`Phone copy made: ${order.length.toLocaleString()} of ${count.toLocaleString()} splats, ${(file.size / 1e6).toFixed(1)} MB. It needs hosting like any other file before you share.`, 9);
        } catch (error) {
            console.error(error);
            app.toast(`Couldn't make the copy: ${error.message ?? error}`, 8);
        }
        app.status('');
    }

    // ---- The parts the editor calls ----
    ed.brushTargetFor = item => {
        const mesh = meshOf(item);
        if (!mesh?.packedSplats?.packedArray) return {};
        if (!ex.masks.has(item.id)) ex.masks.set(item.id, new Uint8Array(Math.ceil(splatCount(mesh) / 8)));
        return { id: item.id, mesh, bits: ex.masks.get(item.id) };
    };

    return {
        startAlign, levelAuto, setRealLength, findSpecks, removeSpecks, makePhoneCopy,

        // A click in the view while one of these tools is on. True when the tool took it.
        click(x, y) {
            if (state.tool === 'level') return levelClick(x, y);
            if (state.tool === 'measure') return measureClick(x, y);
            if (state.tool === 'align') return alignClick(x, y);
            return false;
        },

        toolChanged(tool, previous) {
            if (previous === tool) return;
            clearDots();
            levelPoints = [];
            measure = null;
            measureLine.visible = false;
            if (tool !== 'align') align = null;
            if (tool === 'crop') {
                const item = ed.targetSplat();
                if (!item) { app.toast('Select a splat to crop.'); showCrop(null); }
                else { ensureCrop(item); showCrop(item); }
            } else showCrop(null);
            if (previous === 'crop' || tool === 'crop') ex.sync(); // the box's outline shows only while cropping
        },

        // After any change: the crop handles follow the splat they belong to
        update() {
            if (state.tool !== 'crop') return;
            const item = ed.targetSplat();
            if (item?.id !== cropFor) { if (item) ensureCrop(item); showCrop(item ?? null); ex.sync(); }
        },

        // Controls shown beside the tool rail
        options() {
            const item = ed.targetSplat();
            if (state.tool === 'crop') return item ? [
                h('span', { class: 'ed-note' }, `Cropping "${item.name}"`),
                h('button', { onclick: () => ed.change(() => { if (item.crop.off) delete item.crop.off; else item.crop.off = true; }) }, item.crop?.off ? 'Turn on' : 'Turn off'),
                h('button', { onclick: () => { ed.change(() => { delete item.crop; }); ed.setTool('move'); } }, 'Remove the crop'),
                h('button', { class: 'primary', onclick: () => ed.setTool('move') }, 'Done'),
            ] : null;
            if (state.tool === 'level') return [
                h('span', { class: 'ed-note' }, `Click three points on the floor (${levelPoints.length} of 3)`),
                h('button', { onclick: levelAuto, title: 'Fit the largest flat area of the scan' }, 'Find it for me'),
            ];
            if (state.tool === 'measure') {
                const length = measuredLength();
                if (!length) return [h('span', { class: 'ed-note' }, measure?.points.length ? 'Click the second point' : 'Click two points to measure between them')];
                const input = h('input', { type: 'number', min: 0, step: 'any', placeholder: 'real length', 'aria-label': 'Real length' });
                return [
                    h('span', { class: 'ed-note' }, `${length.toFixed(3)} units`),
                    input,
                    h('button', { class: 'primary', onclick: () => setRealLength(Number(input.value)), title: 'Resize the splat so this distance is the length you typed' }, 'Set scale'),
                ];
            }
            if (state.tool === 'align' && align) {
                const name = id => ex.doc.splats.find(s => s.id === id)?.name;
                return [h('span', { class: 'ed-note' }, align.from.length < 3
                    ? `Click three points on "${name(align.moving)}" (${align.from.length} of 3)`
                    : `Now the same three on "${name(align.fixed)}" (${align.to.length} of 3)`)];
            }
            return null;
        },

        hint() {
            return {
                crop: 'Drag the square dots: each moves one side of the box · What is outside is hidden, not deleted',
                level: 'Click three points on the floor, well apart · The scan turns so that plane is flat, at height 0',
                measure: 'Click two points · Then type what that distance really is to rescale the splat',
                align: 'Pick the same three places on both scans: a corner, a step, a finial',
            }[state.tool] ?? null;
        },
    };
}
