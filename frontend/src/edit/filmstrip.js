import { fill, h } from '../dom.js';

// The tour along the bottom of the editor: one card per view, in the order the camera visits
// them, with the flight time of each leg between the cards. Drag a card sideways to reorder.
export function createFilmstrip(ed, panel) {
    const { app } = ed, tour = () => ed.tour;
    const seconds = value => `${Math.round(value * 10) / 10}s`;
    const clock = value => `${Math.floor(value / 60)}:${String(Math.floor(value % 60)).padStart(2, '0')}`;

    const playButton = h('button', { class: 'primary', onclick: () => tour().togglePlay() });
    const range = h('input', {
        type: 'range', min: 0, max: 1000, value: 0, 'aria-label': 'Scrub along the tour',
        oninput: () => tour().scrub(range.value / 1000 * tour().total()),
    });
    const time = h('output', {});
    const cards = h('div', { class: 'fs-cards' });
    const title = h('span', { class: 'fs-title' }, 'Tour');
    const collapse = h('button', { class: 'ed-icon', onclick: () => ed.commands.run('strip') });
    fill(panel,
        h('div', { class: 'fs-bar' }, title, playButton, range, time,
            h('button', { onclick: () => ed.addView(), title: 'Add a view from where you are looking' }, '+ View ', h('kbd', {}, 'K')),
            h('button', { onclick: () => ed.addStop(), title: 'Add a stop, with text, at the current view' }, '+ Stop ', h('kbd', {}, 'N')),
            collapse),
        cards);

    const canvases = new Map(); // view id -> the card's canvas
    function drawThumb(id) {
        const canvas = canvases.get(id), thumb = tour().thumbs.get(id);
        if (!canvas) return;
        const pen = canvas.getContext('2d');
        if (thumb) pen.drawImage(thumb, 0, 0, canvas.width, canvas.height);
        else { pen.fillStyle = '#181614'; pen.fillRect(0, 0, canvas.width, canvas.height); }
    }

    // The playhead, while the tour plays
    function tick() {
        const total = tour().total();
        range.value = total ? tour().time / total * 1000 : 0;
        time.textContent = `${clock(tour().time)} / ${clock(total)}`;
    }

    // Click a leg's time to type a new one
    function legChip(view) {
        const chip = h('button', {
            class: `fs-leg${tour().flagged.has(view.id) ? ' flagged' : ''}`,
            title: tour().flagged.has(view.id) ? 'This leg may pass through part of the scan. Click to change its flight time.' : 'Flight time of this leg. Click to change it.',
            onclick: () => {
                const input = h('input', { type: 'number', min: 0.5, max: 60, step: 0.5, value: view.seconds || 3, 'aria-label': 'Flight time in seconds' });
                const done = () => { const value = Number(input.value); if (value > 0 && value !== view.seconds) ed.change(() => { view.step.seconds = Math.min(60, Math.max(0.5, value)); }); else render(); };
                input.addEventListener('change', done);
                input.addEventListener('blur', () => render());
                input.addEventListener('keydown', event => { if (event.key === 'Enter') input.blur(); });
                chip.replaceWith(input);
                input.select();
            },
        }, seconds(view.seconds || 3));
        return chip;
    }

    let drag = null;
    function card(view, index) {
        const canvas = h('canvas', { width: 256, height: 144 });
        canvases.set(view.id, canvas);
        const el = h('div', {
            class: `fs-card${view.stop ? ' stop' : ''}${view.id === ed.state.selected ? ' selected' : ''}`,
            title: 'Click to select, double-click to look through, drag to reorder',
            ondblclick: () => tour().lookThrough(view.id),
        }, canvas, h('div', { class: 'fs-caption' }, h('i', {}), `${index + 1}. ${view.stop ? view.stop.title || 'Stop' : 'Waypoint'}`));
        el.addEventListener('pointerdown', event => {
            if (event.button !== 0) return;
            el.setPointerCapture(event.pointerId);
            drag = { id: view.id, x: event.clientX, moved: false, el };
        });
        el.addEventListener('pointermove', event => {
            if (!drag || drag.el !== el) return;
            if (!drag.moved && Math.abs(event.clientX - drag.x) < 6) return;
            drag.moved = true;
            el.classList.add('dragging');
            el.style.transform = `translateX(${event.clientX - drag.x}px)`;
        });
        const up = event => {
            if (!drag || drag.el !== el) return;
            const { moved, id } = drag;
            drag = null;
            el.classList.remove('dragging');
            el.style.transform = '';
            if (!moved || event.type !== 'pointerup') { if (!moved) ed.select(id); return; }
            // The slot the card was dropped in: before the first card whose middle is right of the cursor
            const others = [...cards.querySelectorAll('.fs-card')].filter(c => c !== el);
            let slot = others.findIndex(c => { const r = c.getBoundingClientRect(); return event.clientX < r.left + r.width / 2; });
            if (slot === -1) slot = others.length;
            const route = tour().views().filter(v => !v.loose).filter(v => v.id !== id);
            const doc = app.ex.doc;
            // Translate the slot among tour views into an index of doc.tour
            const before = route[slot];
            const moving = tour().viewOf(id);
            const from = doc.tour.indexOf(moving.step);
            let to = before ? doc.tour.indexOf(before.step) : doc.tour.length;
            if (to > from) to--;
            if (to !== from) tour().moveTo(id, to);
        };
        el.addEventListener('pointerup', up);
        el.addEventListener('pointercancel', up);
        return el;
    }

    function render() {
        const t = tour(), route = t.views().filter(v => !v.loose);
        canvases.clear();
        const open = ed.state.strip;
        collapse.textContent = open ? '▾' : '▴';
        collapse.title = ed.commands.hint('strip');
        title.textContent = open ? 'Tour' : `Tour · ${route.length} view${route.length === 1 ? '' : 's'}`;
        playButton.textContent = t.playing ? 'Pause' : 'Play';
        playButton.title = ed.commands.hint('play');
        playButton.disabled = range.disabled = route.length < 2;
        cards.hidden = !open;
        if (document.activeElement !== range || t.mode !== 'play') tick();
        if (!open) return fill(cards);
        fill(cards, route.length
            ? route.flatMap((view, i) => [i > 0 && legChip(view), card(view, i)])
            : h('p', { class: 'ed-empty' }, 'No tour yet. Look at something worth showing and press K: that view becomes the first step. N adds a stop with text at the spot under the cursor.'));
        for (const view of route) drawThumb(view.id);
    }

    return { render, drawThumb, tick };
}
