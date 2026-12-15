import * as THREE from 'three';
import { h } from '../dom.js';
import { setErased, splatCenters, splatCount } from '../core/splats.js';

// Erasing splats by hand. Brush: drag over the view and every splat under the circle goes,
// all the way through the scene (like SuperSplat). Lasso: draw a loop, release, and everything
// inside it goes. Right-drag, scroll and WASD still move the camera while a tool is active.
export function createBrush(app, { getTarget, onStroke }) {
    const { stage } = app;
    const overlay = h('canvas', { class: 'brush-overlay', hidden: true });
    document.body.append(overlay);
    const pen = overlay.getContext('2d');

    const brush = { tool: null, radius: 24 };
    let stroke = null; // { mesh, bits, screen: Float32Array of x,y per splat, hit: Set, points }
    let cursor = null;

    function resize() {
        overlay.width = innerWidth;
        overlay.height = innerHeight;
    }
    addEventListener('resize', resize);
    resize();

    // Where every splat of the mesh lands on screen right now. Done once per stroke: the camera
    // can't move while the left button is down.
    function project(mesh) {
        const centers = splatCenters(mesh), count = splatCount(mesh);
        const screen = new Float32Array(count * 2);
        mesh.updateMatrixWorld();
        const m = new THREE.Matrix4().multiplyMatrices(stage.camera.projectionMatrix, stage.camera.matrixWorldInverse).multiply(mesh.matrixWorld).elements;
        const halfW = innerWidth / 2, halfH = innerHeight / 2;
        for (let i = 0; i < count; i++) {
            const x = centers[i * 3], y = centers[i * 3 + 1], z = centers[i * 3 + 2];
            const w = m[3] * x + m[7] * y + m[11] * z + m[15];
            if (w <= 0) { screen[i * 2] = screen[i * 2 + 1] = -1e9; continue; } // behind the camera
            screen[i * 2] = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w * halfW + halfW;
            screen[i * 2 + 1] = halfH - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w * halfH;
        }
        return screen;
    }

    const isErased = (bits, i) => bits[i >> 3] & (1 << (i & 7));

    function brushAt(x, y) {
        const { screen, bits, mesh, hit } = stroke;
        const r2 = brush.radius * brush.radius, fresh = [];
        for (let i = 0, n = screen.length / 2; i < n; i++) {
            const dx = screen[i * 2] - x, dy = screen[i * 2 + 1] - y;
            if (dx * dx + dy * dy < r2 && !isErased(bits, i)) fresh.push(i);
        }
        if (!fresh.length) return;
        setErased(mesh, bits, fresh, true);
        for (const i of fresh) hit.push(i);
    }

    function lassoRelease() {
        const { screen, bits, mesh, hit, points } = stroke;
        if (points.length < 3) return;
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const [x, y] of points) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
        for (let i = 0, n = screen.length / 2; i < n; i++) {
            const x = screen[i * 2], y = screen[i * 2 + 1];
            if (x < minX || x > maxX || y < minY || y > maxY || isErased(bits, i)) continue;
            // Even-odd rule: count the loop's edges a ray to the right crosses
            let inside = false;
            for (let a = 0, b = points.length - 1; a < points.length; b = a++) {
                const [ax, ay] = points[a], [bx, by] = points[b];
                if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) inside = !inside;
            }
            if (inside) hit.push(i);
        }
        if (hit.length) setErased(mesh, bits, hit, true);
    }

    function draw() {
        pen.clearRect(0, 0, overlay.width, overlay.height);
        pen.strokeStyle = '#ecc677';
        pen.lineWidth = 1.5;
        if (brush.tool === 'brush' && cursor) {
            pen.beginPath();
            pen.arc(cursor[0], cursor[1], brush.radius, 0, Math.PI * 2);
            pen.stroke();
        }
        if (brush.tool === 'lasso' && stroke?.points.length) {
            pen.beginPath();
            stroke.points.forEach(([x, y], i) => i ? pen.lineTo(x, y) : pen.moveTo(x, y));
            pen.closePath();
            pen.fillStyle = 'rgba(217, 173, 85, 0.15)';
            pen.fill();
            pen.stroke();
        }
    }

    overlay.addEventListener('pointerdown', event => {
        if (event.button !== 0) return;
        const target = getTarget();
        if (!target) return;
        overlay.setPointerCapture(event.pointerId);
        stroke = { ...target, screen: project(target.mesh), hit: [], points: [[event.clientX, event.clientY]] };
        if (brush.tool === 'brush') brushAt(event.clientX, event.clientY);
        draw();
    });
    overlay.addEventListener('pointermove', event => {
        cursor = [event.clientX, event.clientY];
        if (stroke) {
            // A fast drag skips pixels; take every position the browser recorded
            for (const e of event.getCoalescedEvents?.() ?? [event]) {
                if (brush.tool === 'brush') brushAt(e.clientX, e.clientY);
                else stroke.points.push([e.clientX, e.clientY]);
            }
        }
        draw();
    });
    const finish = () => {
        if (!stroke) return;
        if (brush.tool === 'lasso') lassoRelease();
        const { mesh, bits, hit, id } = stroke;
        stroke = null;
        draw();
        if (hit.length) onStroke({ id, mesh, bits, indices: Uint32Array.from(hit) });
    };
    overlay.addEventListener('pointerup', finish);
    overlay.addEventListener('pointercancel', finish);
    overlay.addEventListener('pointerleave', () => { cursor = null; draw(); });

    // Everything but a left press belongs to the camera: hand it to the canvas underneath.
    // The camera controls capture the pointer on a press, so the rest of the drag follows.
    for (const type of ['wheel', 'contextmenu', 'pointerdown']) {
        overlay.addEventListener(type, event => {
            if (type === 'pointerdown' && event.button === 0) return;
            if (type !== 'pointerdown') event.preventDefault();
            stage.canvas.dispatchEvent(new event.constructor(type, event));
        }, { passive: false });
    }

    brush.setTool = tool => {
        brush.tool = tool;
        overlay.hidden = !tool;
        overlay.style.cursor = tool === 'brush' ? 'none' : 'crosshair';
        stroke = null;
        draw();
    };
    return brush;
}
