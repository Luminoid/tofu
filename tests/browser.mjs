// Offline integration smoke test. The local fixture serves the actual pages,
// using Chromium's IndexedDB and Web Locks and in-memory Douban responses.
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {once} from 'node:events';

const root = new URL('../extension/', import.meta.url);
const fixtures = new Map(['/fixture.js', '/blocklist.js', '/status.js', '/doumail.js', '/folder.js', '/auto-folder.js',
    '/photo.js', '/safety.js', '/annotation.js', '/doulist.js', '/coverage.js', '/statusMarkup.js', '/merge.js', '/exports.js']
    .map(route => [route, new URL('.' + route, import.meta.url)]));
const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const profile = await mkdtemp(join(tmpdir(), 'tofu-test-'));
const {promise, resolve, reject} = Promise.withResolvers();
const server = createServer(async (req, res) => {
    const route = new URL(req.url, 'http://localhost').pathname;
    if (route === '/trace') {
        console.log(decodeURIComponent(req.url.split('?')[1]));
        res.end('ok');
        return;
    }
    if (route === '/success' || route === '/failure') {
        res.end('ok');
        if (route === '/success') resolve();
        else reject(new Error(decodeURIComponent(req.url.split('?')[1])));
        return;
    }
    try {
        const file = fixtures.get(route) || new URL(route.slice(1), root);
        if (!fixtures.has(route) && !file.href.startsWith(root.href)) {
            throw new Error('Invalid path');
        }
        let data = await readFile(file);
        const type = extname(route);
        if (type === '.html') {
            data = data.toString().replace('<head>', '<head><script src="/fixture.js"></script>');
        }
        res.setHeader('Content-Type', {'.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css'}[type] || 'application/octet-stream');
        res.setHeader('Content-Security-Policy', "script-src 'self'; object-src 'self'; connect-src 'self'; img-src 'self' data:");
        res.end(data);
    } catch {
        res.writeHead(404).end();
    }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const child = spawn(chrome, [
    '--headless=new', '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + profile,
    'http://127.0.0.1:' + server.address().port + '/backup.html#new-task'
], {stdio: 'ignore'});
const timer = setTimeout(() => reject(new Error('Browser test timed out')), 90000);
child.once('error', reject);
child.once('exit', () => reject(new Error('Browser closed before completing test')));
try {
    await promise;
    console.log('Passed backup form, service handoff, IndexedDB, ZIP, scheduled refresh, Excel and JSON export, blocklist rollback, broadcasts, mail, albums, annotations, lists, retry, folder recovery and merge');
} finally {
    clearTimeout(timer);
    server.close();
    if (child.kill()) await once(child, 'exit');
    await rm(profile, {recursive: true, force: true, maxRetries: 3});
}
