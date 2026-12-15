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

    scene.add(new SparkRenderer({ renderer }));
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

    function resize() {
        camera.aspect = window.innerWidth / window.innerHeight;
        camera.updateProjectionMatrix();
        renderer.setSize(window.innerWidth, window.innerHeight);
    }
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
    const stage = {
        renderer, scene, camera, controls, canvas, fps: 60,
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
            return hits[0] ?? null;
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
