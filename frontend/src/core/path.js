import * as THREE from 'three';

// The camera's route through a list of saved views ({ position, target }). It curves through
// each view unless that view is marked not smooth, in which case the legs on both sides of it
// are straight. Used by tour flights and by the editor to draw and scrub the route.
export function createPath(views, smooth = []) {
    const positions = views.map(view => new THREE.Vector3().fromArray(view.position));
    const targets = views.map(view => new THREE.Vector3().fromArray(view.target));
    const curve = points => {
        if (points.length < 2) return null;
        const c = new THREE.CatmullRomCurve3(points);
        c.curveType = 'centripetal'; // no overshoot between unevenly spaced points
        return c;
    };
    const positionCurve = curve(positions), targetCurve = curve(targets);
    const legs = Math.max(0, views.length - 1);
    return {
        legs,
        straight: leg => smooth[leg] === false || smooth[leg + 1] === false,
        // Leg `leg` runs from view `leg` to the next; t is 0..1 along it
        at(leg, t, position, target) {
            if (!legs) { position.copy(positions[0]); target?.copy(targets[0]); return; }
            if (this.straight(leg)) {
                position.lerpVectors(positions[leg], positions[leg + 1], t);
                target?.lerpVectors(targets[leg], targets[leg + 1], t);
            } else {
                const u = (leg + t) / legs;
                positionCurve.getPoint(u, position);
                if (target) targetCurve.getPoint(u, target);
            }
        },
    };
}
