// Undo and redo. Each entry knows how to undo and redo itself; most are a pair of document
// snapshots, brush strokes are a list of splat indices.
export function createHistory(onChange) {
    const done = [], undone = [];
    let busy = false;
    async function step(from, to, action) {
        if (busy || !from.length) return;
        busy = true;
        const entry = from.pop();
        try { await entry[action](); } finally { busy = false; }
        to.push(entry);
        onChange?.();
    }
    return {
        push(entry) {
            done.push(entry);
            if (done.length > 100) done.shift();
            undone.length = 0;
            onChange?.();
        },
        undo: () => step(done, undone, 'undo'),
        redo: () => step(undone, done, 'redo'),
        get canUndo() { return done.length > 0; },
        get canRedo() { return undone.length > 0; },
        clear() { done.length = undone.length = 0; onChange?.(); },
    };
}
