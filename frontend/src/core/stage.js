import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { SparkRenderer } from '@sparkjsdev/spark';
import { isPhone } from '../assets.js';

// The 3D view: one renderer, one scene, one camera, and the frame loop everything else hooks
// into. Splats are drawn by Spark, which sorts every splat mesh in the scene together.
export function createStage(canvas) {
    // No MSAA: splats are soft already, and multisampling multiplies their pixel cost
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.05, 1000);
    camera.position.set(0, 1.5, 5);

    const spark = new SparkRenderer({ renderer });
    scene.add(spark);
    scene.add(new THREE.AmbientLight(0xffffff, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 2.2);
    sun.position.set(3, 10, 6);
    scene.add(sun);

    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = true;
    // Smoother, less twitchy feel; scroll heads toward whatever is under the cursor
    controls.dampingFactor = 0.08;
    controls.rotateSpeed = 0.5;
    controls.zoomSpeed = 0.8;
    controls.zoomToCursor = true;

    // Splats are limited by pixel fill, not splat count, so trade resolution for frame rate:
    // drop it when below 30 fps, raise it again above 50. Measured once a second.
    // Phones start lower and may go lower: their GPUs fill far fewer pixels per frame.
    const MIN_PIXEL_RATIO = isPhone ? 0.4 : 0.5;
    let frames = 0, lastFpsCheck = performance.now(), pixelRatio = isPhone ? 0.75 : 1;
    renderer.setPixelRatio(pixelRatio);
    function adaptResolution(now) {
        frames++;
        if (now - lastFpsCheck < 1000) return;
        const fps = frames * 1000 / (now - lastFpsCheck);
        frames = 0;
        lastFpsCheck = now;
        stage.fps = fps;
        const next = fps < 30 ? Math.max(MIN_PIXEL_RATIO, pixelRatio - 0.125) : fps > 50 ? Math.min(1, pixelRatio + 0.125) : pixelRatio;
        if (next !== pixelRatio) renderer.setPixelRatio(pixelRatio = next);
    }

    // The view fills the window, less whatever the editor's docked panels take at each edge
    let insets = { left: 0, top: 0, right: 0, bottom: 0 };
    function resize() {
        const width = Math.max(80, window.innerWidth - insets.left - insets.right);
        const height = Math.max(80, window.innerHeight - insets.top - insets.bottom);
        canvas.style.left = `${insets.left}px`;
        canvas.style.top = `${insets.top}px`;
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        renderer.setSize(width, height);
        for (const callback of resizeCallbacks) callback();
    }
    const resizeCallbacks = [];
    window.addEventListener('resize', resize);
    resize();

    const frameCallbacks = [];
    const clock = new THREE.Clock();
    function frame() {
        requestAnimationFrame(frame);
        // Capped so a tab switch doesn't turn into one huge step
        const dt = Math.min(clock.getDelta(), 0.1);
        for (const callback of frameCallbacks) callback(dt);
        controls.update();
        renderer.render(scene, camera);
        adaptResolution(performance.now());
    }

    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const projected = new THREE.Vector3();
    const stage = {
        renderer, scene, camera, controls, canvas, spark, fps: 60,
        onResize(callback) { resizeCallbacks.push(callback); },
        setInsets(next) { insets = { left: 0, top: 0, right: 0, bottom: 0, ...next }; resize(); },
        // Where the view is on the page, in CSS pixels
        rect() { return { left: insets.left, top: insets.top, width: canvas.clientWidth, height: canvas.clientHeight }; },

        // A world point as view pixels [x, y], or null when it is behind the camera
        project(point) {
            projected.copy(point).project(camera);
            if (projected.z > 1 || projected.z < -1) return null;
            return [(projected.x + 1) / 2 * canvas.clientWidth, (1 - projected.y) / 2 * canvas.clientHeight];
        },

        // The view as it is drawn now, copied to a small canvas (cropped to fill it)
        snapshot(width = 320, height = 180) {
            renderer.render(scene, camera);
            const copy = document.createElement('canvas');
            copy.width = width; copy.height = height;
            const scale = Math.max(width / canvas.width, height / canvas.height);
            const w = canvas.width * scale, h = canvas.height * scale;
            copy.getContext('2d').drawImage(canvas, (width - w) / 2, (height - h) / 2, w, h);
            return copy;
        },

        // Resolves once the splats are sorted for where the camera is now (or after a short wait)
        async settled(limit = 700) {
            const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
            await frame(); await frame();
            for (const start = performance.now(); (spark.sorting || spark.sortDirty) && performance.now() - start < limit;) await frame();
            await frame();
        },

        onFrame(callback) { frameCallbacks.push(callback); },
        start() { frame(); },

        // A ray through a point of the canvas, given in CSS pixels
        ray(x, y) {
            ndc.set((x / canvas.clientWidth) * 2 - 1, -(y / canvas.clientHeight) * 2 + 1);
            raycaster.setFromCamera(ndc, camera);
            return raycaster;
        },

        // Nearest thing under a canvas point among `targets` (Object3Ds, searched with their
        // children). Splat raycasts walk every splat, so call this on clicks, not every frame.
        pick(x, y, targets) {
            const hits = stage.ray(x, y).intersectObjects(targets.filter(t => t.visible), true);
            // Outlines (erase volumes, crop boxes) are not surfaces, and neither is anything hidden
            const shown = object => { for (let o = object; o; o = o.parent) if (!o.visible) return false; return true; };
            return hits.find(hit => !hit.object.isLine && shown(hit.object)) ?? null;
        },

        // A WebP snapshot of the current view, fitted inside 960x540
        thumbnail() {
            // Render and copy in the same task: the drawing buffer is cleared once the frame is shown
            renderer.render(scene, camera);
            const scale = Math.min(1, 960 / canvas.width, 540 / canvas.height);
            const thumb = document.createElement('canvas');
            thumb.width = Math.round(canvas.width * scale);
            thumb.height = Math.round(canvas.height * scale);
            thumb.getContext('2d').drawImage(canvas, 0, 0, thumb.width, thumb.height);
            return new Promise(resolve => thumb.toBlob(resolve, 'image/webp', 0.85));
        },
    };
    return stage;
}
