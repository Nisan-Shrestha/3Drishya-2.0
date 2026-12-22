import * as THREE from 'three';
import { findItem } from '../core/schema.js';
import { h } from '../dom.js';

// Blender-style moves. G (move) or R (rotate) starts at once and follows the mouse with no
// button held. X, Y or Z locks an axis, typing a number sets the amount, a click or Enter
// keeps the result, Esc or a right-click puts everything back.
export function createModalMoves(ed) {
    const { app } = ed, { stage, ex } = app;
    const sheet = h('div', { class: 'ed-modal-sheet', hidden: true });
    document.body.append(sheet);
    const AXES = { x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1) };
    let move = null;

    const worldQuaternion = object => object.getWorldQuaternion(new THREE.Quaternion());
    const viewRay = event => { const rect = stage.rect(); return stage.ray(event.clientX - rect.left, event.clientY - rect.top).ray.clone(); };

    function start(kind) {
        const found = findItem(ex.doc, ed.state.selected), node = found && ex.nodes.get(ed.state.selected);
        if (!node || found.kind === 'waypoint' || ed.tour.mode) return;
        if (kind === 'rotate' && found.kind === 'stop') return; // a marker is a point
        move = {
            kind, node, id: ed.state.selected, before: ed.snapshot(), axis: null, typed: '',
            position: node.position.clone(), quaternion: node.quaternion.clone(),
            origin: node.getWorldPosition(new THREE.Vector3()), from: null, last: null,
        };
        sheet.hidden = false;
        app.nav.enabled = false;
        ed.panels.renderHint();
    }

    function apply() {
        const { node, kind, axis, origin } = move;
        const typed = move.typed && move.typed !== '-' ? Number(move.typed) : null;
        const parent = node.parent;
        if (kind === 'move') {
            let delta = new THREE.Vector3();
            if (typed !== null) delta.copy(AXES[axis ?? 'x']).multiplyScalar(typed);
            else if (move.from && move.last) {
                if (axis) {
                    // Along the axis: how far the mouse's ray has slid along that line
                    const along = ray => { const a = new THREE.Vector3(); ray.distanceSqToSegment(origin.clone().addScaledVector(AXES[axis], -1e4), origin.clone().addScaledVector(AXES[axis], 1e4), undefined, a); return a.sub(origin).dot(AXES[axis]); };
                    delta.copy(AXES[axis]).multiplyScalar(along(move.last) - along(move.from));
                } else {
                    // Free: in the plane through the object that faces the camera
                    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(stage.camera.getWorldDirection(new THREE.Vector3()), origin);
                    const a = move.from.intersectPlane(plane, new THREE.Vector3()), b = move.last.intersectPlane(plane, new THREE.Vector3());
                    if (a && b) delta.subVectors(b, a);
                }
            }
            const world = origin.clone().add(delta);
            node.position.copy(parent ? parent.worldToLocal(world) : world);
        } else {
            const around = axis ? AXES[axis] : stage.camera.getWorldDirection(new THREE.Vector3()).negate();
            let angle = 0;
            if (typed !== null) angle = THREE.MathUtils.degToRad(typed);
            else if (move.fromAngle !== undefined && move.lastAngle !== undefined) angle = move.fromAngle - move.lastAngle;
            // A turn in world space, expressed in the space of the node's parent
            const turn = new THREE.Quaternion().setFromAxisAngle(around, angle);
            const parentTurn = parent ? worldQuaternion(parent) : new THREE.Quaternion();
            node.quaternion.copy(parentTurn.clone().invert().multiply(turn).multiply(parentTurn).multiply(move.quaternion));
        }
    }

    function finish(keep) {
        if (!move) return;
        const { node, id, before } = move;
        if (!keep) { node.position.copy(move.position); node.quaternion.copy(move.quaternion); }
        move = null;
        sheet.hidden = true;
        app.nav.enabled = true;
        if (keep) { ex.read(id); ed.commit(before); }
        ed.attachGizmo();
        ed.render();
    }

    sheet.addEventListener('pointermove', event => {
        if (!move) return;
        const ray = viewRay(event);
        move.from ??= ray;
        move.last = ray;
        // For turning: the mouse's angle around the object on screen
        const center = stage.project(move.origin), rect = stage.rect();
        if (center) {
            const angle = Math.atan2(event.clientY - rect.top - center[1], event.clientX - rect.left - center[0]);
            move.fromAngle ??= angle;
            move.lastAngle = angle;
        }
        apply();
    });
    sheet.addEventListener('pointerdown', event => { event.preventDefault(); finish(event.button === 0); });
    sheet.addEventListener('contextmenu', event => event.preventDefault());

    addEventListener('keydown', event => {
        if (!move) return;
        const key = event.key.toLowerCase();
        event.preventDefault();
        event.stopPropagation();
        if (key === 'escape') return finish(false);
        if (key === 'enter') return finish(true);
        if (AXES[key]) move.axis = move.axis === key ? null : key;
        else if (/^[0-9.]$/.test(key)) move.typed += key;
        else if (key === '-') move.typed = move.typed.startsWith('-') ? move.typed.slice(1) : `-${move.typed}`;
        else if (key === 'backspace') move.typed = move.typed.slice(0, -1);
        else if (key === 'g' || key === 'r') { const next = key === 'g' ? 'move' : 'rotate'; if (next !== move.kind) { finish(false); return start(next); } }
        else return;
        apply();
        ed.panels.renderHint();
    }, true);

    return {
        start,
        cancel: () => finish(false),
        get active() { return !!move; },
        hint() {
            const what = move.kind === 'move' ? 'Moving' : 'Rotating';
            const locked = move.axis ? ` along ${move.axis.toUpperCase()}` : '';
            const amount = move.typed ? ` by ${move.typed}${move.kind === 'rotate' ? '°' : ''}` : '';
            return `${what}${locked}${amount} · X / Y / Z: lock an axis · type a number · Click or Enter: keep · Esc: cancel`;
        },
    };
}
