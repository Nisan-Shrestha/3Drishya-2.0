// The guided tour and the stops along it. A tour is an ordered list of steps: waypoints the
// camera flies through, and stops where it halts, locks, and shows the stop's text. A stop can
// also be opened on its own by clicking its marker (a hotspot).
export function createTour(app) {
    const { nav } = app;
    let timer = null;

    // Group the steps into halts: each is the run of views leading up to (and including) a stop.
    // Waypoints after the last stop make a final halt with no stop.
    function halts() {
        const doc = app.ex.doc, result = [];
        let views = [];
        for (const step of doc?.tour ?? []) {
            if (step.view) { views.push(step.view); continue; }
            const stop = doc.stops.find(s => s.id === step.stop);
            if (!stop) continue;
            result.push({ views: [...views, stop.view], stop });
            views = [];
        }
        if (views.length) result.push({ views, stop: null });
        return result;
    }

    function changed() { tour.onChange?.(); }

    async function arrive(stop) {
        nav.setSceneScale();
        if (stop) {
            app.ex.morphTo(stop.morph); // a stop can ask for one shape or the other
            nav.lock(stop.lock);
            tour.stop = stop;
        }
        changed();
    }

    function leaveStop() {
        clearTimeout(timer);
        nav.unlock();
        tour.stop = null;
    }

    const tour = {
        active: false,
        index: -1, // which halt we are at, while a tour runs
        stop: null, // the stop whose panel is open, tour or not
        playing: false,
        onChange: null,
        halts,

        async go(index) {
            const list = halts();
            if (index < 0 || index >= list.length) return;
            const forward = index === tour.index + 1;
            leaveStop();
            tour.active = true;
            tour.index = index;
            changed();
            const halt = list[index];
            // Moving on to the next halt follows the path; any other jump goes straight there
            const arrived = await (forward ? nav.flyThrough(halt.views) : nav.flyTo(halt.views.at(-1)));
            if (!arrived || tour.index !== index || !tour.active) return;
            await arrive(halt.stop);
            if (tour.playing) {
                if (index === list.length - 1) { tour.playing = false; changed(); }
                else timer = setTimeout(() => tour.go(index + 1), halt.stop ? 7000 : 400);
            }
        },
        start() { tour.index = -1; return tour.go(0); },
        next() { return tour.go(tour.index + 1); },
        previous() { return tour.go(tour.index - 1); },
        togglePlay() {
            tour.playing = !tour.playing;
            clearTimeout(timer);
            if (tour.playing) {
                if (!tour.active || tour.index >= halts().length - 1) tour.start();
                else tour.next();
            }
            changed();
        },
        exit() {
            leaveStop();
            nav.stopFlying();
            tour.active = false;
            tour.playing = false;
            tour.index = -1;
            changed();
        },

        // A hotspot: fly to one stop without starting the tour
        async openStop(stop) {
            leaveStop();
            if (tour.active) {
                // If the stop is part of the running tour, jump there instead
                const index = halts().findIndex(halt => halt.stop === stop);
                if (index !== -1) return tour.go(index);
            }
            changed();
            if (await nav.flyTo(stop.view)) await arrive(stop);
        },
        closeStop() {
            leaveStop();
            changed();
        },
    };
    return tour;
}
