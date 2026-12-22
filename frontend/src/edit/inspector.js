import * as THREE from 'three';
import { findItem } from '../core/schema.js';
import { fill, h } from '../dom.js';

// The right-hand panel: the properties of whatever is selected, or of the exhibition itself.
export function createInspector(editor, panel) {
    const { app, state, change } = editor;
    const { ex, nav } = app;

    const round = value => Math.round(value * 1000) / 1000;
    const field = (label, control) => h('label', { class: 'ed-field' }, h('span', {}, label), control);
    const text = (value, onchange, props = {}) => h('input', { type: 'text', value: value ?? '', onchange: event => onchange(event.target.value), ...props });
    const area = (value, onchange, rows = 5) => h('textarea', { rows, onchange: event => onchange(event.target.value) }, value ?? '');
    const number = (value, onchange, step = 0.1) => h('input', {
        type: 'number', step, value: round(value),
        onchange: event => { const v = Number(event.target.value); if (Number.isFinite(v)) onchange(v); },
    });
    const check = (label, checked, onchange) => h('label', { class: 'ed-check' }, h('input', { type: 'checkbox', checked: !!checked, onchange: event => onchange(event.target.checked) }), label);
    const choice = (value, options, onchange) => h('select', { onchange: event => onchange(event.target.value) },
        options.map(([key, label]) => h('option', { value: key, selected: key === value }, label)));
    const button = (label, onclick, props = {}) => h('button', { onclick, ...props }, label);
    const triple = (label, values, onchange, step) => h('div', { class: 'ed-field' }, h('span', {}, label),
        h('div', { class: 'ed-triple' }, values.map((v, i) => number(v, next => onchange(values.map((old, k) => k === i ? next : old)), step))));

    // Rotation is stored as a quaternion and shown as XYZ angles in degrees
    const toDegrees = q => { const e = new THREE.Euler().setFromQuaternion(new THREE.Quaternion().fromArray(q), 'XYZ'); return [e.x, e.y, e.z].map(THREE.MathUtils.radToDeg); };
    const fromDegrees = d => new THREE.Quaternion().setFromEuler(new THREE.Euler(...d.map(THREE.MathUtils.degToRad), 'XYZ')).toArray();

    const set = (item, key) => value => change(() => { item[key] = value; });
    const placement = item => [
        triple('Position', item.position, set(item, 'position')),
        triple('Rotation °', toDegrees(item.quaternion), d => change(() => { item.quaternion = fromDegrees(d); }), 5),
    ];
    const goTo = view => button('Go to this view', () => { nav.flyTo(view, 1); });
    const slider = (value, min, max, step, onchange, props = {}) => h('input', { type: 'range', min, max, step, value, onchange: event => onchange(Number(event.target.value)), ...props });

    // What a tour view shares, stop or waypoint: where it is in the tour and how the camera gets there
    function tourForm(id) {
        const view = editor.tour.viewOf(id);
        if (!view) return [];
        const route = editor.tour.views().filter(v => !v.loose);
        const index = route.findIndex(v => v.id === id);
        return [
            h('h3', {}, 'Camera'),
            h('div', { class: 'ed-actions' },
                button('Look through', () => editor.tour.lookThrough(id), { class: 'primary', title: 'Stand in this view and frame it by moving around (0)' }),
                button('Use the current view', () => change(() => { Object.assign(view.view, nav.getView()); }).then(() => editor.tour.captured(id)), { title: 'Replace the saved view with where you are looking from now' }),
                goTo(view.view)),
            triple('Camera at', view.view.position, value => change(() => { view.view.position = value; })),
            triple('Looks at', view.view.target, value => change(() => { view.view.target = value; })),
            !view.loose && [
                h('h3', {}, 'In the tour'),
                check('Stop here, with a title and text', !!view.stop, on => editor.tour.setStop(id, on)),
                index > 0 && field('Flight time to get here (seconds)', number(view.seconds || 3, value => change(() => { view.step.seconds = Math.min(60, Math.max(0.5, value)); }), 0.5)),
                view.stop && field('Pause here on autoplay (seconds)', number(view.hold || 7, value => change(() => { view.step.hold = Math.min(120, Math.max(1, value)); }), 1)),
                field('Path through this view', choice(view.smooth === false ? 'straight' : 'smooth', [['smooth', 'Curves through'], ['straight', 'Straight in and out']],
                    value => change(() => { if (value === 'straight') view.step.smooth = false; else delete view.step.smooth; }))),
                editor.tour.flagged.has(id) && h('p', { class: 'ed-note warn' }, 'The flight to this view may pass through part of the scan (drawn in red). Move a view, add a waypoint, or try a straight path.'),
            ],
        ];
    }

    // Brightness, warmth, stray specks, phone copy, lining up with another splat
    let speckStrength = 0.3;
    function splatTools(item) {
        const color = item.color ?? {};
        const setColor = key => value => change(() => {
            item.color = { brightness: 1, warmth: 0, ...item.color, [key]: value };
            if (item.color.brightness === 1 && item.color.warmth === 0) delete item.color;
        });
        const others = ex.doc.splats.filter(s => s !== item);
        const preview = h('p', { class: 'ed-note' });
        const count = () => { preview.textContent = `${editor.splats.findSpecks(item, speckStrength).length.toLocaleString()} splats would go.`; };
        return [
            h('h3', {}, 'Get it ready'),
            h('div', { class: 'ed-actions' },
                button('Crop box', () => editor.setTool('crop'), { title: 'Hide everything outside a box (C)' }),
                button('Level the floor', () => editor.setTool('level'), { title: 'Click three points on the floor' }),
                button('Measure', () => editor.setTool('measure'), { title: 'Measure a distance and set real scale (M)' })),
            others.length > 0 && field('Line up with', choice('', [['', 'Choose a splat…'], ...others.map(s => [s.id, s.name])], to => to && editor.splats.startAlign(item.id, to))),
            h('h3', {}, 'Colour'),
            field('Brightness', slider(color.brightness ?? 1, 0.4, 1.8, 0.02, setColor('brightness'))),
            field('Warmth', slider(color.warmth ?? 0, -1, 1, 0.02, setColor('warmth'))),
            item.color && h('div', { class: 'ed-actions' }, button('Reset colour', () => change(() => { delete item.color; }))),
            h('h3', {}, 'Stray specks'),
            field('How much to remove', slider(speckStrength, 0, 1, 0.02, value => { speckStrength = value; count(); }, { oninput: event => { speckStrength = Number(event.target.value); } })),
            preview,
            h('div', { class: 'ed-actions' },
                button('Count', count, { title: 'How many splats this setting would remove' }),
                button('Remove them', () => editor.splats.removeSpecks(item, speckStrength), { title: 'Faint, oversized and isolated splats. One undo step.' })),
            h('h3', {}, 'Phones'),
            h('p', { class: 'ed-note' }, item.mobileAsset ? `Phones load a lighter copy: ${decodeURIComponent(item.mobileAsset.split('/').pop())}` : 'Phones load the full file. A lighter copy loads faster and runs smoother there.'),
            h('div', { class: 'ed-actions' },
                button(item.mobileAsset ? 'Make it again' : 'Make a lighter copy', () => editor.splats.makePhoneCopy(item)),
                item.mobileAsset && button('Drop it', () => change(() => { delete item.mobileAsset; }))),
        ];
    }
    const footer = (id, canDuplicate = true) => h('div', { class: 'ed-actions' },
        canDuplicate && button('Duplicate', () => editor.duplicate(id)),
        button('Delete', () => editor.remove(id), { class: 'danger' }));

    // One splat flowing into another
    function morphForm(item) {
        const doc = ex.doc;
        const usedBy = doc.splats.find(s => s.morph?.to === item.id);
        if (usedBy) return [
            h('h3', {}, 'Morph'),
            h('p', { class: 'ed-note' }, `"${usedBy.name}" morphs into this splat, so it only shows as the second shape of that morph. Move it here to line the two shapes up.`),
            h('div', { class: 'ed-actions' }, button(`Select "${usedBy.name}"`, () => editor.select(usedBy.id))),
        ];
        // A splat is in at most one morph
        const free = doc.splats.filter(s => s !== item && !s.morph && !doc.splats.some(other => other !== item && other.morph?.to === s.id));
        const morph = item.morph, running = ex.morphs.get(item.id);
        if (!morph) return [
            h('h3', {}, 'Morph'),
            free.length
                ? field('Morph into', choice('', [['', 'Nothing'], ...free.map(s => [s.id, s.name])],
                    to => to && change(() => { item.morph = { to, style: 'flow', swirl: 1, seconds: 5, play: 'loop' }; })))
                : h('p', { class: 'ed-note' }, 'Add a second splat to morph this one into it.'),
        ];
        return [
            h('h3', {}, 'Morph'),
            field('Morph into', choice(morph.to, [['', 'Nothing'], ...free.map(s => [s.id, s.name])],
                to => change(() => { if (to) morph.to = to; else { delete item.morph; for (const stop of doc.stops) delete stop.morph?.[item.id]; } }))),
            running
                ? field('Preview', h('input', {
                    type: 'range', min: 0, max: 1, step: 0.001, value: running.progress,
                    oninput: event => { running.target = null; running.progress = Number(event.target.value); },
                }))
                : h('p', { class: 'ed-note' }, 'This pair can\'t morph (one of the files is still loading, or is too large).'),
            field('Style', choice(morph.style, [['flow', 'Flow: each part goes to the matching part'], ['scatter', 'Scatter: everything crosses everything']], set(morph, 'style'))),
            field('Swirl', h('input', { type: 'range', min: 0, max: 2, step: 0.05, value: morph.swirl, onchange: event => set(morph, 'swirl')(Number(event.target.value)) })),
            field('Seconds', number(morph.seconds, value => change(() => { morph.seconds = Math.max(value, 0.5); }), 0.5)),
            field('For visitors', choice(morph.play, [
                ['loop', 'Plays back and forth by itself'],
                ['manual', 'They get a slider and a button'],
                ['stops', 'Changes only at tour stops'],
            ], set(morph, 'play'))),
            h('p', { class: 'ed-note' }, 'The second splat is drawn where you placed it: select it in the list to move it, with the preview at the far end. Erase volumes of the bigger splat apply to the morph.'),
        ];
    }

    const forms = {
        exhibition() {
            const doc = ex.doc;
            return [
                h('h3', {}, 'Exhibition'),
                field('Title', text(doc.title, value => change(() => { doc.title = value.trim() || 'Untitled exhibition'; }))),
                field('Introduction', area(doc.description, set(doc, 'description'))),
                h('p', { class: 'ed-note' }, 'Visitors see the title and introduction on a welcome card.'),
                h('div', { class: 'ed-actions' },
                    button('Set the opening view', () => change(() => { doc.start = nav.getView(); }), { title: 'Visitors start where you are looking from now' }),
                    doc.start && goTo(doc.start)),
                h('p', { class: 'ed-note' }, doc.start ? 'The opening view is set.' : 'No opening view yet: visitors start with the whole scene in frame.'),
                h('h3', {}, 'Getting around'),
                h('p', { class: 'ed-note' }, 'Drag to look, scroll to move, WASD to walk. Click anything to select it, right-click a surface to add something there.'),
                h('div', { class: 'ed-actions' },
                    button('All shortcuts', () => editor.commands.openSheet(), { title: 'Every key and what it does (?)' }),
                    button('Search commands', () => editor.commands.openPalette())),
            ];
        },

        splat(item) {
            const erased = editor.erasedCount(item.id);
            return [
                h('h3', {}, 'Splat'),
                field('Name', text(item.name, set(item, 'name'))),
                ...placement(item),
                field('Scale', number(item.scale, value => change(() => { item.scale = Math.max(value, 0.001); }))),
                h('div', { class: 'ed-actions' },
                    button('Flip upside down', () => change(() => {
                        item.quaternion = new THREE.Quaternion().fromArray(item.quaternion).premultiply(new THREE.Quaternion(1, 0, 0, 0)).toArray();
                    }), { title: 'Turn it half a turn around X, for files exported the other way up' })),
                splatTools(item),
                h('h3', {}, 'Remove parts'),
                h('div', { class: 'ed-actions' },
                    button('Erase box', () => editor.addEraser(item.id, 'box'), { title: 'A box that hides the splats inside it; move and size it freely' }),
                    button('Erase sphere', () => editor.addEraser(item.id, 'sphere')),
                    button('Brush', () => editor.setTool('brush')),
                    button('Lasso', () => editor.setTool('lasso'))),
                h('p', { class: 'ed-note' }, erased ? `${erased.toLocaleString()} splats brushed away.` : 'Volumes can be changed at any time. Brush and lasso remove floaters by hand.'),
                erased > 0 && h('div', { class: 'ed-actions' }, button('Bring brushed splats back', () => editor.restoreErased(item.id))),
                morphForm(item),
                footer(item.id),
            ];
        },

        eraser(item) {
            return [
                h('h3', {}, item.keepInside ? 'Crop volume' : 'Erase volume'),
                field('Shape', choice(item.shape, [['box', 'Box'], ['sphere', 'Sphere']], set(item, 'shape'))),
                check('Keep only what is inside (crop)', item.keepInside, set(item, 'keepInside')),
                ...placement(item),
                triple('Half size', item.size, size => change(() => { item.size = size.map(v => Math.max(Math.abs(v), 0.001)); })),
                h('p', { class: 'ed-note' }, 'Position is measured in the splat\'s own space, so the volume moves with it.'),
                footer(item.id),
            ];
        },

        object(item) {
            const stop = ex.doc.stops.find(s => s.objectId === item.id);
            return [
                h('h3', {}, item.kind === 'image' ? 'Picture' : 'Model'),
                field('Name', text(item.name, set(item, 'name'))),
                ...placement(item),
                triple('Scale', item.scale, set(item, 'scale')),
                field('Scale all', number(1, factor => change(() => { item.scale = item.scale.map(v => v * factor); }))),
                h('h3', {}, 'Information'),
                field('Title', text(item.title, set(item, 'title'))),
                field('Description', area(item.content, set(item, 'content'))),
                h('p', { class: 'ed-note' }, 'Visitors who click it see this text, and can turn a model around on its own.'),
                h('div', { class: 'ed-actions' },
                    stop ? button('Select its stop', () => editor.select(stop.id))
                        : button('Make a stop for it', () => editor.addStop(item.id), { title: 'Clicking it then flies the camera to the current view and locks it there' })),
                footer(item.id),
            ];
        },

        text(item) {
            return [
                h('h3', {}, 'Text'),
                field('Text', area(item.text, set(item, 'text'), 4)),
                field('Size', number(item.scale, value => change(() => { item.scale = Math.max(value, 0.01); }))),
                field('Color', h('input', { type: 'color', value: item.color || '#f1ebe1', onchange: event => set(item, 'color')(event.target.value) })),
                check('Dark backing', item.background !== 'none', on => change(() => { item.background = on ? 'rgba(14,13,12,0.78)' : 'none'; })),
                check('Always face the visitor', item.billboard, set(item, 'billboard')),
                doc.splats.length > 1 && field('Show', choice(item.showWith ?? '', [['', 'Always'], ...doc.splats.map(s => [s.id, `Only with "${s.name}"`])],
                    id => change(() => { if (id) item.showWith = id; else delete item.showWith; }))),
                ...placement(item),
                footer(item.id),
            ];
        },

        stop(item) {
            const inTour = ex.doc.tour.some(step => step.stop === item.id);
            const models = ex.doc.objects.filter(o => o.kind === 'model');
            return [
                h('h3', {}, `Stop ${ex.doc.stops.indexOf(item) + 1}`),
                field('Title', text(item.title, set(item, 'title'))),
                field('Text', area(item.body, set(item, 'body'), 7)),
                tourForm(item.id),
                h('h3', {}, 'Visitors'),
                field('When here', choice(item.lock, [['orbit', 'Visitor can turn around the subject'], ['fixed', 'Visitor can only look around a little']], set(item, 'lock'))),
                models.length > 0 && field('Object to inspect', choice(item.objectId ?? '', [['', 'None'], ...models.map(o => [o.id, o.name])],
                    value => change(() => { if (value) item.objectId = value; else delete item.objectId; }))),
                h('h3', {}, 'Marker'),
                check('Show a clickable marker', item.showMarker, set(item, 'showMarker')),
                h('div', { class: 'ed-actions' },
                    button('Place the marker…', () => editor.placeOnSurface(point => change(() => { item.marker = point.toArray(); })), { title: 'Then click a surface in the view' })),
                ex.doc.splats.filter(s => s.morph).map(splat => field(`Morph of "${splat.name}" at this stop`, choice(String(item.morph?.[splat.id] ?? ''), [
                    ['', 'Leave as it is'], ['0', `Show "${splat.name}"`], ['1', `Show "${ex.doc.splats.find(s => s.id === splat.morph.to)?.name}"`],
                ], value => change(() => {
                    item.morph ??= {};
                    if (value === '') delete item.morph[splat.id]; else item.morph[splat.id] = Number(value);
                    if (!Object.keys(item.morph).length) delete item.morph;
                })))),
                check('Part of the guided tour', inTour, on => change(doc => {
                    if (on) doc.tour.push({ id: item.id + 't', stop: item.id, seconds: 3 });
                    else doc.tour = doc.tour.filter(step => step.stop !== item.id);
                })),
                footer(item.id, false),
            ];
        },

        waypoint(item) {
            return [
                h('h3', {}, 'Waypoint'),
                h('p', { class: 'ed-note' }, 'The camera flies through this view on its way to the next stop, without pausing.'),
                tourForm(item.id),
                footer(item.id, false),
            ];
        },
    };

    return {
        render() {
            const found = findItem(ex.doc, state.selected);
            // A tour entry that points at a stop shows the stop
            const kind = found?.kind === 'waypoint' && found.item.stop ? null : found?.kind;
            fill(panel, kind ? forms[kind](found.item) : forms.exhibition());
        },
    };
}
