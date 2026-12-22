import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { isPhone } from '../assets.js';
import { $, fill, h } from '../dom.js';

// What a visitor sees on top of the 3D view: the welcome card, the tour bar, the panel of a
// stop or an object, hotspot clicks and hover labels. The editor's preview uses the same code.
export function createViewerUI(app) {
    const { stage, ex, nav, tour } = app;
    const canvas = stage.canvas;
    let introSeen = false;
    let shownObject = null; // an object whose own title/content is in the panel (no stop)

    // ---- Panel ----
    function showPanel(title, body, object) {
        $('stop-title').textContent = title || '';
        $('stop-body').textContent = body || '';
        $('inspectButton').hidden = !object;
        $('inspectButton').onclick = () => inspect(object);
        $('stop-panel').hidden = false;
    }

    function refresh() {
        const doc = ex.doc;
        const viewing = app.mode === 'view' && !!doc;
        $('scene-title').textContent = doc?.title ?? '';
        $('viewer-control').hidden = app.mode === 'edit';
        $('controls-help').hidden = !viewing;
        // The editor needs a mouse and room for its panels
        $('editButton').hidden = !viewing || isPhone;
        // A hosted scene or an opened file is edited as a copy kept in this browser
        $('editButton').textContent = app.project ? 'Edit' : 'Edit a copy';

        renderMorphBar(viewing);
        const halts = doc ? tour.halts() : [];
        const stop = tour.stop;
        if (!viewing) {
            for (const id of ['intro', 'tour-bar', 'tourStart', 'stop-panel']) $(id).hidden = true;
            return;
        }

        // Welcome card: once per exhibition, when there is something to say or a tour to take
        const wantsIntro = !introSeen && (halts.length > 0 || !!doc.description);
        $('intro').hidden = !wantsIntro;
        if (wantsIntro) {
            $('intro-title').textContent = doc.title;
            $('intro-description').textContent = doc.description;
            $('startTourButton').hidden = halts.length === 0;
            $('exploreButton').textContent = halts.length ? 'Explore freely' : 'Enter';
        }

        $('tour-bar').hidden = !tour.active;
        $('tourStart').hidden = tour.active || wantsIntro || halts.length === 0;
        if (tour.active) {
            const halt = halts[tour.index];
            $('tour-label').textContent = `${tour.index + 1} / ${halts.length}${halt?.stop?.title ? ` · ${halt.stop.title}` : ''}`;
            $('tourPrevious').disabled = tour.index <= 0;
            $('tourNext').disabled = tour.index >= halts.length - 1;
            $('tourPlay').classList.toggle('on', tour.playing);
        }

        if (stop) {
            const object = stop.objectId ? ex.nodes.get(stop.objectId) : null;
            showPanel(stop.title, stop.body, object?.userData.kind === 'object' ? object : null);
        } else if (shownObject) {
            const item = doc.objects.find(o => o.id === shownObject);
            if (item) showPanel(item.title, item.content, item.kind === 'model' ? ex.nodes.get(item.id) : null);
            else shownObject = null;
        }
        if (!stop && !shownObject) $('stop-panel').hidden = true;
    }
    tour.onChange = () => { if (tour.stop || tour.active) shownObject = null; refresh(); };

    // Morphs set to "visitor controls": a slider to scrub and a button to play to the other end
    let morphSliders = [];
    function renderMorphBar(viewing) {
        const manual = viewing ? ex.doc.splats.filter(s => s.morph?.play === 'manual' && ex.morphs.has(s.id)) : [];
        $('morph-bar').hidden = !manual.length;
        morphSliders = [];
        fill($('morph-bar'), manual.map(splat => {
            const morph = ex.morphs.get(splat.id);
            const other = ex.doc.splats.find(s => s.id === splat.morph.to);
            const slider = h('input', {
                type: 'range', min: 0, max: 1, step: 0.001, value: morph.progress, 'aria-label': `Morph ${splat.name} into ${other?.name}`,
                oninput: event => { morph.target = null; morph.progress = Number(event.target.value); },
            });
            morphSliders.push([slider, morph]);
            return h('div', { class: 'morph-row' },
                h('span', {}, splat.name), slider, h('span', {}, other?.name ?? ''),
                h('button', { onclick: () => { morph.target = morph.progress < 0.5 ? 1 : 0; } }, 'Morph'));
        }));
    }
    // Keep the sliders in step while a morph plays
    stage.onFrame(() => {
        for (const [slider, morph] of morphSliders) if (document.activeElement !== slider || morph.target !== null) slider.value = morph.progress;
    });

    function dismissIntro() { introSeen = true; refresh(); }
    $('startTourButton').addEventListener('click', () => { introSeen = true; tour.start(); });
    $('exploreButton').addEventListener('click', dismissIntro);
    $('tourStart').addEventListener('click', () => tour.start());
    $('tourPrevious').addEventListener('click', () => tour.previous());
    $('tourNext').addEventListener('click', () => tour.next());
    $('tourPlay').addEventListener('click', () => tour.togglePlay());
    $('tourExit').addEventListener('click', () => tour.exit());
    $('stopClose').addEventListener('click', closePanel);
    function closePanel() {
        shownObject = null;
        if (tour.stop) tour.closeStop(); else refresh();
    }
    addEventListener('keydown', event => {
        if (app.mode !== 'view' || /^(INPUT|TEXTAREA)$/.test(event.target.tagName)) return;
        if (event.key === 'Escape') {
            if (!$('inspect').hidden) closeInspect();
            else if (!$('stop-panel').hidden) closePanel();
            else if (tour.active) tour.exit();
        }
        if (tour.active && event.key === 'ArrowRight' && event.shiftKey) tour.next();
        if (tour.active && event.key === 'ArrowLeft' && event.shiftKey) tour.previous();
    });

    // ---- Hotspots and objects ----
    // Markers draw on top of everything, so they win over whatever is behind them
    function thingAt(x, y) {
        const marker = stage.pick(x, y, ex.markerNodes());
        if (marker) return { stop: ex.doc.stops.find(s => s.id === ex.idOf(marker.object)) };
        const hit = stage.pick(x, y, ex.objectNodes());
        const object = hit && ex.doc.objects.find(o => o.id === ex.idOf(hit.object));
        if (!object) return null;
        const stop = ex.doc.stops.find(s => s.objectId === object.id);
        if (stop) return { stop };
        return object.title || object.content ? { object } : null;
    }

    // A click is a press and release without a drag in between
    let press = null;
    canvas.addEventListener('pointerdown', event => {
        press = { x: event.clientX, y: event.clientY };
        // The controls card stays until the visitor starts moving, then folds away
        $('controls-help').open = false;
    });
    canvas.addEventListener('pointerup', event => {
        if (app.mode !== 'view' || !ex.doc || !press || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 5) return;
        const thing = thingAt(event.offsetX, event.offsetY);
        if (thing?.stop) { introSeen = true; tour.openStop(thing.stop); }
        else if (thing?.object) { shownObject = thing.object.id; refresh(); }
    });

    let hoverQueued = false;
    canvas.addEventListener('pointermove', event => {
        if (app.mode !== 'view' || !ex.doc || event.pointerType === 'touch' || event.buttons || hoverQueued) return;
        hoverQueued = true;
        requestAnimationFrame(() => {
            hoverQueued = false;
            const thing = thingAt(event.offsetX, event.offsetY);
            const text = thing?.stop?.title ?? thing?.object?.title;
            canvas.style.cursor = thing ? 'pointer' : '';
            $('hover-label').hidden = !text;
            if (text) {
                $('hover-label').textContent = text;
                $('hover-label').style.left = `${event.clientX}px`;
                $('hover-label').style.top = `${event.clientY}px`;
            }
        });
    });
    canvas.addEventListener('pointerleave', () => { $('hover-label').hidden = true; });

    // ---- Inspect: turn a copy of a model around on its own ----
    let inspector = null;
    function inspect(object) {
        $('inspect').hidden = false;
        const view = $('inspect-canvas');
        const renderer = new THREE.WebGLRenderer({ canvas: view, antialias: true, alpha: true });
        renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
        renderer.setSize(view.clientWidth, view.clientHeight, false);
        const scene = new THREE.Scene();
        scene.add(new THREE.AmbientLight(0xffffff, 1.8));
        const light = new THREE.DirectionalLight(0xffffff, 2.5);
        light.position.set(2, 4, 3);
        scene.add(light);

        // Center the copy and bring it to a standard size, whatever its place in the exhibition
        const copy = object.clone();
        copy.position.set(0, 0, 0);
        copy.quaternion.identity();
        copy.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(copy);
        const size = box.getSize(new THREE.Vector3()).length() || 1;
        const holder = new THREE.Group();
        holder.add(copy);
        copy.position.sub(box.getCenter(new THREE.Vector3()));
        holder.scale.setScalar(2 / size);
        scene.add(holder);

        const camera = new THREE.PerspectiveCamera(45, view.clientWidth / view.clientHeight, 0.01, 100);
        camera.position.set(0, 0.6, 3);
        const controls = new OrbitControls(camera, view);
        controls.enableDamping = true;
        controls.enablePan = false;
        controls.autoRotate = true;
        controls.autoRotateSpeed = 1.2;
        controls.addEventListener('start', () => { controls.autoRotate = false; });
        renderer.setAnimationLoop(() => { controls.update(); renderer.render(scene, camera); });
        inspector = { renderer, controls };
        nav.enabled = false;
    }
    function closeInspect() {
        $('inspect').hidden = true;
        nav.enabled = true;
        if (!inspector) return;
        inspector.renderer.setAnimationLoop(null);
        inspector.controls.dispose();
        inspector.renderer.dispose();
        inspector = null;
    }
    $('inspectClose').addEventListener('click', closeInspect);

    // On phones the controls card would cover the view; start it folded (one tap opens it)
    if (matchMedia('(max-width: 600px)').matches) $('controls-help').open = false;

    return {
        refresh,
        // A new exhibition gets its welcome card again
        reset() { introSeen = false; shownObject = null; closeInspect(); },
        skipIntro() { introSeen = true; refresh(); },
    };
}
