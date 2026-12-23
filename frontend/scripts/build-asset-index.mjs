// Lists what an asset repo holds, so the editor and the home page can find it:
//   data/index.json          every splat and model under data/, with its size
//   exhibitions/index.json   every shared exhibition (a folder with an exhibition.json)
// Run it in the asset repo before committing:  node path/to/build-asset-index.mjs [repo folder]
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2] ?? '.');
const walk = dir => fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]) : [];

const kinds = /\.(ksplat|splat|ply|spz|sog|glb|gltf)$/i;
const files = walk(path.join(root, 'data')).filter(file => kinds.test(file)).sort()
    .map(file => ({ path: '/' + path.relative(root, file).split(path.sep).join('/'), size: fs.statSync(file).size }));
fs.mkdirSync(path.join(root, 'data'), { recursive: true });
fs.writeFileSync(path.join(root, 'data/index.json'), JSON.stringify({ files }, null, 1));

const folder = path.join(root, 'exhibitions');
const exhibitions = (fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }) : [])
    .filter(entry => entry.isDirectory() && fs.existsSync(path.join(folder, entry.name, 'exhibition.json')))
    .map(entry => ({ slug: entry.name, title: JSON.parse(fs.readFileSync(path.join(folder, entry.name, 'exhibition.json'), 'utf8')).title || entry.name }));
if (exhibitions.length) fs.writeFileSync(path.join(folder, 'index.json'), JSON.stringify({ exhibitions }, null, 1));

const large = files.filter(file => file.size > 95 * 1024 * 1024);
console.log(`${files.length} files in data/index.json, ${exhibitions.length} exhibitions in exhibitions/index.json`);
for (const file of large) console.warn(`  ${file.path} is ${(file.size / 1048576).toFixed(0)} MiB: GitHub refuses files over 100 MiB`);
