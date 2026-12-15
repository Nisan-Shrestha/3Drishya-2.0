import * as THREE from 'three';

// Draws the tour in the scene while editing: a line along the camera's route and a small
// pointer at every saved view, showing which way the camera looks.
export function createTourHelpers(app) {
    const { stage, ex } = app;
    const group = new THREE.Group();
    group.visible = false;
    stage.scene.add(group);
    const lineMaterial = new THREE.LineBasicMaterial({ color: 0xd9ad55, transparent: true, opacity: 0.8, depthTest: false });
    const stopMaterial = new THREE.MeshBasicMaterial({ color: 0xd9ad55, depthTest: false, transparent: true, opacity: 0.9 });
    const waypointMaterial = new THREE.MeshBasicMaterial({ color: 0xf1ebe1, depthTest: false, transparent: true, opacity: 0.7 });
    // A cone pointing down -Z once lookAt() aims it
    const pointer = new THREE.ConeGeometry(0.5, 1.4, 4).rotateX(-Math.PI / 2);

    function update() {
        for (const child of [...group.children]) { group.remove(child); if (child.isLine) child.geometry.dispose(); }
        const doc = ex.doc;
        if (!doc) return;
        const views = doc.tour.map(step => step.view ? { view: step.view, stop: false } : { view: doc.stops.find(s => s.id === step.stop)?.view, stop: true }).filter(v => v.view);
        // Stops outside the tour still get a pointer
        for (const stop of doc.stops) if (!doc.tour.some(step => step.stop === stop.id)) views.push({ view: stop.view, stop: true, loose: true });

        const route = views.filter(v => !v.loose).map(v => new THREE.Vector3().fromArray(v.view.position));
        if (route.length > 1) {
            const curve = new THREE.CatmullRomCurve3(route);
            curve.curveType = 'centripetal';
            const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(curve.getPoints(route.length * 16)), lineMaterial);
            line.renderOrder = 25;
            group.add(line);
        }
        for (const { view, stop } of views) {
            const mesh = new THREE.Mesh(pointer, stop ? stopMaterial : waypointMaterial);
            mesh.position.fromArray(view.position);
            mesh.lookAt(new THREE.Vector3().fromArray(view.target));
            // Sized from how far the view looks, so pointers suit both tabletop and courtyard scenes
            mesh.scale.setScalar(Math.max(0.03, mesh.position.distanceTo(new THREE.Vector3().fromArray(view.target)) * 0.04));
            mesh.renderOrder = 25;
            group.add(mesh);
        }
        group.visible = true;
    }

    // A pointer sits exactly where its view looks from, so standing at that view would put the
    // camera inside it; hide the ones the camera is at
    stage.onFrame(() => {
        if (!group.visible) return;
        for (const child of group.children) if (child.isMesh) child.visible = child.position.distanceTo(stage.camera.position) > child.scale.x * 12;
    });

    return { update, hide() { group.visible = false; } };
}
