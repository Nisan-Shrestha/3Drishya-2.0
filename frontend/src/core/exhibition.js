import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createMorph, MAX_MORPH_SPLATS } from './morph.js';
import { applyEraser, applyMask, createEraser, loadSplatMesh, removeEraser, splatCount } from './splats.js';

// Turns the exhibition document into three.js objects and keeps the two in step. Every item
// in the document has one "node" in the scene, found by the item's id.
export function createExhibition(stage, assets) {
    const { scene } = stage;
    const nodes = new Map(); // item id -> Object3D
    // Splat meshes taken out of the scene. Kept so undoing a delete doesn't reload 50 MB.
    const retired = new Map();
    const masks = new Map(); // splat id -> Uint8Array bitset of brushed-away splats
    // Running morphs, by the id of the splat that morphs. Each is createMorph()'s object plus
    // its timeline: target (0, 1 or null), and for looping ones a phase and its clock.
    const morphs = new Map();

    const ex = {
        doc: null, nodes, masks, morphs, assets,
        editMode: false,
        showCrop: null, // id of the splat whose crop box is being edited (its outline shows)
        cropId: id => `${id}:crop`,
        onProgress: null, // (text) => void, while files load

        splatMeshes: () => ex.doc ? ex.doc.splats.map(s => nodes.get(s.id)).filter(Boolean) : [],
        objectNodes: () => ex.doc ? ex.doc.objects.map(o => nodes.get(o.id)).filter(Boolean) : [],
        textNodes: () => ex.doc ? ex.doc.texts.map(t => nodes.get(t.id)).filter(Boolean) : [],
        markerNodes: () => ex.doc ? ex.doc.stops.map(s => nodes.get(s.id)).filter(Boolean) : [],
        eraserNodes: () => ex.doc ? ex.doc.splats.flatMap(s => s.erasers.map(e => nodes.get(e.id))).filter(Boolean) : [],

        // Which item a raycast hit belongs to
        idOf(object) {
            for (let o = object; o; o = o.parent) if (o.userData.id) return o.userData.id;
            return null;
        },

        async load(doc) {
            ex.clear();
            ex.doc = doc;
            return ex.sync();
        },

        clear() {
            for (const id of [...nodes.keys()]) drop(id, false);
            for (const morph of morphs.values()) morph.dispose();
            morphs.clear();
            for (const mesh of retired.values()) mesh.dispose();
            retired.clear();
            masks.clear();
            ex.doc = null;
        },

        // Make the scene match the document: create what is new, remove what is gone, and
        // apply every property. Cheap when nothing needs loading, so it runs after every edit.
        async sync() {
            const doc = ex.doc;
            const wanted = new Set();
            const loading = [];

            for (const item of doc.splats) {
                wanted.add(item.id);
                for (const eraser of item.erasers) wanted.add(eraser.id);
                if (item.crop) wanted.add(cropId(item.id));
                if (nodes.has(item.id)) applySplat(item);
                else loading.push(addSplat(item));
            }
            for (const item of doc.objects) {
                wanted.add(item.id);
                if (nodes.has(item.id)) applyTransform(nodes.get(item.id), item);
                else loading.push(addObject(item));
            }
            for (const item of doc.texts) {
                wanted.add(item.id);
                if (!nodes.has(item.id)) register(item.id, 'text', new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide })));
                applyText(nodes.get(item.id), item);
            }
            doc.stops.forEach((item, index) => {
                wanted.add(item.id);
                if (!nodes.has(item.id)) register(item.id, 'stop', makeMarker());
                applyMarker(nodes.get(item.id), item, index);
            });

            for (const id of [...nodes.keys()]) if (!wanted.has(id)) drop(id, true);
            // One failed file must not stop the rest of the exhibition from showing
            const results = await Promise.allSettled(loading);
            if (ex.doc === doc) syncMorphs();
            ex.onProgress?.('');
            const failed = results.filter(r => r.status === 'rejected').map(r => r.reason);
            for (const error of failed) console.error(error);
            return failed;
        },

        // Copy a node's transform back into its item (after the gizmo moved it)
        read(id) {
            const node = nodes.get(id), found = node && find(id);
            if (!found) return;
            const { kind, item } = found;
            if (kind === 'stop') { item.marker = node.position.toArray(); return; }
            item.position = node.position.toArray();
            item.quaternion = node.quaternion.toArray();
            if (kind === 'splat') item.scale = node.scale.x;
            else if (kind === 'text') item.scale = Math.abs(node.scale.y) / node.userData.lines / LINE_HEIGHT;
            else if (kind === 'eraser') item.size = node.scale.toArray().map(Math.abs);
            else if (kind === 'object') item.scale = node.scale.toArray();
        },

        // Send morphs to one of their two shapes: { [splat id]: 0 | 1 }
        morphTo(targets) {
            for (const [id, target] of Object.entries(targets ?? {})) {
                const morph = morphs.get(id);
                if (morph) { morph.target = target; morph.phase = target ? 2 : 0; morph.clock = 0; }
            }
        },

        // Advance the morph timelines. Visitors get loops and glides; in the editor a morph
        // stays where its preview slider put it.
        advanceMorphs(dt) {
            for (const [id, morph] of morphs) {
                const settings = ex.doc.splats.find(s => s.id === id)?.morph;
                if (!settings) continue;
                const speed = dt / Math.max(settings.seconds || 5, 0.2);
                if (morph.target !== null && morph.target !== undefined) {
                    const gap = morph.target - morph.progress;
                    morph.progress = Math.abs(gap) <= speed ? morph.target : morph.progress + Math.sign(gap) * speed;
                    if (morph.progress === morph.target) morph.target = null;
                } else if (!ex.editMode && settings.play === 'loop') {
                    // Phases: 0 hold first, 1 morph forward, 2 hold second, 3 morph back
                    morph.clock += dt;
                    if (morph.phase % 2 === 0) { if (morph.clock > 2) { morph.phase = (morph.phase + 1) % 4; morph.clock = 0; } }
                    else {
                        morph.progress = Math.min(1, Math.max(0, morph.progress + (morph.phase === 1 ? speed : -speed)));
                        if (morph.progress === (morph.phase === 1 ? 1 : 0)) { morph.phase = (morph.phase + 1) % 4; morph.clock = 0; }
                    }
                }
                morph.swirl = settings.swirl ?? 1;
                morph.update();
            }
        },

        // Text panels that always face the visitor
        faceCamera(camera) {
            for (const item of ex.doc?.texts ?? []) {
                const node = nodes.get(item.id);
                if (!node) continue;
                if (item.billboard) node.quaternion.copy(camera.quaternion);
                // A text tied to a splat shows only while that splat does. In a morph that means
                // while its shape is the one on screen, fading as the splats leave or arrive.
                let share = 1;
                const splat = item.showWith && ex.doc.splats.find(s => s.id === item.showWith);
                if (splat) {
                    const source = splat.morph && morphs.has(splat.id) ? splat : ex.doc.splats.find(s => s.morph?.to === splat.id && morphs.has(s.id));
                    if (source) share = source === splat ? 1 - morphs.get(source.id).progress : morphs.get(source.id).progress;
                    share = splat.hidden || source?.hidden ? 0 : Math.min(1, Math.max(0, (share - 0.7) / 0.25));
                    if (ex.editMode) share = Math.max(share, 0.3); // still there to click on
                }
                node.material.opacity = share;
                node.visible = !item.hidden && share > 0.01;
            }
        },
    };

    const cropId = id => `${id}:crop`;
    function find(id) {
        const doc = ex.doc;
        for (const [kind, list] of [['splat', doc.splats], ['object', doc.objects], ['text', doc.texts], ['stop', doc.stops]]) {
            const item = list.find(x => x.id === id);
            if (item) return { kind, item };
        }
        for (const splat of doc.splats) {
            const item = splat.erasers.find(x => x.id === id);
            if (item) return { kind: 'eraser', item, parent: splat };
        }
        return null;
    }

    // Start, restart or stop morphs so they match the document. Needs both meshes loaded.
    function syncMorphs() {
        const doc = ex.doc, wanted = new Set();
        for (const item of doc.splats) {
            const settings = item.morph;
            const target = settings && doc.splats.find(s => s.id === settings.to);
            const from = nodes.get(item.id), to = target && nodes.get(target.id);
            if (!from?.packedSplats?.packedArray || !to?.packedSplats?.packedArray || Math.max(splatCount(from), splatCount(to)) > MAX_MORPH_SPLATS) continue;
            wanted.add(item.id);
            let morph = morphs.get(item.id);
            if (!morph || morph.from !== from || morph.to !== to || morph.style !== settings.style) {
                const progress = morph?.progress ?? 0;
                morph?.dispose();
                morph = Object.assign(createMorph(from, to, settings.style), { progress, target: null, phase: 0, clock: 0 });
                morphs.set(item.id, morph);
            }
            // Only the driver draws; it shows both shapes. Hiding either splat hides the morph.
            morph.driver.visible = !item.hidden && !target.hidden;
            morph.other.visible = false;
        }
        for (const [id, morph] of morphs) {
            if (wanted.has(id)) continue;
            morph.dispose();
            morphs.delete(id);
            // Both splats are ordinary splats again
            for (const mesh of [morph.from, morph.to]) {
                const item = doc.splats.find(s => s.id === mesh.userData.id);
                if (item) mesh.visible = !item.hidden;
            }
        }
    }

    function register(id, kind, node, parent = scene) {
        node.userData.id = id;
        node.userData.kind = kind;
        nodes.set(id, node);
        if (parent && !node.parent) parent.add(node);
        return node;
    }

    function drop(id, keepSplat) {
        const node = nodes.get(id);
        nodes.delete(id);
        if (!node) return;
        if (node.userData.kind === 'eraser') return removeEraser(node);
        node.removeFromParent();
        if (node.userData.kind === 'splat') {
            // Its erasers go with it; sync() re-creates them if the splat comes back
            for (const [otherId, other] of nodes) if (other.userData.kind === 'eraser' && other.userData.splatId === id) { nodes.delete(otherId); removeEraser(other); }
            if (keepSplat) retired.set(id, node); else node.dispose();
        }
    }

    // ---- Splats ----
    async function addSplat(item) {
        let mesh = retired.get(item.id);
        if (mesh) {
            retired.delete(item.id);
        } else {
            const ref = assets.splatRef(item);
            ex.onProgress?.(`Loading ${item.name}…`);
            mesh = await loadSplatMesh(assets, ref, event => {
                if (event.lengthComputable) ex.onProgress?.(`Loading ${item.name}… ${Math.round(100 * event.loaded / event.total)}%`);
            });
            // The mask indexes the splats of the full file; a phone's lighter copy has others
            if (item.mask && ref === item.asset) {
                try {
                    const bits = new Uint8Array(await assets.bytes(item.mask));
                    if (bits.length === Math.ceil(splatCount(mesh) / 8)) masks.set(item.id, bits);
                } catch (error) { console.warn(`Couldn't read the erased-splat mask of ${item.name}`, error); }
            }
        }
        // The item may have been deleted while its file was loading
        if (!ex.doc.splats.includes(item)) { retired.set(item.id, mesh); return; }
        register(item.id, 'splat', mesh);
        if (masks.has(item.id)) applyMask(mesh, masks.get(item.id));
        applySplat(item);
    }

    function applySplat(item) {
        const mesh = nodes.get(item.id);
        mesh.position.fromArray(item.position);
        mesh.quaternion.fromArray(item.quaternion);
        mesh.scale.setScalar(item.scale); // Spark supports uniform scale only
        // The hidden half of a running morph stays hidden; syncMorphs() decides the rest
        mesh.visible = !item.hidden && ![...morphs.values()].some(morph => morph.other === mesh);
        for (const eraser of item.erasers) {
            let sdf = nodes.get(eraser.id);
            if (!sdf) {
                sdf = register(eraser.id, 'eraser', createEraser(mesh), null);
                sdf.userData.splatId = item.id;
            }
            applyEraser(sdf, eraser, ex.editMode);
        }
        // The crop box: the same mechanism as an erase volume, keeping what is inside
        if (item.crop) {
            let sdf = nodes.get(cropId(item.id));
            if (!sdf) {
                sdf = register(cropId(item.id), 'eraser', createEraser(mesh), null);
                sdf.userData.splatId = item.id;
            }
            applyEraser(sdf, { shape: 'box', ...item.crop, keepInside: true, hidden: item.crop.off }, ex.editMode && ex.showCrop === item.id);
        }
        // Brightness and warmth: a tint multiplied into every splat's color
        const { brightness = 1, warmth = 0 } = item.color ?? {};
        mesh.recolor.setRGB(brightness * (1 + 0.18 * warmth), brightness, brightness * (1 - 0.18 * warmth));
    }

    // ---- Models and images ----
    function applyTransform(node, item) {
        node.position.fromArray(item.position);
        node.quaternion.fromArray(item.quaternion);
        node.scale.fromArray(item.scale);
        node.visible = !item.hidden;
    }

    async function addObject(item) {
        ex.onProgress?.(`Loading ${item.name}…`);
        let node;
        if (item.kind === 'image') {
            const texture = await new THREE.TextureLoader().loadAsync(assets.url(item.asset));
            texture.colorSpace = THREE.SRGBColorSpace;
            // One unit tall; the item's scale sizes it from there
            const aspect = texture.image.width / texture.image.height;
            node = new THREE.Mesh(new THREE.PlaneGeometry(aspect, 1), new THREE.MeshBasicMaterial({ map: texture, side: THREE.DoubleSide, transparent: true }));
        } else {
            // A .gltf may point at separate .bin and texture files; find them among the item's files
            const manager = new THREE.LoadingManager();
            const siblings = new Map((item.files ?? []).map(ref => [ref.split('/').pop().replace(/^[a-z0-9]+-/, ''), ref]));
            manager.setURLModifier(url => {
                const name = decodeURIComponent(url.split('/').pop()).replace(/[^\w.\-]+/g, '_');
                return siblings.has(name) ? assets.url(siblings.get(name)) : url;
            });
            const gltf = await new GLTFLoader(manager).loadAsync(assets.url(item.asset));
            node = gltf.scene;
        }
        if (!ex.doc.objects.includes(item)) return;
        register(item.id, 'object', node);
        applyTransform(node, item);
    }

    // ---- Text panels ----
    const LINE_HEIGHT = 0.22; // world units per line of text at scale 1
    function applyText(node, item) {
        const signature = JSON.stringify([item.text, item.color, item.background]);
        if (node.userData.signature !== signature) {
            const { canvas, lines } = drawText(item.text || 'Text', item.color || '#f1ebe1', item.background ?? 'rgba(14,13,12,0.78)');
            node.material.map?.dispose();
            node.material.map = new THREE.CanvasTexture(canvas);
            node.material.map.colorSpace = THREE.SRGBColorSpace;
            node.material.needsUpdate = true;
            node.userData.signature = signature;
            node.userData.lines = lines;
            node.userData.aspect = canvas.width / canvas.height;
        }
        const height = node.userData.lines * LINE_HEIGHT * item.scale;
        node.position.fromArray(item.position);
        if (!item.billboard) node.quaternion.fromArray(item.quaternion);
        node.scale.set(height * node.userData.aspect, height, 1);
        node.visible = !item.hidden;
    }

    function drawText(text, color, background) {
        const size = 64, pad = 28, lineHeight = size * 1.3;
        const font = `600 ${size}px 'Hanken Grotesk', system-ui, sans-serif`;
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d');
        context.font = font;
        const lines = text.split('\n');
        canvas.width = Math.min(4096, Math.ceil(Math.max(...lines.map(l => context.measureText(l).width)) + pad * 2));
        canvas.height = Math.ceil(lines.length * lineHeight + pad * 2);
        if (background && background !== 'none') {
            context.fillStyle = background;
            context.beginPath();
            context.roundRect(0, 0, canvas.width, canvas.height, 24);
            context.fill();
        }
        context.font = font;
        context.fillStyle = color;
        context.textBaseline = 'middle';
        lines.forEach((line, i) => context.fillText(line, pad, pad + lineHeight * (i + 0.5)));
        // Padding counts as extra height, so a line of text keeps its size whatever the line count
        return { canvas, lines: canvas.height / lineHeight };
    }

    // ---- Stop markers ----
    function makeMarker() {
        const material = new THREE.SpriteMaterial({ depthTest: false, transparent: true, sizeAttenuation: false });
        const sprite = new THREE.Sprite(material);
        sprite.renderOrder = 30; // on top of the splats, so a hotspot is never buried
        sprite.scale.setScalar(0.055);
        return sprite;
    }

    function applyMarker(sprite, item, index) {
        const label = String(index + 1);
        if (sprite.userData.label !== label) {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 96;
            const c = canvas.getContext('2d');
            c.beginPath(); c.arc(48, 48, 40, 0, Math.PI * 2);
            c.fillStyle = '#d9ad55'; c.fill();
            c.lineWidth = 6; c.strokeStyle = '#1a1408'; c.stroke();
            c.fillStyle = '#1a1408';
            c.font = '700 44px system-ui, sans-serif';
            c.textAlign = 'center'; c.textBaseline = 'middle';
            c.fillText(label, 48, 51);
            sprite.material.map?.dispose();
            sprite.material.map = new THREE.CanvasTexture(canvas);
            sprite.material.map.colorSpace = THREE.SRGBColorSpace;
            sprite.material.needsUpdate = true;
            sprite.userData.label = label;
        }
        sprite.position.fromArray(item.marker ?? item.view.target);
        // Visitors only see markers that are switched on; the editor always shows them
        sprite.visible = ex.editMode || item.showMarker !== false;
    }

    return ex;
}
