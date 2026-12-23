// The exhibition document (version 3). It is plain JSON and the single source of truth: the
// three.js scene is built from it, the editor changes it, and a .drishya file stores it.
//
// {
//   version: 3, title, description,
//   start:   { position: [x,y,z], target: [x,y,z] } | null,
//   splats:  [{ id, name, asset, mobileAsset?, position, quaternion, scale (one number),
//               hidden?, mask?, crop?: { position, quaternion, size (half sizes) }, color?: { brightness, warmth },
//               morph?: { to: splatId, style: 'flow'|'scatter', swirl, seconds, play: 'loop'|'manual'|'stops' },
//               erasers: [{ id, shape: 'box'|'sphere', position, quaternion,
//               size: [x,y,z], keepInside }] }],
//   objects: [{ id, kind: 'model'|'image', name, asset, position, quaternion, scale: [x,y,z],
//               title, content, hidden? }],
//   texts:   [{ id, text, position, quaternion, scale, billboard, color, background, hidden?,
//               showWith?: splatId (shown only while that splat is; in a morph, while it is the shape on screen) }],
//   stops:   [{ id, title, body, marker: [x,y,z], showMarker, view: { position, target },
//               lock: 'fixed'|'orbit', objectId?, morph?: { [splatId]: 0|1 } }],
//   tour:    [{ id, stop: stopId } | { id, view: { position, target } }], each with optional
//            seconds (flight time to reach it), smooth (false: straight legs), hold (autoplay
//            pause at a stop)
// }
//
// An asset is a string: "bundle:assets/<file>" (a file the visitor added, kept in memory and
// in the exported .drishya), "./<path>" (a file beside the exhibition.json it was loaded from),
// "/data/..." (hosted with the site) or a full URL.
// Version 2 differs only in lacking the optional fields above, so it opens as it is.

export const uid = () => Math.random().toString(36).slice(2, 10);

export function newDoc(title = 'Untitled exhibition') {
    return { version: 3, title, description: '', start: null, splats: [], objects: [], texts: [], stops: [], tour: [] };
}

const vec = (v, fallback) => Array.isArray(v) ? v.slice(0, fallback.length)
    : v && typeof v === 'object' ? [v.x ?? fallback[0], v.y ?? fallback[1], v.z ?? fallback[2]]
        : fallback.slice();

// Version 1 is the .conf format the old editor wrote: { ksplats, objects, cameraPaths, camera }
export function migrateV1(conf, title) {
    const doc = newDoc(title);
    doc.start = conf.camera ? { position: vec(conf.camera.position, [0, 0, 5]), target: vec(conf.camera.target, [0, 0, 0]) } : null;
    doc.splats = (conf.ksplats ?? []).map(s => ({
        id: uid(),
        name: (s.name ?? s.path.split('/').pop()).replace(/\.(ksplat|splat|ply)$/i, ''),
        asset: s.path,
        ...(s.mobilePath ? { mobileAsset: s.mobilePath } : {}),
        position: vec(s.position, [0, 0, 0]),
        quaternion: s.rotation?.length === 4 ? s.rotation.slice() : [0, 0, 0, 1],
        scale: Array.isArray(s.scale) ? s.scale[0] : 1,
        erasers: [],
    }));
    doc.objects = (conf.objects ?? []).map(o => ({
        id: uid(),
        kind: 'model',
        name: o.name,
        asset: o.path,
        position: vec(o.transform?.position, [0, 0, 0]),
        quaternion: o.transform?.rotation?.length === 4 ? o.transform.rotation.slice() : [0, 0, 0, 1],
        scale: vec(o.transform?.scale, [1, 1, 1]),
        // Names starting with "_" were scenery (floors, walls) with no information card
        title: o.userData?.infoDisplay === false ? '' : (o.userData?.title ?? ''),
        content: o.userData?.infoDisplay === false ? '' : (o.userData?.content ?? ''),
    }));
    // Old paths stored positions only; look toward the next point along the way
    const points = (conf.cameraPaths ?? []).map(p => vec(p, [0, 0, 0]));
    doc.tour = points.map((position, i) => {
        const before = points[i - 1];
        const ahead = points[i + 1]
            ?? (before ? position.map((c, k) => 2 * c - before[k]) : [position[0], position[1], position[2] - 1]);
        return { id: uid(), view: { position, target: ahead } };
    });
    return doc;
}

