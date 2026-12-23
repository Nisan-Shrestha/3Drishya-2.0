import { h } from '../dom.js';

// Things in the scene you can grab: a dot on the page that follows a point in the 3D view.
// Being page elements, they get hover, cursors and drags from the browser, and they sit above
// the view, so a drag on one never turns into an orbit.
//   add({ position: () => Vector3 | null, class, label, title, click, dblclick, start, drag(ray, event), end })
export function createHandles(stage) {
    const layer = h('div', { class: 'ed-handles' });
    document.body.append(layer);
    const items = new Set();

    function place() {
        const rect = stage.rect();
        Object.assign(layer.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
    }
    stage.onResize(place);
    place();

    stage.onFrame(() => {
        for (const item of items) {
            const point = item.spec.position();
            const at = point && stage.project(point);
            item.el.hidden = !at;
            // The `translate` property, not transform: a handle's own rotation (the aim diamond) then turns it in place
            if (at) item.el.style.translate = `${at[0]}px ${at[1]}px`;
        }
    });

    // Scrolling and right-dragging over a handle still move the camera
    const forward = event => stage.canvas.dispatchEvent(new event.constructor(event.type, event));

    function add(spec) {
        const el = h('div', { class: `ed-handle ${spec.class ?? ''}`, title: spec.title }, spec.label ?? '');
        el.hidden = true;
        let drag = null;
        el.addEventListener('pointerdown', event => {
            if (event.button !== 0) return forward(event);
            event.preventDefault();
            el.setPointerCapture(event.pointerId);
            drag = { x: event.clientX, y: event.clientY, moved: false };
        });
        el.addEventListener('pointermove', event => {
            if (!drag) return;
            if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 4) return;
            if (!drag.moved) { drag.moved = true; el.classList.add('dragging'); spec.start?.(event); }
            const rect = stage.rect();
            spec.drag?.(stage.ray(event.clientX - rect.left, event.clientY - rect.top).ray.clone(), event);
        });
        const up = event => {
            if (!drag) return;
            const moved = drag.moved;
            drag = null;
            el.classList.remove('dragging');
            if (moved) spec.end?.(event); else if (event.type === 'pointerup') spec.click?.(event);
        };
        el.addEventListener('pointerup', up);
        el.addEventListener('pointercancel', up);
        el.addEventListener('dblclick', event => spec.dblclick?.(event));
        el.addEventListener('wheel', event => { event.preventDefault(); forward(event); }, { passive: false });
        el.addEventListener('contextmenu', event => event.preventDefault());
        layer.append(el);
        const item = { el, spec };
        items.add(item);
        return {
            el,
            set(next) { Object.assign(spec, next); if ('class' in next) el.className = `ed-handle ${next.class}`; if ('label' in next) el.textContent = next.label; if ('title' in next) el.title = next.title; },
            remove() { items.delete(item); el.remove(); },
        };
    }

    return { add, layer, show(on) { layer.hidden = !on; } };
}
