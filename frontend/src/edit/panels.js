import { findItem } from '../core/schema.js';
import { fill, h, pickFiles } from '../dom.js';
import { keyLabel } from './commands.js';

// The editor's fixed furniture: the top bar (document actions), the tool rail and its options
// inside the view, the scene list on the left, the hint line, and the right-click menu.
// The inspector and the filmstrip fill the panels made here.
const ICONS = {
    move: 'M12 3v18M3 12h18M12 3l-3 3m3-3l3 3M12 21l-3-3m3 3l3-3M3 12l3-3m-3 3l3 3M21 12l-3-3m3 3l-3 3',
    rotate: 'M20 12a8 8 0 1 1-2.6-5.9M20 4v5h-5',
    scale: 'M4 20h7M4 20v-7M4 20L20 4M13 4h7v7',
    crop: 'M7 3v14h14M3 7h14v14',
    brush: 'M4 20c3 0 4-1.5 4-3.5S10 13 12 13l7-9-3-1-7 8c0 2-2 2.500-3 3.500S4 18 4 20z',
    lasso: 'M12 4c5 0 9 2.500 9 6s-4 6-9 6-9-2.500-9-6 4-6 9-6zM8 15.500c-1 1.500-1 3.500 1 4.500',
    measure: 'M3 17L17 3l4 4L7 21zM8 12l2 2M11 9l2 2M14 6l2 2',
};
const icon = name => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    return svg;
};

