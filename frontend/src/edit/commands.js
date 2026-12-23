import { fill, h } from '../dom.js';

// Every action the editor has is a command: { id, group, label, keys, run, when }. The keyboard
// handler, the search box (Ctrl/Cmd+K) and the shortcut sheet (?) are all built from that one
// list, so a key shown anywhere is the key that works.
//
// keys: 'G', 'Mod+Z', 'Alt+ArrowLeft', 'Space', or a list of those. Mod is Ctrl, or Cmd on a Mac.
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const NAMES = { ' ': 'Space', Esc: 'Escape', Del: 'Delete' };

// The combination an event stands for, written the way commands write theirs
function combo(event) {
    let key = event.key;
    if (/^Key[A-Z]$/.test(event.code)) key = event.code.slice(3); // letters by position, so Shift and Caps Lock don't matter
    else if (/^Digit\d$/.test(event.code) && !event.shiftKey) key = event.code.slice(5);
    key = NAMES[key] ?? key;
    const named = key.length > 1 || /[A-Z0-9]/.test(key);
    return (event.metaKey || event.ctrlKey ? 'Mod+' : '') + (event.altKey ? 'Alt+' : '') + (event.shiftKey && named ? 'Shift+' : '') + key;
}

// How a combination is shown to people
export function keyLabel(keys) {
    const first = Array.isArray(keys) ? keys[0] : keys;
    if (!first) return '';
    return first.replace('Mod+', isMac ? '⌘' : 'Ctrl+').replace('Shift+', isMac ? '⇧' : 'Shift+').replace('Alt+', isMac ? '⌥' : 'Alt+')
        .replace('ArrowLeft', '←').replace('ArrowRight', '→').replace('Delete', 'Del').replace('Escape', 'Esc');
}

export function createCommands(ed) {
    const list = [];
    const byId = new Map();
    const overlay = h('div', { class: 'ed-overlay', hidden: true });
    document.body.append(overlay);
    overlay.addEventListener('pointerdown', event => { if (event.target === overlay) close(); });

    function close() {
        if (overlay.hidden) return false;
        overlay.hidden = true;
        fill(overlay);
        return true;
    }

    const available = command => !command.when || command.when();
    function run(command) {
        close();
        if (available(command)) command.run();
    }

    function openPalette() {
        let matches = [], cursor = 0;
        const input = h('input', { type: 'text', placeholder: 'Search commands…', 'aria-label': 'Search commands' });
        const results = h('div', { class: 'ed-palette-list' });
        const draw = () => {
            const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
            matches = list.filter(c => available(c) && words.every(w => `${c.label} ${c.group}`.toLowerCase().includes(w)));
            cursor = Math.min(cursor, Math.max(0, matches.length - 1));
            fill(results, matches.length ? matches.map((c, i) => h('div', { class: `ed-palette-row${i === cursor ? ' on' : ''}`, onclick: () => run(c) },
                h('span', { class: 'group' }, c.group), h('span', { class: 'label' }, c.label), c.keys && h('kbd', {}, keyLabel(c.keys))))
                : h('p', { class: 'ed-empty' }, 'Nothing matches.'));
            results.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
        };
        input.addEventListener('input', () => { cursor = 0; draw(); });
        input.addEventListener('keydown', event => {
            if (event.key === 'ArrowDown') { cursor = Math.min(matches.length - 1, cursor + 1); draw(); event.preventDefault(); }
            else if (event.key === 'ArrowUp') { cursor = Math.max(0, cursor - 1); draw(); event.preventDefault(); }
            else if (event.key === 'Enter' && matches[cursor]) run(matches[cursor]);
            else if (event.key === 'Escape') close();
        });
        fill(overlay, h('div', { class: 'ed-dialog ed-palette' }, input, results));
        overlay.hidden = false;
        draw();
        input.focus();
    }

    function openSheet() {
        const groups = [...new Set(list.map(c => c.group))];
        const mouse = [['Drag', 'Orbit'], ['Right-drag', 'Pan'], ['Scroll', 'Move toward the cursor'], ['Double-click', 'Focus on that surface'],
            ['W A S D · Q E', 'Walk · down, up'], ['Right-click', 'Menu for that spot'], ['Ctrl while dragging', 'Move in steps'], ['Shift while dragging a view', 'Up and down']];
        const table = (title, rows) => h('section', {}, h('h3', {}, title), rows.map(([keys, label]) => h('div', { class: 'ed-sheet-row' }, h('span', {}, label), h('kbd', {}, keys))));
        fill(overlay, h('div', { class: 'ed-dialog ed-sheet' },
            h('header', {}, h('h2', {}, 'Shortcuts'), h('button', { class: 'ed-icon', onclick: close, 'aria-label': 'Close' }, '×')),
            h('div', { class: 'ed-sheet-grid' },
                table('Mouse and walking', mouse),
                groups.map(group => table(group, list.filter(c => c.group === group && c.keys).map(c => [keyLabel(c.keys), c.label]))).filter(section => section.children.length > 1))));
        overlay.hidden = false;
    }

    return {
        list, overlay, close, openPalette, openSheet,
        add(command) { list.push(command); byId.set(command.id, command); },
        // "Move (1)": for tooltips
        hint(id) { const c = byId.get(id); return c?.keys ? `${c.label} (${keyLabel(c.keys)})` : c?.label ?? ''; },
        key(id) { return keyLabel(byId.get(id)?.keys); },
        run(id) { const c = byId.get(id); if (c) run(c); },
        // A dialog of the editor's own: other parts use the same overlay
        show(...content) { fill(overlay, ...content); overlay.hidden = false; },

        handle(event) {
            if (ed.modal.active) return; // a G or R move reads the keys itself
            const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName) || event.target?.isContentEditable;
            const pressed = combo(event);
            if (typing && pressed !== 'Escape' && !(pressed.startsWith('Mod+') && /Mod\+(K|S)$/.test(pressed))) return;
            if (typing && pressed === 'Escape') { event.target.blur(); if (!overlay.hidden) close(); return; }
            // An open dialog owns the keyboard, apart from Esc
            if (!overlay.hidden && pressed !== 'Escape') return;
            const command = list.find(c => [c.keys].flat().includes(pressed) && available(c));
            if (!command) return;
            event.preventDefault();
            command.run();
        },
    };
}
