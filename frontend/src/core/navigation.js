import * as THREE from 'three';
import { createPath } from './path.js';

// Moving around: drag orbits a focus point, double-click a surface to focus on it, scroll moves
// toward the cursor, WASD/arrows walk, Q/E go down/up, Shift moves faster. Also the camera
// moves the app makes on its own: flying to a saved view and locking the camera at a stop.
export function createNavigation(stage, { splatMeshes }) {
    const { camera, controls, canvas } = stage;

    // Keyed by physical key (event.code), so Shift/Caps Lock don't change which key counts as held
    let keyboard = {};
    const typing = event => /^(INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName) || event.target?.isContentEditable;
    addEventListener('keyup', event => {
        keyboard[event.code] = false;
        // macOS sends no keyup for keys released while Cmd is held (Cmd+D, Cmd+A...); reset all
        if (event.key === 'Meta') keyboard = {};
    });
    addEventListener('keydown', event => {
        // Shortcuts like Ctrl+D or Cmd+A belong to the browser, and typing belongs to the field
        if (event.metaKey || event.ctrlKey || event.altKey || typing(event)) return;
        keyboard[event.code] = true;
    });
    // A key released while the tab is unfocused never fires keyup; don't keep walking
    addEventListener('blur', () => { keyboard = {}; });

    // Speeds scale with the view distance, so tiny objects and big courtyards feel alike
    let sceneScale = 5;
    const forward = new THREE.Vector3(), right = new THREE.Vector3(), step = new THREE.Vector3();

    function walk(dt) {
        const axis = (plus, minus) => (plus.some(k => keyboard[k]) ? 1 : 0) - (minus.some(k => keyboard[k]) ? 1 : 0);
        const f = axis(['KeyW', 'ArrowUp'], ['KeyS', 'ArrowDown']);
        const r = axis(['KeyD', 'ArrowRight'], ['KeyA', 'ArrowLeft']);
        const u = axis(['KeyE'], ['KeyQ']);
        if (!f && !r && !u) return;

        // Walk on the horizontal plane, like a person, rather than flying where the camera points
        camera.getWorldDirection(forward);
        forward.y = 0;
        // Looking straight down/up leaves no horizontal direction; use the screen's "up" instead
        if (forward.lengthSq() < 1e-6) forward.set(0, 1, 0).applyQuaternion(camera.quaternion).setY(0);
        forward.normalize();
        right.crossVectors(forward, camera.up);
        const speed = sceneScale * 0.3 * ((keyboard.ShiftLeft || keyboard.ShiftRight) ? 3 : 1);
        step.set(0, 0, 0).addScaledVector(forward, f).addScaledVector(right, r).addScaledVector(camera.up, u)
            .normalize().multiplyScalar(speed * dt);
        camera.position.add(step);
        controls.target.add(step);
        // Keep a running double-click glide in step, or it would pull the target back
        if (focusTo) { focusFrom.add(step); focusTo.add(step); }
    }

    // Scrolling or pinching in stalls at the orbit target; once the camera gets that close, push
    // the target ahead so you can keep moving forward. Runs every frame, so it covers wheel and touch.
    function keepTargetAhead() {
        const toTarget = controls.target.clone().sub(camera.position);
        if (toTarget.length() < sceneScale * 0.15) controls.target.add(toTarget.normalize().multiplyScalar(sceneScale * 0.3));
    }

    // Double-click (or double-tap) a surface: glide the focus point there, so dragging orbits around it
    let focusFrom = null, focusTo = null, focusStart = 0;
    function focusAt(x, y) {
        if (nav.locked || fly) return;
        const hit = stage.pick(x, y, splatMeshes());
        if (!hit) return;
        focusFrom = controls.target.clone();
        focusTo = hit.point.clone();
        focusStart = performance.now();
    }
    function glideFocus() {
        if (!focusTo) return;
        const t = Math.min(1, (performance.now() - focusStart) / 400);
        controls.target.lerpVectors(focusFrom, focusTo, t * (2 - t)); // ease-out
        if (t === 1) focusTo = null;
    }
    canvas.addEventListener('dblclick', event => { if (nav.focusOnDoubleClick) focusAt(event.offsetX, event.offsetY); });

    // iOS Safari never fires dblclick on a canvas, so detect a double-tap by hand: two short,
    // still taps within 300 ms and 30 px of each other
    let tapStart = null, lastTap = null;
    canvas.addEventListener('pointerdown', event => {
        if (event.pointerType === 'touch') tapStart = { x: event.offsetX, y: event.offsetY, t: event.timeStamp };
    });
    canvas.addEventListener('pointerup', event => {
        if (event.pointerType !== 'touch' || !tapStart) return;
        // Event timestamps, not handler run time: a busy phone can run handlers late
        const now = event.timeStamp;
        const still = Math.hypot(event.offsetX - tapStart.x, event.offsetY - tapStart.y) < 10 && now - tapStart.t < 250;
        tapStart = null;
        if (!still) return;
        if (lastTap && now - lastTap.t < 300 && Math.hypot(event.offsetX - lastTap.x, event.offsetY - lastTap.y) < 30) {
            if (nav.focusOnDoubleClick) focusAt(event.offsetX, event.offsetY);
            lastTap = null;
        } else {
            lastTap = { x: event.offsetX, y: event.offsetY, t: now };
        }
    });

    // On-screen walk pad (touch screens): holding a button holds the matching WASD key
    for (const button of document.querySelectorAll('#walk-pad button')) {
        const key = button.dataset.key;
        const release = () => { keyboard[key] = false; };
        button.addEventListener('pointerdown', event => {
            event.preventDefault();
            try { button.setPointerCapture(event.pointerId); } catch { /* not a live pointer */ }
            keyboard[key] = true;
        });
        button.addEventListener('pointerup', release);
        button.addEventListener('pointercancel', release);
        button.addEventListener('lostpointercapture', release);
        button.addEventListener('contextmenu', event => event.preventDefault()); // long-press menu
    }

    // ---- Flying to a saved view ----
    // flyThrough takes several views and passes smoothly through all but the last, where it stops
    let fly = null;
    const ease = t => t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    // `seconds` is the whole flight, or a list with the time of each leg. `smooth` says, per
    // view, whether the path curves through it (the default) or runs straight in and out.
    function flyThrough(views, seconds = 1.2 + 0.9 * views.length, smooth) {
        if (fly) fly.resolve(false);
        focusTo = null;
        const legs = Array.isArray(seconds) ? seconds.map(s => Math.max(0.01, s)) : views.map(() => Math.max(0.01, seconds) / views.length);
        const here = { position: camera.position.toArray(), target: controls.target.toArray() };
        return new Promise(resolve => {
            fly = {
                path: createPath([here, ...views], smooth ? [true, ...smooth] : []),
                legs, total: legs.reduce((sum, s) => sum + s, 0), t: 0, resolve,
            };
        });
    }
    const flyTo = (view, seconds) => flyThrough([view], seconds);
    function advanceFly(dt) {
        if (!fly) return;
        fly.t = Math.min(1, fly.t + dt / fly.total);
        // Ease over the whole flight, then find the leg that moment falls in
        let time = ease(fly.t) * fly.total, leg = 0;
        while (leg < fly.legs.length - 1 && time > fly.legs[leg]) time -= fly.legs[leg++];
        fly.path.at(leg, Math.min(1, time / fly.legs[leg]), camera.position, controls.target);
        if (fly.t === 1) { const done = fly; fly = null; done.resolve(true); }
    }

    // ---- Locking the camera at a stop ----
    // 'fixed': the visitor can only peek a little around the saved view.
    // 'orbit': they can turn freely around the target and move a little closer or further.
    function lock(type) {
        unlock();
        nav.locked = type;
        controls.enablePan = false;
        controls.zoomToCursor = false;
        const distance = camera.position.distanceTo(controls.target);
        if (type === 'fixed') {
            const azimuth = controls.getAzimuthalAngle(), polar = controls.getPolarAngle();
            controls.minAzimuthAngle = azimuth - 0.35;
            controls.maxAzimuthAngle = azimuth + 0.35;
            controls.minPolarAngle = Math.max(0.05, polar - 0.2);
            controls.maxPolarAngle = Math.min(Math.PI - 0.05, polar + 0.2);
            controls.enableZoom = false;
        } else {
            controls.minDistance = distance * 0.4;
            controls.maxDistance = distance * 1.8;
        }
    }
    function unlock() {
        nav.locked = null;
        controls.enablePan = true;
        controls.enableZoom = true;
        controls.zoomToCursor = true;
        controls.minAzimuthAngle = -Infinity;
        controls.maxAzimuthAngle = Infinity;
        controls.minPolarAngle = 0;
        controls.maxPolarAngle = Math.PI;
        controls.minDistance = 0;
        controls.maxDistance = Infinity;
    }

    stage.onFrame(dt => {
        controls.enabled = !fly && nav.enabled;
        if (fly) return advanceFly(dt);
        if (!nav.enabled) return;
        if (!nav.locked) { walk(dt); keepTargetAhead(); }
        glideFocus();
    });

    const nav = {
        enabled: true, // false while a gizmo or brush owns the pointer
        locked: null,
        focusOnDoubleClick: true,
        flyTo, flyThrough, lock, unlock,
        get flying() { return !!fly; },
        stopFlying() { if (fly) { const f = fly; fly = null; f.resolve(false); } },
        setSceneScale() { sceneScale = Math.max(0.1, camera.position.distanceTo(controls.target)); },
        getView() { return { position: camera.position.toArray(), target: controls.target.toArray() }; },
    };
    return nav;
}