export function createPanels(ed) {
    const { app, state, root } = ed, { ex } = app;
    const topBar = h('div', { class: 'ed-top' });
    const outliner = h('div', { class: 'ed-left' });
    const inspectorPanel = h('div', { class: 'ed-right' });
    const stripPanel = h('div', { class: 'ed-strip' });
    const rail = h('div', { class: 'ed-rail' });
    const options = h('div', { class: 'ed-options', hidden: true });
    const hint = h('div', { class: 'ed-hint' });
    const pip = h('div', { class: 'ed-pip', hidden: true }, h('canvas', { width: 320, height: 180 }), h('span', {}));
    const menu = h('div', { class: 'ed-menu', hidden: true });
    root.append(topBar, outliner, inspectorPanel, stripPanel, rail, options, hint, pip, menu);

    const button = (label, onclick, props = {}) => h('button', { onclick, ...props }, label);
    const command = (id, label, props = {}) => button(label, () => ed.commands.run(id), { title: ed.commands.hint(id), ...props });

    // ---- Menus: Add, and the one a right-click opens ----
    function openMenu(x, y, entries) {
        fill(menu, entries.filter(Boolean).map(([label, run, key]) => h('button', { onclick: () => { closeMenu(); run(); } }, h('span', {}, label), key && h('kbd', {}, key))));
        menu.hidden = false;
        const { width, height } = menu.getBoundingClientRect();
        menu.style.left = `${Math.max(8, Math.min(x, innerWidth - width - 8))}px`;
        menu.style.top = `${Math.max(8, Math.min(y, innerHeight - height - 8))}px`;
    }
    function closeMenu() {
        if (menu.hidden) return false;
        menu.hidden = true;
        return true;
    }
    addEventListener('pointerdown', event => { if (!menu.hidden && !menu.contains(event.target)) closeMenu(); }, true);

    const chooseFiles = async () => ed.addFiles(await pickFiles({ multiple: true }));
    function addMenu(event) {
        const at = event.currentTarget.getBoundingClientRect();
        openMenu(at.left, at.bottom + 6, [
            ['From the hosted library…', () => ed.share.openLibrary()],
            ['From this computer…', chooseFiles],
            ['Text', () => ed.addText()],
            ['Stop at this view', () => ed.addStop(), 'N'],
            ['Waypoint at this view', () => ed.addView(), 'K'],
        ]);
    }

    // What you can do at a spot of the scene. `hit` is the surface there, or null over nothing.
    function contextMenu(x, y, hit) {
        const selected = findItem(ex.doc, state.selected);
        const movable = selected && ['object', 'text', 'stop'].includes(selected.kind);
        const splat = hit && ex.doc.splats.find(s => s.id === hit.id);
        openMenu(x, y, hit ? [
            ['Add a stop here', () => ed.addStop({ marker: hit.point.toArray() }), 'N'],
            ['Add text here', () => ed.addText(hit.point.clone().setY(hit.point.y + ed.viewDistance() * 0.05).toArray())],
            movable && [`Move ${selected.kind === 'stop' ? 'the marker' : 'the selection'} here`, () => ed.change(() => {
                if (selected.kind === 'stop') selected.item.marker = hit.point.toArray(); else selected.item.position = hit.point.toArray();
            })],
            ['Focus here', () => { app.stage.controls.target.copy(hit.point); app.nav.setSceneScale(); }],
            splat && ['Set this as floor height', () => ed.change(() => { splat.position[1] -= hit.point.y; })],
        ] : [
            ['Add a waypoint at this view', () => ed.addView(), 'K'],
            ['Frame everything', () => { ed.select(null); ed.frame(); }],
        ]);
    }

    // ---- Top bar ----
    function renderTop() {
        fill(topBar,
            h('a', { class: 'back', href: '../' }, '← Home'),
            h('input', {
                class: 'ed-title', value: ex.doc?.title ?? '', placeholder: 'Exhibition title', 'aria-label': 'Exhibition title',
                onchange: event => ed.change(doc => { doc.title = event.target.value.trim() || 'Untitled exhibition'; document.title = `${doc.title} · 3Drishya`; }),
            }),
            button('Add ▾', addMenu, { class: 'primary', title: 'Splats, models, pictures, text, stops. You can also drop files on the page.' }),
            command('undo', 'Undo', { disabled: !ed.history.canUndo }),
            command('redo', 'Redo', { disabled: !ed.history.canRedo }),
            h('span', { class: 'ed-spacer' }),
            h('span', { class: 'save-state' }, 'Saved in this browser'),
            command('search', ['Search ', h('kbd', {}, ed.commands.key('search'))]),
            command('shortcuts', '?', { 'aria-label': 'Shortcut sheet' }),
            command('preview', ['Preview ', h('kbd', {}, 'P')]),
            command('share', 'Share', { class: 'primary' }));
    }

    // ---- Tool rail and the options of the tool in use ----
    const TOOLS = ['move', 'rotate', 'scale', null, 'crop', 'brush', 'lasso', 'measure'];
    function renderRail() {
        fill(rail, TOOLS.map(tool => tool
            ? h('button', { class: state.tool === tool ? 'on' : '', title: ed.commands.hint(tool), 'aria-label': ed.commands.hint(tool), onclick: () => ed.setTool(tool) }, icon(tool))
            : h('hr')));
        const content = toolOptions();
        options.hidden = !content;
        fill(options, content);
    }
    function toolOptions() {
        const brush = ed.brush;
        if (state.tool === 'brush' || state.tool === 'lasso') return [
            state.tool === 'brush' && h('label', {}, 'Size', h('input', { type: 'range', min: 4, max: 160, value: brush.radius, oninput: event => { brush.radius = Number(event.target.value); } })),
            h('label', { class: 'ed-check', title: 'Erase only the nearest layer of splats, not everything behind it' },
                h('input', { type: 'checkbox', checked: brush.surfaceOnly, onchange: event => { brush.surfaceOnly = event.target.checked; } }), 'Surface only'),
            h('span', { class: 'ed-note' }, 'Hold Alt to paint splats back.'),
        ];
        return ed.splats.options();
    }

    // ---- Scene list ----
    function renderOutliner() {
        const doc = ex.doc;
        const row = (id, label, opts = {}) => h('div', {
            class: `ed-row${state.selected === id ? ' selected' : ''}${opts.indent ? ' indent' : ''}${opts.item?.hidden ? ' dim' : ''}`,
            onclick: () => ed.select(id),
            ondblclick: () => { ed.select(id); ed.frame(); },
        },
            h('span', { class: 'ed-row-label' }, label),
            state.isolated === id && h('span', { class: 'ed-tag' }, 'only'),
            opts.item && h('button', {
                class: 'ed-icon', title: opts.item.hidden ? 'Show' : 'Hide',
                onclick: event => { event.stopPropagation(); ed.toggleHidden(id); },
            }, opts.item.hidden ? '○' : '●'),
            opts.actions);
        const section = (title, rows, empty) => [h('h3', {}, title), rows.length ? rows : h('p', { class: 'ed-empty' }, empty)];
        const hotspots = doc.stops.filter(stop => !doc.tour.some(step => step.stop === stop.id));

        fill(outliner,
            h('div', { class: `ed-row${state.selected ? '' : ' selected'}`, onclick: () => ed.select(null) }, h('span', { class: 'ed-row-label' }, 'Exhibition settings')),
            ...section('Splats', doc.splats.flatMap(splat => [
                row(splat.id, splat.name, { item: splat }),
                ...splat.erasers.map(eraser => row(eraser.id, eraser.keepInside ? 'Keep volume' : 'Erase volume', { indent: true, item: eraser })),
            ]), 'Add a splat to begin.'),
            ...section('Objects', doc.objects.map(object => row(object.id, object.name, { item: object })), 'Models and pictures.'),
            ...section('Text', doc.texts.map(text => row(text.id, text.text.split('\n')[0] || 'Text', { item: text })), 'Labels and captions.'),
            hotspots.length > 0 && section('Hotspots', hotspots.map(stop => row(stop.id, stop.title || 'Stop', {
                actions: h('button', { class: 'ed-icon', title: 'Add to the tour', onclick: event => { event.stopPropagation(); ed.change(d => { d.tour.push({ id: `${stop.id}t`, stop: stop.id, seconds: 3 }); }); } }, '+'),
            })), ''),
            h('p', { class: 'ed-note' }, 'The tour is along the bottom. Double-click a row to frame it.'));
    }

    // ---- Hint line: what the mouse and keys do right now ----
    const HINTS = {
        move: 'Drag: orbit · Click: select · G / R: move or rotate with the mouse · Right-click: add something there',
        brush: 'Drag: erase splats under the brush · Alt-drag: paint them back · [ ]: size · Right-drag and scroll still move the camera',
        lasso: 'Draw a loop around splats to erase them · Alt: bring them back · Right-drag and scroll still move the camera',
    };
    function renderHint() {
        const tour = ed.tour;
        const text = ed.modal.active ? ed.modal.hint()
            : state.placing ? state.placing.hint
                : tour.mode === 'through' ? 'Orbit, scroll and walk as usual: wherever you end up is saved as this view.'
                    : tour.mode === 'play' ? 'Space: play or pause · Drag the slider to scrub'
                        : ed.splats.hint() ?? (ed.tour.viewOf(state.selected) ? 'Drag the numbered dot: move the view · Drag the diamond: aim it · 0: look through it · Click the route: add a waypoint'
                            : HINTS[state.tool] ?? HINTS.move);
        hint.textContent = text;
    }

    // ---- The small picture of what the selected view shows ----
    function renderPip() {
        const view = ed.tour.viewOf(state.selected), thumb = view && ed.tour.thumbs.get(view.id);
        pip.hidden = !thumb || !!ed.tour.mode;
        if (pip.hidden) return;
        pip.firstChild.getContext('2d').drawImage(thumb, 0, 0, 320, 180);
        pip.lastChild.textContent = `What the visitor sees${view.stop?.title ? ` at ${view.stop.title}` : ''}`;
    }

    return {
        inspectorPanel, stripPanel, contextMenu,
        pickFiles: chooseFiles,
        closeOverlays: () => closeMenu() | ed.commands.close(),
        render() {
            renderTop();
            renderRail();
            renderOutliner();
            renderHint();
            renderPip();
            ed.tour.badge();
        },
        renderHint,
        keyLabel,
    };
}
