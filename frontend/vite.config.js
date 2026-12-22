import fs from 'node:fs';
import path from 'node:path';

const scenesDir = 'public/data/scenes';
const thumbsDir = 'public/data/splashImages';
// Thumbnails are WebP: a RIFF container with WEBP at byte 8
const isWebp = body => body.subarray(0, 4).toString() === 'RIFF' && body.subarray(8, 12).toString() === 'WEBP';

// Where the Share dialog writes on the dev server: a checkout of the asset repo (kspalts-dump),
// which holds the splats and the shared exhibitions. Set ASSET_REPO to its path, or keep it
// beside this repo. Without one, files go under public/, which only this dev server serves.
const repoCandidates = [process.env.ASSET_REPO, '../../kspalts-dump', '../kspalts-dump'].filter(Boolean);
const assetRepo = repoCandidates.find(dir => fs.existsSync(path.join(dir, '.git'))) ?? null;
const assetRoot = assetRepo ?? 'public';
// A path inside the asset root, or null if it tries to leave it
function inAssetRoot(relative) {
    const full = path.resolve(assetRoot, relative.replace(/^\/+/, ''));
    return full.startsWith(path.resolve(assetRoot) + path.sep) ? full : null;
}

// Dev only (`npm run dev`): lets the editor save scenes and thumbnails straight into
// public/data, and exhibitions and files into the asset repo. It is never part of the build,
// so the live site stays fully static.
const saveScenes = {
    name: 'save-scenes',
    apply: 'serve',
    configureServer(server) {
        server.middlewares.use('/__save', (req, res) => {
            const url = new URL(req.url, 'http://localhost');
            const name = path.basename(url.searchParams.get('name') || '');
            const kind = url.searchParams.get('kind');
            // Other sites open in the browser can send requests here too; only accept our own page
            const origin = req.headers.origin;
            if (origin && origin !== `http://${req.headers.host}`) { res.statusCode = 403; return res.end(); }
            if (kind === 'info') {
                res.setHeader('Content-Type', 'application/json');
                return res.end(JSON.stringify({ root: path.resolve(assetRoot), label: assetRepo ? 'the asset repo' : 'public/ (dev only)', repo: !!assetRepo }));
            }
            if (req.method !== 'POST') { res.statusCode = 403; return res.end(); }

            // A file of a shared exhibition, or a splat or model: streamed to disk, as they can be large
            if (kind === 'exhibition' || kind === 'asset') {
                const slug = path.basename(url.searchParams.get('slug') || '');
                const relative = kind === 'asset' ? url.searchParams.get('path') || '' : `exhibitions/${slug}/${url.searchParams.get('file') || ''}`;
                const target = inAssetRoot(relative);
                if (!target || (kind === 'asset' && !/^\/data\/(ksplats|objs)\//.test(relative)) || (kind === 'exhibition' && !slug)) { res.statusCode = 400; return res.end('bad path'); }
                fs.mkdirSync(path.dirname(target), { recursive: true });
                const out = fs.createWriteStream(target);
                req.pipe(out);
                out.on('error', error => { res.statusCode = 500; res.end(String(error)); });
                out.on('finish', () => {
                    if (kind === 'exhibition' && relative.endsWith('exhibition.json')) {
                        // List it, so the home page shows it
                        const indexPath = inAssetRoot('exhibitions/index.json');
                        const index = fs.existsSync(indexPath) ? JSON.parse(fs.readFileSync(indexPath, 'utf8')) : { exhibitions: [] };
                        const entry = { slug, title: url.searchParams.get('title') || slug };
                        index.exhibitions = [...index.exhibitions.filter(e => e.slug !== slug), entry];
                        fs.writeFileSync(indexPath, JSON.stringify(index, null, 1));
                    }
                    res.end('saved');
                });
                return;
            }
            if (!name) { res.statusCode = 403; return res.end(); }

            const chunks = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                const body = Buffer.concat(chunks);
                try {
                    if (kind === 'scene') {
                        JSON.parse(body.toString());
                        fs.writeFileSync(path.join(scenesDir, `${name}.conf`), body);
                        const indexPath = path.join(scenesDir, 'index.json');
                        const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
                        if (!index.files.includes(`${name}.conf`)) {
                            index.files.push(`${name}.conf`);
                            fs.writeFileSync(indexPath, JSON.stringify(index));
                        }
                    } else if (kind === 'thumb' && isWebp(body)) {
                        fs.writeFileSync(path.join(thumbsDir, `${name}.webp`), body);
                    } else {
                        throw new Error(`bad ${kind} upload`);
                    }
                    res.end('saved');
                } catch (err) {
                    res.statusCode = 400;
                    res.end(String(err));
                }
            });
        });
    },
};

// Dev only: splats and models that aren't in public/data (they are gitignored) are fetched from
// where the live site gets them, the kspalts-dump repo's GitHub Pages. A local copy wins.
const HOSTED_ASSETS = 'https://nisan-shrestha.github.io/kspalts-dump';
const hostedAssets = {
    name: 'hosted-assets',
    apply: 'serve',
    configureServer(server) {
        server.middlewares.use((req, res, next) => {
            const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
            if (!/^\/(data\/(ksplats|objs)|exhibitions)\//.test(pathname) && pathname !== '/data/index.json') return next();
            if (pathname.includes('..')) return next();
            if (fs.existsSync(path.join('public', pathname))) return next();
            // A checkout of the asset repo wins over the live copy
            const local = assetRepo && path.join(assetRepo, pathname);
            if (local && fs.existsSync(local) && fs.statSync(local).isFile()) {
                res.setHeader('Content-Length', fs.statSync(local).size);
                if (pathname.endsWith('.json')) res.setHeader('Content-Type', 'application/json');
                return fs.createReadStream(local).pipe(res);
            }
            res.statusCode = 302;
            res.setHeader('Location', HOSTED_ASSETS + encodeURI(pathname));
            res.end();
        });
    },
};

export default {
    // Set BASE_PATH only if the site is served from a subpath
    base: process.env.BASE_PATH || '/',
    plugins: [saveScenes, hostedAssets],
    build: {
        rollupOptions: {
            // The editor is part of viewer.html, loaded as a separate chunk when edit mode starts
            input: ['index.html', 'about.html', 'src/viewer.html', 'src/editor.html'],
        },
    },
};
