// Tiny DOM builder: h('button', { class: 'x', onclick: fn }, 'Label', childNode)
export function h(tag, props, ...children) {
    const element = document.createElement(tag);
    for (const [key, value] of Object.entries(props ?? {})) {
        if (value === undefined || value === null || value === false) continue;
        if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
        else if (key === 'class') element.className = value;
        else if (key === 'dataset') Object.assign(element.dataset, value);
        else if (key in element && key !== 'list') element[key] = value;
        else element.setAttribute(key, value === true ? '' : value);
    }
    element.append(...clean(children));
    return element;
}

// Children may be nested arrays and may contain false/null (from `condition && node`)
const clean = children => children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false);

// Replace everything inside an element
export function fill(element, ...children) {
    element.replaceChildren(...clean(children));
}

export const $ = id => document.getElementById(id);

// Save a Blob to the visitor's disk
export function download(blob, name) {
    const link = h('a', { href: URL.createObjectURL(blob), download: name });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

// Ask for files with the system picker
export function pickFiles({ multiple = false } = {}) {
    return new Promise(resolve => {
        // No accept= filter: iOS greys out unknown extensions like .ksplat; types are checked in JS
        const input = h('input', { type: 'file', multiple });
        input.addEventListener('change', () => resolve([...input.files]));
        input.addEventListener('cancel', () => resolve([]));
        input.click();
    });
}
