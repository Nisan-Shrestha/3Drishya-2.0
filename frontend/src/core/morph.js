import * as THREE from 'three';
import { dyno } from '@sparkjsdev/spark';
import { splatCenters, splatCount } from './splats.js';

// Morphing one splat into another: every gaussian of the first flows to a partner in the
// second, changing position, size, orientation, colour and opacity on the way, with a swirl
// and a staggered start (bottom first) so it reads as a flow rather than a cross-fade.
//
// It runs on the GPU as a Spark "object modifier" on the bigger of the two meshes (the
// driver), which reads its partners from the other mesh's splat texture. The other mesh is
// hidden. All the CPU does is pair the splats up once.

const PAIR_TEXTURE_WIDTH = 4096;
const WINDOW = 0.45; // the fraction of the morph each single splat is in motion for

const GLSL_HELPERS = dyno.unindent(`
  float morphHash(int i, int salt) {
    uint x = uint(i) * 747796405u + uint(salt) * 2891336453u + 1u;
    x ^= x >> 16u; x *= 2246822519u; x ^= x >> 13u; x *= 3266489917u; x ^= x >> 16u;
    return float(x >> 8u) / 16777216.0;
  }
  vec3 morphRotate(vec4 q, vec3 v) {
    return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v);
  }
  vec4 morphQuatMul(vec4 a, vec4 b) {
    return vec4(a.w * b.xyz + b.w * a.xyz + cross(a.xyz, b.xyz), a.w * b.w - dot(a.xyz, b.xyz));
  }
`);

// A spatial ordering of a mesh's splats: by height slice, then distance from the vertical
// axis, then angle around it. Pairing the k-th of one ordering with the k-th of the other
// sends each part of one shape to the matching part of the other.
// Coordinates are taken in the mesh's own orientation and normalized by where the bulk of
// the splats are, so two captures of different size and position still line up.
function spatialOrder(mesh) {
    const centers = splatCenters(mesh), count = splatCount(mesh);
    const m = new THREE.Matrix4().makeRotationFromQuaternion(mesh.quaternion).elements;
    const coordinate = (i, row) => m[row] * centers[i * 3] + m[row + 4] * centers[i * 3 + 1] + m[row + 8] * centers[i * 3 + 2];

    // Bounds from a sample, ignoring the outer 2% (floaters)
    const step = Math.max(1, Math.floor(count / 20000));
    const sample = [[], [], []];
    for (let i = 0; i < count; i += step) for (let axis = 0; axis < 3; axis++) sample[axis].push(coordinate(i, axis));
    const bound = (values, t) => values.sort((a, b) => a - b)[Math.floor(t * (values.length - 1))];
    const low = sample.map(values => bound(values, 0.02)), high = sample.map(values => bound(values, 0.98));
    const middle = low.map((value, axis) => (value + high[axis]) / 2);
    const maxRadius = Math.hypot(high[0] - low[0], high[2] - low[2]) / 2 || 1;
    const height = (high[1] - low[1]) || 1;

    // One sortable number per splat: 6 bits of height, 3 of radius, 11 of angle, then its index
    const keys = new Float64Array(count);
    const clamp01 = value => Math.min(Math.max(value, 0), 0.999999);
    for (let i = 0; i < count; i++) {
        const x = coordinate(i, 0) - middle[0], z = coordinate(i, 2) - middle[2];
        const slice = Math.floor(clamp01((coordinate(i, 1) - low[1]) / height) * 48);
        const shell = Math.floor(clamp01(Math.hypot(x, z) / maxRadius) * 6);
        const angle = Math.floor(clamp01(Math.atan2(z, x) / (2 * Math.PI) + 0.5) * 2048);
        keys[i] = ((slice * 8 + shell) * 2048 + angle) * 8388608 + i;
    }
    keys.sort();
    const order = new Uint32Array(count);
    for (let k = 0; k < count; k++) order[k] = keys[k] % 8388608;
    return { order, low, high };
}

export const MAX_MORPH_SPLATS = 8388608; // the index has to fit in the sort key above