// Accept anything we have ever written and fill in what is missing, so the rest of the code
// can rely on every field being there.
export function normalize(raw, title) {
    if (!raw || typeof raw !== 'object') throw new Error('Not an exhibition file');
    if (raw.version === undefined && raw.ksplats) return migrateV1(raw, title);
    if (raw.version !== 2 && raw.version !== 3) throw new Error(`This exhibition was made with a newer version (${raw.version})`);
    const doc = { ...newDoc(title), ...raw, version: 3 };
    for (const key of ['splats', 'objects', 'texts', 'stops', 'tour']) if (!Array.isArray(doc[key])) doc[key] = [];
    for (const s of doc.splats) {
        s.id ??= uid();
        s.position = vec(s.position, [0, 0, 0]);
        s.quaternion ??= [0, 0, 0, 1];
        s.scale = Number(s.scale) || 1;
        s.erasers ??= [];
        if (s.crop && !(Array.isArray(s.crop.position) && Array.isArray(s.crop.size))) delete s.crop;
        if (s.crop) s.crop.quaternion ??= [0, 0, 0, 1];
        // A morph needs its other splat
        if (s.morph && !doc.splats.some(other => other.id === s.morph.to && other !== s)) delete s.morph;
    }
    for (const o of doc.objects) {
        o.id ??= uid();
        o.kind ??= 'model';
        o.position = vec(o.position, [0, 0, 0]);
        o.quaternion ??= [0, 0, 0, 1];
        o.scale = vec(o.scale, [1, 1, 1]);
        o.title ??= '';
        o.content ??= '';
    }
    for (const t of doc.texts) {
        t.id ??= uid();
        t.position = vec(t.position, [0, 0, 0]);
        t.quaternion ??= [0, 0, 0, 1];
        t.scale = Number(t.scale) || 1;
        if (t.showWith && !doc.splats.some(s => s.id === t.showWith)) delete t.showWith;
    }
    for (const s of doc.stops) {
        s.id ??= uid();
        s.lock ??= 'orbit';
        s.showMarker ??= true;
    }
    doc.tour = doc.tour.filter(step => step.view || doc.stops.some(s => s.id === step.stop));
    for (const step of doc.tour) {
        step.id ??= uid();
        for (const key of ['seconds', 'hold']) if (!(Number(step[key]) > 0)) delete step[key];
    }
    return doc;
}

// Every placed thing has an id that is unique in the document. Returns what it is and where it
// lives, e.g. { kind: 'eraser', item, list, parent }.
export function findItem(doc, id) {
    if (!id) return null;
    for (const kind of ['splats', 'objects', 'texts', 'stops', 'tour']) {
        const item = doc[kind].find(x => x.id === id);
        if (item) return { kind: { splats: 'splat', objects: 'object', texts: 'text', stops: 'stop', tour: 'waypoint' }[kind], item, list: doc[kind] };
    }
    for (const splat of doc.splats) {
        const item = splat.erasers.find(x => x.id === id);
        if (item) return { kind: 'eraser', item, list: splat.erasers, parent: splat };
    }
    return null;
}

// Every asset string the document refers to (used to decide what goes into a .drishya)
export function assetRefs(doc) {
    const refs = new Set();
    for (const s of doc.splats) { refs.add(s.asset); if (s.mobileAsset) refs.add(s.mobileAsset); if (s.mask) refs.add(s.mask); }
    for (const o of doc.objects) { refs.add(o.asset); for (const extra of o.files ?? []) refs.add(extra); }
    return refs;
}
