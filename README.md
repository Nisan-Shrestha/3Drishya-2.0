![Demo](./demo.png)

# 3Drishya: 3D Reconstruction for Virtual Exhibitions

Our final-year bachelor's project (Department of Electronics & Computer Engineering, Pulchowk Campus,
IOE, Tribhuvan University, April 2024). We photographed temples, courtyards and objects around
Kathmandu, rebuilt them in 3D with **3D Gaussian Splatting**, and made a small three.js platform
to arrange and view them in the browser as a virtual exhibition.

This repo is the web part: a viewer for the captured scenes, and an exhibition builder that runs
entirely in the browser, so anyone can make an exhibition from their own splats. The site's
**Project** page summarizes the report.

## The pipeline (from the report)

1. **Capture:** overlapping photos taken in loops (iPhone XR / 14, Redmi Note 11 Pro, Sony a7 III / IV),
   some extracted from video with FFmpeg.
2. **Camera poses:** COLMAP (Structure-from-Motion) produces poses and a sparse point cloud.
3. **Training:** 3D Gaussian Splatting optimizes Gaussians against the photos. We also tried masking
   out people and animals with DeepLabv3; it made training much slower without much gain, so most
   scenes were trained without it.
4. **Cleaning and compression:** hand-cleaned in SuperSplat/Blender, then compressed from `.ply` to
   `.ksplat` (roughly 10× smaller).
5. **Editor and viewer:** place splats and glTF models, add titles and descriptions to objects, record
   camera paths, save as a `.conf` scene file, and view it.

Main limitations: training is slow (about 45 min for 30k iterations on an RTX 4090), there's no
automatic cleaning, and compression drops view-dependent lighting.

## What this site is now

A static site with no backend. Visitors can:

- **View** one of the provided scenes.
- **Create an exhibition** from their own files, in the browser:
  - add splats (`.ksplat`, `.splat`, `.ply`, `.spz`, `.sog`), glTF models (`.glb`, `.gltf`) and pictures;
  - move, rotate and scale them with a gizmo or by typing numbers;
  - remove gaussians with erase/crop volumes (boxes and spheres, always reversible) or by hand
    with a brush or lasso;
  - **morph** one splat into another (select a splat, then "Morph into"): its gaussians flow to
    the second splat's shape. It can loop by itself, give visitors a slider, or change at tour stops;
  - add text panels, and give objects a title and description;
  - add **stops**: saved views where the camera locks and a text panel opens. A stop shows as a
    clickable marker (a hotspot) and can be part of a **guided tour** with waypoints in between;
  - switch between edit mode and a visitor's preview at any time, with undo/redo.
- **Share** it: Export writes one `.drishya` file (a zip with the scene, splats, models and
  erase masks). Anyone opens it from the home page. Nothing is uploaded anywhere.

Work in progress is saved automatically in the browser (IndexedDB) and listed on the home page
under "My exhibitions".

| Scene | Splat file |
|---|---|
| Banglamukhi Shrine | `masked banglamukhi small cam.ksplat` |
| Banglamukhi Main | `iphone 14 bangla main.ksplat` |
| Pimbahal Exhibition (recommended) | both cleaned Pimbahal splats, side by side |
| Pimbahal Back | `pimbahal-back-cleaned.ksplat` (cleaned, converted from .ply) |
| Pimbahal Two | `pimbahal-two-cleaned.ksplat` (cleaned, converted from .ply) |
| Civil Bench | `bench_up_down_30k_compressed.ksplat` |
| Bowl | `bowl.ksplat` |

The two Pimbahal splats are cleaned (just the monument); the rest are compressed but **uncleaned** captures.
Convert a trained `.ply` with `node scripts/ply-to-ksplat.mjs in.ply out.ksplat` (from `frontend/`).

Phones and tablets load lighter copies of the big splats (`mobilePath` in each scene file; 0.5–0.8M
splats instead of up to 4.3M, ranked by opacity so faint floaters go first). Make one with
`node scripts/decimate-ksplat.mjs in.ksplat in.mobile.ksplat 800000`. Add `?phone` to a viewer URL
to preview them on a desktop.
Expect floaters at the edges; each scene opens from a viewpoint near where the photos were taken.
Older scenes (`demo`, `banglamukhi combined`, `pimbahal parking`) are kept in `scenes/` but not
listed, because they need the cleaned splats and the 3D models.