// `from` and `to` are loaded SplatMeshes. style: 'flow' pairs matching parts of the two
// shapes; 'scatter' pairs at random, so everything crosses everything.
export function createMorph(from, to, style) {
    const fromIsDriver = splatCount(from) >= splatCount(to);
    const driver = fromIsDriver ? from : to, other = fromIsDriver ? to : from;
    const driverCount = splatCount(driver), otherCount = splatCount(other);

    const a = spatialOrder(driver), b = spatialOrder(other);
    if (style === 'scatter') {
        // A fixed shuffle, so the same exhibition morphs the same way every time
        let seed = 11;
        const random = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
        for (let i = otherCount - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); const swap = b.order[i]; b.order[i] = b.order[j]; b.order[j] = swap; }
    }

    // For each driver splat: its partner's index, and (top bit) whether it is the first to
    // claim that partner. The driver has more splats, so partners are shared; the extra ones
    // fade out as they arrive, or several would stack up on one spot.
    const rows = Math.ceil(driverCount / PAIR_TEXTURE_WIDTH);
    const pairs = new Uint32Array(PAIR_TEXTURE_WIDTH * rows);
    let previous = -1;
    for (let k = 0; k < driverCount; k++) {
        const partner = Math.floor(k * otherCount / driverCount);
        pairs[a.order[k]] = (b.order[partner] | (partner !== previous ? 0x80000000 : 0)) >>> 0;
        previous = partner;
    }
    const pairTexture = new THREE.DataTexture(pairs, PAIR_TEXTURE_WIDTH, rows, THREE.RedIntegerFormat, THREE.UnsignedIntType);
    pairTexture.internalFormat = 'R32UI';
    pairTexture.needsUpdate = true;

    // Uniforms. Everything is in the driver's own coordinates.
    const uPairs = dyno.dynoUsampler2D(pairTexture);
    const uOther = other.packedSplats.dyno;
    const uProgress = dyno.dynoFloat(0); // 0 = the driver's shape, 1 = the other's
    const uSwirl = dyno.dynoFloat(1);
    const uUp = dyno.dynoVec3(new THREE.Vector3(0, 1, 0)); // world "up", for the stagger and the swirl axis
    const uRange = dyno.dynoVec3(new THREE.Vector3()); // lowest height, 1 / height span, typical size
    const uPivot = dyno.dynoVec3(new THREE.Vector3()); // the middle of the driver's shape
    const uPivotOther = dyno.dynoVec3(new THREE.Vector3()); // and of the other's; the swirl axis travels between them
    const uTranslate = dyno.dynoVec3(new THREE.Vector3()); // other -> driver coordinates
    const uRotate = dyno.dynoVec4(new THREE.Quaternion());
    const uScale = dyno.dynoFloat(1);

    const modifier = dyno.dynoBlock({ gsplat: dyno.Gsplat }, { gsplat: dyno.Gsplat }, ({ gsplat }) => {
        const lookup = dyno.dyno({
            inTypes: { gsplat: dyno.Gsplat, pairs: 'usampler2D' },
            outTypes: { partner: 'int', first: 'float' },
            inputs: { gsplat, pairs: uPairs },
            globals: () => [dyno.defineGsplat],
            statements: ({ inputs, outputs }) => dyno.unindentLines(`
                uint morphPair = texelFetch(${inputs.pairs}, ivec2(${inputs.gsplat}.index % ${PAIR_TEXTURE_WIDTH}, ${inputs.gsplat}.index / ${PAIR_TEXTURE_WIDTH}), 0).r;
                ${outputs.partner} = int(morphPair & 0x7FFFFFFFu);
                ${outputs.first} = float(morphPair >> 31u);
            `),
        });
        const partner = dyno.readPackedSplat(uOther, lookup.outputs.partner);
        const mixed = dyno.dyno({
            inTypes: { a: dyno.Gsplat, b: dyno.Gsplat, first: 'float', progress: 'float', swirl: 'float', up: 'vec3', range: 'vec3', pivot: 'vec3', pivotOther: 'vec3', translate: 'vec3', rotate: 'vec4', scale: 'float' },
            outTypes: { gsplat: dyno.Gsplat },
            inputs: { a: gsplat, b: partner, first: lookup.outputs.first, progress: uProgress, swirl: uSwirl, up: uUp, range: uRange, pivot: uPivot, pivotOther: uPivotOther, translate: uTranslate, rotate: uRotate, scale: uScale },
            globals: () => [dyno.defineGsplat, GLSL_HELPERS],
            statements: ({ inputs: i, outputs }) => dyno.unindentLines(`
                {
                  Gsplat a = ${i.a};
                  Gsplat b = ${i.b};
                  ${outputs.gsplat} = a;
                  if (${i.progress} > 0.0) {
                    // The partner, brought into the driver's coordinates
                    vec3 bCenter = ${i.translate} + ${i.scale} * morphRotate(${i.rotate}, b.center);
                    vec3 bScales = b.scales * ${i.scale};
                    vec4 bQuat = morphQuatMul(${i.rotate}, b.quaternion);
                    float bOpacity = b.rgba.a * ${i.first};

                    // Lower splats leave first; a little randomness keeps it from looking like a wipe
                    float height = clamp((dot(a.center, ${i.up}) - ${i.range}.x) * ${i.range}.y, 0.0, 1.0);
                    float delay = 0.78 * height + 0.22 * morphHash(a.index, 1);
                    float t = clamp((${i.progress} - delay * ${1 - WINDOW}) / ${WINDOW}, 0.0, 1.0);
                    float e = t < 0.5 ? 4.0 * t * t * t : 1.0 - pow(-2.0 * t + 2.0, 3.0) / 2.0;
                    float bump = sin(3.14159265 * e); // 0 at both ends, 1 in mid-flight

                    vec3 center = mix(a.center, bCenter, e);
                    if (bump > 0.0) {
                      // Mid-flight: turn around the vertical axis, drift outward and lift a little
                      float size = ${i.range}.z * ${i.swirl};
                      float angle = bump * ${i.swirl} * (1.1 + 1.7 * morphHash(a.index, 2));
                      vec3 pivot = mix(${i.pivot}, ${i.pivotOther}, e);
                      vec3 arm = center - pivot;
                      vec3 along = dot(arm, ${i.up}) * ${i.up};
                      vec3 across = arm - along;
                      center = pivot + along + across * cos(angle) + cross(${i.up}, across) * sin(angle);
                      float z = morphHash(a.index, 3) * 2.0 - 1.0, turn = morphHash(a.index, 4) * 6.2831853;
                      vec3 drift = vec3(sqrt(1.0 - z * z) * cos(turn), z, sqrt(1.0 - z * z) * sin(turn)) * (0.35 + 0.9 * morphHash(a.index, 5));
                      center += (drift * 0.12 + ${i.up} * 0.06 * morphHash(a.index, 6)) * bump * size;
                    }
                    if (dot(a.quaternion, bQuat) < 0.0) bQuat = -bQuat;

                    ${outputs.gsplat}.center = center;
                    ${outputs.gsplat}.scales = exp(mix(log(max(a.scales, vec3(1e-7))), log(max(bScales, vec3(1e-7))), e)) * (1.0 - 0.5 * bump);
                    ${outputs.gsplat}.quaternion = normalize(mix(a.quaternion, bQuat, e));
                    ${outputs.gsplat}.rgba = vec4(mix(a.rgba.rgb, b.rgba.rgb, e), mix(a.rgba.a, bOpacity, e) * (1.0 - 0.15 * bump));
                  }
                }
            `),
        });
        return { gsplat: mixed.outputs.gsplat };
    });

    const previousModifiers = driver.objectModifiers;
    driver.objectModifiers = [modifier];
    driver.updateGenerator();

    const relative = new THREE.Matrix4(), translate = new THREE.Vector3(), rotate = new THREE.Quaternion(), scale = new THREE.Vector3();
    const up = new THREE.Vector3(), inverse = new THREE.Quaternion();
    let lastSignature = '';

    const morph = {
        from, to, driver, other, style,
        progress: 0, // 0 = `from`, 1 = `to`
        swirl: 1,

        // Push the current state to the GPU; called every frame, cheap when nothing changed
        update() {
            driver.updateMatrixWorld();
            other.updateMatrixWorld();
            relative.copy(driver.matrixWorld).invert().multiply(other.matrixWorld).decompose(translate, rotate, scale);
            inverse.copy(driver.quaternion).invert();
            up.set(0, 1, 0).applyQuaternion(inverse);

            const p = fromIsDriver ? morph.progress : 1 - morph.progress;
            const signature = `${p}|${morph.swirl}|${translate.toArray()}|${rotate.toArray()}|${scale.x}|${up.toArray()}`;
            if (signature === lastSignature) return;
            lastSignature = signature;

            uProgress.value = p;
            uSwirl.value = morph.swirl;
            uUp.value.copy(up);
            uTranslate.value.copy(translate);
            uRotate.value.copy(rotate);
            uScale.value = scale.x;
            // spatialOrder() measured the driver in its own orientation, where "up" is +Y:
            // the lowest height, the height span, and the middle of the bulk
            const middle = new THREE.Vector3((a.low[0] + a.high[0]) / 2, (a.low[1] + a.high[1]) / 2, (a.low[2] + a.high[2]) / 2).applyQuaternion(inverse);
            uRange.value.set(a.low[1], 1 / ((a.high[1] - a.low[1]) || 1), Math.max(a.high[0] - a.low[0], a.high[1] - a.low[1], a.high[2] - a.low[2]));
            uPivot.value.copy(middle);
            uPivotOther.value.set((b.low[0] + b.high[0]) / 2, (b.low[1] + b.high[1]) / 2, (b.low[2] + b.high[2]) / 2)
                .applyQuaternion(inverse.copy(other.quaternion).invert()).applyMatrix4(relative);
            driver.updateVersion();
        },

        dispose() {
            driver.objectModifiers = previousModifiers;
            driver.updateGenerator();
            driver.updateVersion();
            pairTexture.dispose();
        },
    };
    return morph;
}