**Controls:** drag to look around, double-click a surface to focus on it, scroll to move toward the
cursor, WASD/arrow keys to walk, Q/E for down/up, Shift to go faster.
**In the editor:** click to select, 1 / 2 / 3 for move / rotate / scale, B brush, L lasso,
P preview, Delete removes the selection, Ctrl/Cmd+Z undoes.

## Layout

```
frontend/
  index.html, about.html   homepage and Project page
  src/viewer.html, app.js  the one page behind both modes (view, and ?mode=edit)
  src/core/                shared by both modes
    schema.js              the exhibition document (JSON) and the old .conf migration
    stage.js, navigation.js   renderer and frame loop; orbit, walk, fly-to, camera lock
    exhibition.js, splats.js  builds the three.js scene from the document; erase volumes, masks
    legacyKsplat.js        reads the site's old-format .ksplat files (Spark only reads newer ones)
    tour.js                stops, hotspots and the guided tour
    bundle.js, library.js  .drishya files; "My exhibitions" in IndexedDB
  src/view/                what a visitor sees (welcome card, tour bar, stop panel)
  src/edit/                the editor, loaded only when edit mode starts
  public/data/scenes/      <name>.conf scene files + index.json (homepage list)
  public/data/splashImages/<name>.webp thumbnails
  public/data/ksplats/     splat files for local dev (gitignored)
frontend/vercel.json       Vercel headers (project Root Directory: frontend)
```

Splats are rendered with [Spark](https://sparkjs.dev) on three.js.

The splat files are hosted separately, on GitHub Pages from
[`Nisan-Shrestha/kspalts-dump`](https://github.com/Nisan-Shrestha/kspalts-dump)
(`frontend/.env.production` points builds there). That keeps this repo small.

## Run locally

```
cd frontend
npm install
npm run dev          # http://localhost:5173
```

Copy the splat files into `frontend/public/data/ksplats/` first; you can download them from the
kspalts-dump repo.

### Adding or editing a site scene

Site scenes are exhibitions whose files are hosted with the site instead of packed in a `.drishya`.

1. Put the `.ksplat` in `public/data/ksplats/` locally, and also push it to the kspalts-dump repo.
2. Open an existing scene with `http://localhost:5173/src/viewer.html?scene=<Name>&mode=edit`
   (it is edited as a copy), or write a `.conf` by hand whose assets are `/data/ksplats/...` paths.
3. Arrange it, set the opening view, then **Export → Write as a site scene (dev)**. The dev server
   writes `<Title>.conf` and a thumbnail into `public/data`, and adds the scene to `index.json`.
4. Commit and push.

Old `.conf` files (`ksplats`, `objects`, `cameraPaths`, `camera`) still load; they are converted
on the fly.

## Deploy

On Vercel, import this repo with **Root Directory = `frontend`** (Vercel suggests it; the Vite preset does the rest).
Every push to the deployed branch redeploys.
The splats load from GitHub Pages, so Vercel only serves a few MB per visit.

## Team

Er. Nisan Shrestha, Er. Prabigya Acharya, Er. Pramish Aryal, Er. Pranab Ratna Gubhaju.
Supervised by Assoc. Prof. Dr. Jyoti Tandukar.

## References

- B. Kerbl et al., *3D Gaussian Splatting for Real-Time Radiance Field Rendering*, 2023.
- B. Mildenhall et al., *NeRF: Representing Scenes as Neural Radiance Fields for View Synthesis*, 2020.
- J. L. Schönberger, J.-M. Frahm, *Structure-from-Motion Revisited* (COLMAP), CVPR 2016.
- L.-C. Chen et al., *Rethinking Atrous Convolution for Semantic Image Segmentation* (DeepLabv3), 2017.
- Software: [three.js](https://threejs.org), [Spark](https://sparkjs.dev), [GaussianSplats3D](https://github.com/mkkellogg/GaussianSplats3D),
  [COLMAP](https://colmap.github.io), [SuperSplat](https://superspl.at/editor).

The full list of 27 references is in the project report.
