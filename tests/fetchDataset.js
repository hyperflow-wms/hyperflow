/**
 * Tests for common/fetchDataset.js, which the command 'hflow fetch' runs to
 * get the files of a workflow package.
 * A web server in this process is the source. 'fault' replaces its answer for
 * single files: an error, a broken or a stalled connection. To interrupt a
 * fetch, the module runs in a child process, which is killed when the server
 * sees the request for a certain file, or when files are half done.
 * The last tests check the usage text of bin/hflow.js, which has that command,
 * the logs that common/wfRun.js writes for 'hflow run' and reads for 'hflow
 * recover', and the log entry that engine2/process.js makes for a finished task.
 * Self-contained: needs no installed dependencies and no network.
 * Run with:  node tests/fetchDataset.js
 */
const assert = require('assert');
const { createHash } = require('crypto');
const { spawn, spawnSync } = require('child_process');
const dns = require('dns');
const { once } = require('events');
const fs = require('fs');
const http = require('http');
const Module = require('module');
const net = require('net');
const os = require('os');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');

const MODULE = path.join(__dirname, '..', 'common', 'fetchDataset.js');
// The pauses between the tries are short here.
const fetchDataset = (source, folder, idleMs, pauseMs = 1) =>
    require(MODULE).fetchDataset(source, folder, idleMs, pauseMs);

const DESCRIPTION = 'ro-crate-metadata.json';
const SHORT_LIMIT = 300; // ms without data, for the tests in which the source stalls
const ENDLESS = 600000; // ms, a pause so long that a test with it fails if the module makes one

process.exitCode = 1; // only the end of main() reports success
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fetchDataset-'));
const children = [];
process.on('exit', () => {
    children.forEach((child) => child.kill('SIGKILL'));
    fs.rmSync(tmp, { recursive: true, force: true });
});
setTimeout(() => {
    console.log('not ok - the tests did not end within 60 s');
    process.exit(1);
}, 60000);
console.error = () => {}; // the module reports every failed try

// ---- the source ----

const published = {};   // path of the address -> content
const localNames = {};  // path of the address of an image -> its name in the folder
let requests = [];      // names of the requested files, in order
let paths = [];         // paths of their addresses
let connections = 0;
let fault = () => false; // (name, response, content, path) => true if it took over the answer

const server = http.createServer((request, response) => {
    const name = localNames[request.url] || path.basename(request.url), content = published[request.url];
    requests.push(name);
    paths.push(request.url);
    if (!request.headers['user-agent']) return response.destroy(); // as the DSS archive does
    if (fault(name, response, content, request.url)) return;
    response.statusCode = content ? 200 : 404;
    response.end(content);
}).on('connection', () => connections++);
server.keepAliveTimeout = 0; // the server closes no idle connection, so no request can meet a closed one

const sha256 = (content) => createHash('sha256').update(content).digest('hex');

const url = (place) => `http://127.0.0.1:${server.address().port}${place}`;

// How often each file was requested.
function counts() {
    const result = {};
    for (const name of requests) result[name] = (result[name] || 0) + 1;
    return result;
}

// 'files' is a list of [name, content, places, sum] in the order of the description. Only an image
// has places, the paths of its addresses, the original one last. With sum = null it gets no checksum.
function describe(identifier, files) {
    const entries = files.map(([name, content, places, sum = sha256(content)]) => ({
        '@id': places ? url(places.at(-1)) : name,
        '@type': 'File',
        ...(places && { localPath: name }),
        ...(places && places.length > 1 && { contentUrl: places.map(url) }),
        ...(sum && { sha256: sum }),
    }));
    return { '@graph': [
        { '@id': DESCRIPTION, '@type': 'CreativeWork', about: { '@id': './' } },
        { '@id': './', '@type': 'Dataset', identifier, hasPart: entries.map((entry) => ({ '@id': entry['@id'] })) },
        ...entries,
    ] };
}

// Returns the address at which the files and the description can be fetched.
function publish(place, files, description = describe(place, files)) {
    for (const [name, content, places] of files) {
        for (const file of places || [`/${place}/${name}`]) {
            published[file] = content;
            if (places) localNames[file] = name;
        }
    }
    published[`/${place}/${DESCRIPTION}`] = JSON.stringify(description);
    return url(`/${place}`);
}

// ---- the folder ----

let folders = 0;
const newFolder = () => path.join(tmp, String(++folders)); // does not exist yet

// A new folder with the given files, { name: content }.
function folderWith(files) {
    const folder = newFolder();
    fs.mkdirSync(folder);
    for (const name in files) fs.writeFileSync(path.join(folder, name), files[name]);
    return folder;
}

// Every file with its content, and every folder.
function listing(folder, prefix = '') {
    const result = {};
    if (!fs.existsSync(folder)) return result;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name), name = prefix + entry.name;
        if (entry.isDirectory()) Object.assign(result, { [name + '/']: '' }, listing(file, name + '/'));
        else result[name] = fs.readFileSync(file, 'utf8');
    }
    return result;
}

// A new folder that holds only the .dataset of the given one.
function onlyState(folder) {
    const result = newFolder();
    fs.mkdirSync(result);
    fs.renameSync(path.join(folder, '.dataset'), path.join(result, '.dataset'));
    return result;
}

// ---- the tests ----

// The call has to fail with an error that contains all the texts.
const fails = (promise, ...texts) => assert.rejects(promise, (err) => {
    for (const text of texts) assert.ok(err.message.includes(text), `"${err.message}" does not contain "${text}"`);
    return true;
});

// The call has to fail without a change in the folder, or in the source if that is the only argument.
async function refuses(source, folder, ...texts) {
    const changed = folder || source, before = listing(changed), existed = fs.existsSync(changed);
    await fails(fetchDataset(source, folder), source, ...texts);
    assert.deepStrictEqual(listing(changed), before);
    assert.strictEqual(fs.existsSync(changed), existed);
}

let count = 0, failed = 0;
async function test(name, body) {
    count++;
    requests = [];
    paths = [];
    fault = () => false;
    try {
        await body();
        console.log('ok ' + count + ' - ' + name);
    } catch (err) {
        failed++;
        console.log('not ok ' + count + ' - ' + name);
        console.log('# ' + String(err.stack).replace(/\n/g, '\n# '));
    }
}

async function main() {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const workflow = '{"name":"test"}';
    const files = [['workflow.json', workflow], ['a.fits', 'image a', ['/archive/ja.fits.gz']],
        ['b.fits', 'image b', ['/mirror/b.fits', '/cgi-bin/dss_search?v=poss2&r=202.37&d=47.26&f=fits&c=gz'], null],
        ['tables.tbl', 'a table']];
    const order = ['a.fits', 'b.fits', 'tables.tbl', 'workflow.json'];
    const everything = [DESCRIPTION, ...order];
    const place = 'montage/test/v1', address = publish(place, files);
    const description = published[`/${place}/${DESCRIPTION}`];
    const inPackage = { 'tables.tbl': 'a table', 'workflow.json': workflow, [DESCRIPTION]: description };
    // '.dataset/complete' has the SHA-256 of the description and the address, if there was one.
    const completeFrom = (from) => ({ ...inPackage, 'a.fits': 'image a', 'b.fits': 'image b',
        '.dataset/': '', '.dataset/complete': `${sha256(description)}\n${from}` });
    const complete = completeFrom(address);

    // The call has to fetch the description and every file that is not there, each with
    // one request and workflow.json last, and to leave the complete package.
    async function fetchesMissing(folder) {
        const there = listing(folder);
        const missing = everything.filter((name) => name === DESCRIPTION || !(name in there));
        requests = [];
        await fetchDataset(address, folder);
        assert.deepStrictEqual(counts(), Object.fromEntries(missing.map((name) => [name, 1])));
        assert.strictEqual(requests[0], DESCRIPTION);
        if (missing.includes('workflow.json')) assert.strictEqual(requests.at(-1), 'workflow.json');
        assert.deepStrictEqual(listing(folder), complete);
        return folder;
    }

    // The same for a folder that has none of the files.
    async function fetchesEverything(folder) {
        for (const name of everything) assert.ok(!fs.existsSync(path.join(folder, name)), name + ' is there');
        return fetchesMissing(folder);
    }

    await test('a new folder ends complete and equal to the source, workflow.json comes last', async () => {
        const before = connections;
        await fetchesEverything(newFolder());
        assert.ok(connections - before < requests.length, 'every request has its own connection');
    });

    await test('a second call ends without a request, with another address of the package after one', async () => {
        const folder = await fetchesEverything(newFolder());
        fs.writeFileSync(path.join(folder, 'a.fits'), 'changed'); // stays: the images are not read
        const before = listing(folder), copy = publish('copy/of/test', files, describe(place, files));
        requests = [];
        await fetchDataset(address, folder);
        await fetchDataset(address + '/', folder);
        assert.deepStrictEqual(requests, []);
        await fetchDataset(copy, folder);
        await fetchDataset(folder); // keeps the address of the call before
        await fetchDataset(copy, folder);
        assert.deepStrictEqual(requests, [DESCRIPTION]);
        assert.deepStrictEqual(listing(folder), { ...before, '.dataset/complete': `${sha256(description)}\n${copy}` });
    });

    await test('files that vanished after a complete fetch: the next calls fetch them', async () => {
        const folder = await fetchesEverything(newFolder());
        fs.rmSync(path.join(folder, 'a.fits'));
        fs.rmSync(path.join(folder, 'tables.tbl'));
        fault = (name, response) => name === 'a.fits' && response.writeHead(404).end();
        await fails(fetchDataset(address, folder), address, 'a.fits');
        fault = () => false;
        await fetchesMissing(folder);
        assert.deepStrictEqual(counts(), { [DESCRIPTION]: 1, 'a.fits': 1 });
    });

    await test('an image that vanished after a complete fetch: the next call fetches it, in both forms', async () => {
        for (const from of [address, '']) {
            const folder = await fetchesEverything(newFolder());
            fs.rmSync(path.join(folder, 'b.fits'));
            requests = [];
            await (from ? fetchDataset(from, folder) : fetchDataset(folder));
            assert.deepStrictEqual(requests, ['b.fits']);
            assert.deepStrictEqual(listing(folder), completeFrom(from));
        }
    });

    await test('two failed tries of a file do no harm', async () => {
        const folder = newFolder();
        let failures = 0;
        fault = (name, response) => name === 'tables.tbl' && ++failures < 3 && response.destroy();
        await fetchDataset(address, folder);
        assert.strictEqual(requests.filter((name) => name === 'tables.tbl').length, 3);
        assert.deepStrictEqual(listing(folder), complete);
    });

    await test('a pause follows the first try, and one five times as long the second', async () => {
        const times = [];
        fault = (name, response) => times.push(performance.now()) && response.writeHead(503).end();
        await fails(fetchDataset(address, newFolder(), undefined, 60), address, 'status 503');
        assert.strictEqual(times.length, 3);
        // A timer can end up to 1 ms early.
        [60, 300].forEach((pause, i) => assert.ok(times[i + 1] - times[i] >= pause - 2, `pause ${i + 1} is too short`));
    });

    const startAnswer = (response, content, then) => {
        response.writeHead(200, { 'content-length': content.length });
        response.write(content.slice(0, content.length / 2), then);
    };
    const faults = [
        ['is missing (404)', 'status 404', (response) => response.writeHead(404).end()],
        ['is missing (403)', 'status 403, missing or not public', (response) => response.writeHead(403).end()],
        ['is answered with a change of protocol', 'closed without an answer', (response) =>
            response.writeHead(101, { connection: 'Upgrade', upgrade: 'other' }).end()],
        ['has a wrong checksum', 'SHA-256', (response, content) => response.end(content + 'x')],
        ['breaks off', '', (response, content) => startAnswer(response, content, () => response.destroy())],
        ['breaks off in an answer without a length', 'ECONNRESET', ({ socket }, content) =>
            // The first part has to be read before the reset. Together, Node can take them for a normal end.
            socket.write(`HTTP/1.1 200 OK\r\n\r\n${content.slice(0, 3)}`, () =>
                sleep(50).then(() => setImmediate(() => socket.resetAndDestroy())))],
        ['stalls before the answer', 'no data', () => {}],
        ['stalls during the answer', 'no data', startAnswer],
    ];
    for (const [what, text, answer] of faults) {
        for (const file of everything) {
            if ([DESCRIPTION, 'b.fits'].includes(file) && text === 'SHA-256') continue; // nothing lists its checksum
            const gone = text.startsWith('status 40'), tries = gone ? 1 : 3;
            const [, , places = [`/${place}/${file}`]] = files.find(([name]) => name === file) || [];
            await test(`${file} ${what}: an error with its address after ${gone ? '1 try' : '3 tries'}`, async () => {
                const folder = newFolder();
                fault = (name, response, content) => name === file && (answer(response, content), true);
                await fails(fetchDataset(address, folder, text === 'no data' ? SHORT_LIMIT : undefined,
                    gone ? ENDLESS : undefined), url(places.at(-1)), text);
                // The other files go on, but workflow.json waits for all of them.
                const others = file === DESCRIPTION ? [] : everything.filter((name) => name !== 'workflow.json');
                assert.deepStrictEqual(counts(), { ...Object.fromEntries(others.map((name) => [name, 1])),
                    [file]: tries * places.length });
                assert.ok(!fs.existsSync(path.join(folder, 'workflow.json')));
                if (file === DESCRIPTION) assert.ok(!fs.existsSync(folder));
                fault = () => false;
                await fetchesMissing(folder);
            });
        }
    }

    await test('a connection that is reset after the last byte of a file: the file is complete', async () => {
        // Which size is read whole, but not yet written at the reset, depends on the version of Node.
        const images = [130000, 200000].map((size) => [`i${size}.fits`, 'x'.repeat(size), [`/archive/${size}.fits`], null]);
        const source = publish('montage/reset/v1', [['workflow.json', workflow], ...images]), folder = newFolder();
        fault = (name, response, content) => {
            const { socket } = response; // the response has none when it is finished
            return name.startsWith('i') && response.end(content, () => sleep(50).then(() => socket.resetAndDestroy()));
        };
        const { write } = fs;
        fs.write = (...args) => setTimeout(() => write(...args), 200); // a slow disk
        try {
            await fetchDataset(source, folder);
        } finally {
            fs.write = write;
        }
        for (const [name, content] of images) {
            assert.ok(listing(folder)[name] === content, name + ' is not complete');
        }
    });

    async function closedPort() {
        const closed = net.createServer().listen(0, '127.0.0.1');
        await once(closed, 'listening');
        const port = closed.address().port;
        closed.close();
        await once(closed, 'close');
        return port;
    }
    await test('a host with two IP addresses, both refuse the connection: an error with the reason', async () => {
        const port = await closedPort();
        const lookup = dns.lookup;
        dns.lookup = (host, options, done) => options.all
            ? done(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }])
            : done(null, '127.0.0.1', 4);
        try {
            await refuses(`http://two-addresses.invalid:${port}/${place}`, newFolder(), 'ECONNREFUSED');
        } finally {
            dns.lookup = lookup;
        }
    });

    await test('a connection that is never accepted: an error with the address', async () => {
        // The process blocks, so its queue of at most 2 connections stays full.
        const blocked = spawn(process.execPath, ['-e', `
            const server = require('net').createServer();
            server.listen({ port: 0, host: '127.0.0.1', backlog: 1 }, () => {
                require('fs').writeSync(1, String(server.address().port));
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
            });`], { stdio: ['ignore', 'pipe', 'inherit'] });
        children.push(blocked);
        const port = Number((await once(blocked.stdout, 'data'))[0]);
        const queue = [1, 2, 3, 4].map(() => net.connect(port, '127.0.0.1').on('error', () => {}));
        await Promise.all([once(queue[0], 'connect'), once(queue[1], 'connect')]);
        const busy = `http://127.0.0.1:${port}/${place}`;
        await fails(fetchDataset(busy, newFolder(), SHORT_LIMIT), busy, 'no data');
        queue.forEach((socket) => socket.destroy());
        blocked.kill('SIGKILL');
    });

    // Kills a fetch that runs in a child process, once 'reached' resolves.
    async function killWhen(reached, folder) {
        const child = spawn(process.execPath,
            ['-e', 'require(process.argv[1]).fetchDataset(process.argv[2], process.argv[3])', MODULE, address, folder]);
        children.push(child);
        await reached;
        child.kill('SIGKILL');
        await once(child, 'exit');
        fault = () => false;
    }
    const interrupt = (folder, file) => killWhen(new Promise((resolve) => {
        fault = (name) => name === file && (resolve(), true);
    }), folder);
    for (const file of everything) {
        await test(`interrupted at ${file}: the next call fetches what is missing`, async () => {
            const folder = newFolder();
            await interrupt(folder, file);
            await fetchesMissing(folder);
        });
    }
    for (const file of order) {
        await test(`interrupted at ${file}, only .dataset left: the next call fetches everything`, async () => {
            const folder = newFolder();
            await interrupt(folder, file);
            await fetchesEverything(onlyState(folder));
        });
    }
    await test('only .dataset left of a complete fetch: the next calls fetch everything', async () => {
        const folder = onlyState(await fetchesEverything(newFolder()));
        await interrupt(folder, 'tables.tbl');
        await fetchesMissing(folder);
        await fetchesEverything(onlyState(folder));
    });
    await test('interrupted with two images half done: the next call fetches these and workflow.json', async () => {
        const folder = newFolder(), images = ['a.fits', 'b.fits'];
        fault = (name, response, content) => images.includes(name) && (startAnswer(response, content), true);
        const has = (name, content) => fs.existsSync(path.join(folder, name))
            && fs.readFileSync(path.join(folder, name), 'utf8') === content;
        const ready = () => has('tables.tbl', 'a table') && images.every((name) => has(`.dataset/${name}.part`, 'ima'));
        await killWhen((async () => { while (!ready()) await sleep(10); })(), folder);
        for (const name of images) assert.ok(!fs.existsSync(path.join(folder, name)), name + ' is there');
        await fetchesMissing(folder);
        assert.deepStrictEqual(counts(), { [DESCRIPTION]: 1, 'a.fits': 1, 'b.fits': 1, 'workflow.json': 1 });
    });

    await test('another workflow.json in the folder: an error, nothing is changed or requested', async () => {
        const folder = newFolder();
        fs.mkdirSync(folder);
        fs.writeFileSync(path.join(folder, 'workflow.json'), workflow);
        await refuses(address, folder, path.join(folder, 'workflow.json'));
        assert.deepStrictEqual(requests, []);
    });

    await test('an edited workflow.json after a fetch: an error, nothing is changed or requested', async () => {
        const folder = await fetchesEverything(newFolder());
        fs.appendFileSync(path.join(folder, 'workflow.json'), ' ');
        requests = [];
        await refuses(address, folder, path.join(folder, 'workflow.json'));
        await refuses(folder, undefined, path.join(folder, 'workflow.json'));
        assert.deepStrictEqual(requests, []);
    });

    const other = publish('montage/test/v2', files);
    await test('a complete fetch of another package: an error after one request, nothing is changed', async () => {
        const folder = await fetchesEverything(newFolder());
        requests = [];
        await refuses(other, folder, path.join(folder, DESCRIPTION));
        assert.deepStrictEqual(requests, [DESCRIPTION]);
    });

    await test('an interrupted fetch of another package: an error after one request, nothing is changed', async () => {
        const folder = newFolder();
        await interrupt(folder, 'a.fits');
        requests = [];
        await refuses(other, folder, path.join(folder, DESCRIPTION));
        assert.deepStrictEqual(requests, [DESCRIPTION]);
    });

    await test('another description in the folder after a complete fetch: an error, nothing is changed', async () => {
        const folder = await fetchesEverything(newFolder());
        fs.writeFileSync(path.join(folder, DESCRIPTION), published[`/montage/test/v2/${DESCRIPTION}`]);
        requests = [];
        await refuses(address, folder, path.join(folder, DESCRIPTION));
        assert.deepStrictEqual(requests, [DESCRIPTION]);
    });

    await test('a file of the same name as one beside the description: an error, nothing is changed', async () => {
        const folder = folderWith({ 'tables.tbl': 'my own table' });
        await refuses(address, folder, path.join(folder, 'tables.tbl'));
        assert.deepStrictEqual(requests, [DESCRIPTION]);
    });

    await test('images that are already there are kept and not requested, with and without a checksum', async () => {
        // b.fits has no checksum in the description, so any content will do.
        const folder = folderWith({ 'a.fits': 'image a', 'b.fits': 'from a USB stick' });
        await fetchDataset(address, folder);
        assert.deepStrictEqual(counts(), { [DESCRIPTION]: 1, 'tables.tbl': 1, 'workflow.json': 1 });
        assert.deepStrictEqual(listing(folder), { ...complete, 'b.fits': 'from a USB stick' });
    });

    await test('an image with a wrong checksum is fetched again', async () => {
        const folder = folderWith({ 'a.fits': 'changed' });
        await fetchDataset(address, folder);
        assert.deepStrictEqual(counts(), Object.fromEntries(everything.map((name) => [name, 1])));
        assert.deepStrictEqual(listing(folder), complete);
    });

    await test('files beside the description that are changed during the fetch are kept', async () => {
        const images = [0, 1, 2, 3, 4].map((i) => [`i${i}.fits`, `image ${i}`, [`/archive/ji${i}.fits.gz`]]);
        const source = publish('montage/edit/v1', [['workflow.json', workflow], ...images, ['tables.tbl', 'a table']]);
        const folder = folderWith({ 'workflow.json': workflow, 'tables.tbl': 'a table' });
        fs.writeFileSync(path.join(folder, DESCRIPTION), published[`/montage/edit/v1/${DESCRIPTION}`]);
        const edited = { 'workflow.json': 'my workflow', 'tables.tbl': 'my table' };
        fault = (name) => {
            if (name === 'i0.fits') for (const file in edited) fs.writeFileSync(path.join(folder, file), edited[file]);
            return false;
        };
        await fetchDataset(source, folder);
        assert.deepStrictEqual(counts(), Object.fromEntries([DESCRIPTION, ...images.map(([name]) => name)].map((name) => [name, 1])));
        for (const file in edited) assert.strictEqual(listing(folder)[file], edited[file]);
    });

    await test('a symbolic link to an image counts as the image', async () => {
        const folder = newFolder(), elsewhere = folderWith({ 'b.fits': 'image b' });
        fs.mkdirSync(folder);
        fs.symlinkSync(path.join(elsewhere, 'b.fits'), path.join(folder, 'b.fits'));
        await fetchDataset(address, folder);
        assert.ok(!requests.includes('b.fits'));
    });

    await test('a folder in place of an image: an error that names it, also after a complete fetch', async () => {
        const image = (folder) => path.join(folder, 'b.fits');
        for (const folder of [newFolder(), await fetchesEverything(newFolder())]) {
            fs.rmSync(image(folder), { force: true });
            fs.mkdirSync(image(folder), { recursive: true });
            await fails(fetchDataset(address, folder), address, image(folder));
            fs.rmdirSync(image(folder));
            await fetchDataset(address, folder);
            assert.deepStrictEqual(listing(folder), complete);
        }
    });

    await test('an address without a folder: an error that says so', async () => {
        await refuses(address, undefined, 'the folder');
        assert.deepStrictEqual(requests, []);
    });

    // ---- a package that is already in a folder ----

    await test('a package in a folder: its images are fetched, a second call ends without a request', async () => {
        const folder = folderWith(inPackage);
        await fetchDataset(folder);
        assert.deepStrictEqual(counts(), { 'a.fits': 1, 'b.fits': 1 });
        assert.deepStrictEqual(listing(folder), completeFrom(''));
        fs.writeFileSync(path.join(folder, 'a.fits'), 'changed'); // stays: the images are not read
        const before = listing(folder);
        requests = [];
        await fetchDataset(folder);
        assert.deepStrictEqual(requests, []);
        await fetchDataset(address, folder);
        await fetchDataset(address, folder);
        assert.deepStrictEqual(requests, [DESCRIPTION]);
        assert.deepStrictEqual(listing(folder), { ...before, '.dataset/complete': complete['.dataset/complete'] });
    });

    await test('a package in a folder with its images: nothing is requested', async () => {
        const folder = folderWith({ ...inPackage, 'a.fits': 'image a', 'b.fits': 'image b' });
        await fetchDataset(folder);
        assert.deepStrictEqual(requests, []);
        assert.deepStrictEqual(listing(folder), completeFrom(''));
    });

    await test('a package in a folder, an image fails: an error, the next call fetches only this one', async () => {
        const folder = folderWith(inPackage);
        fault = (name, response) => name === 'a.fits' && response.writeHead(404).end();
        await fails(fetchDataset(folder), folder, 'a.fits', url('/archive/ja.fits.gz'), 'status 404');
        fault = () => false;
        requests = [];
        await fetchDataset(folder);
        assert.deepStrictEqual(requests, ['a.fits']);
        assert.deepStrictEqual(listing(folder), completeFrom(''));
    });

    for (const name of ['workflow.json', 'tables.tbl']) {
        await test(`a package in a folder, ${name} is missing or changed: an error, nothing is changed`, async () => {
            const folder = folderWith(inPackage);
            fs.writeFileSync(path.join(folder, name), 'changed');
            await refuses(folder, undefined, path.join(folder, name), 'SHA-256');
            fs.rmSync(path.join(folder, name));
            await refuses(folder, undefined, path.join(folder, name), 'missing');
            assert.deepStrictEqual(requests, []);
        });
    }

    await test('a package in a folder, its description changes after a fetch: a new image is fetched', async () => {
        const folder = folderWith(inPackage), added = [...files, ['d.fits', 'image d', ['/archive/d.fits']]];
        await fetchDataset(folder);
        publish('montage/more/v1', added);
        fs.writeFileSync(path.join(folder, DESCRIPTION), published[`/montage/more/v1/${DESCRIPTION}`]);
        requests = [];
        await fetchDataset(folder);
        assert.deepStrictEqual(requests, ['d.fits']);
    });

    await test('a folder without a description, or a missing one: an error that names the description', async () => {
        for (const folder of [folderWith({ 'workflow.json': workflow }), newFolder()]) {
            await refuses(folder, undefined, path.join(folder, DESCRIPTION));
        }
        assert.deepStrictEqual(requests, []);
    });

    for (const source of ['data', 'ftp://127.0.0.1/data', '']) {
        await test(`the source "${source}" with a folder is not a web address: an error at once`, async () => {
            await refuses(source, newFolder(), 'http://');
        });
    }

    // ---- several addresses, redirects, web pages ----

    const twoPlaces = ['/mirror/m.fits', '/archive/m.fits'];
    const withImage = [['workflow.json', workflow], ['m.fits', 'image m', twoPlaces]];
    const firstFails = [
        ['is missing', (response) => response.writeHead(404).end()],
        ['answers with an error', (response) => response.writeHead(503).end()],
        ['has a wrong checksum', (response, content) => response.end(content + 'x')],
        ['breaks off', (response, content) => startAnswer(response, content, () => response.destroy())],
    ];
    for (const [what, answer] of firstFails) {
        await test(`the first address of an image ${what}: the second follows without a pause`, async () => {
            const folder = newFolder(), source = publish('montage/two/v1', withImage);
            fault = (name, response, content, from) => from === twoPlaces[0] && (answer(response, content), true);
            await fetchDataset(source, folder, undefined, ENDLESS);
            assert.deepStrictEqual(paths.filter((from) => from.endsWith('m.fits')), twoPlaces);
            assert.strictEqual(listing(folder)['m.fits'], 'image m');
        });
    }

    await test('the first address refuses the connection: the second follows without a pause', async () => {
        const folder = newFolder(), description = describe('v1', withImage);
        description['@graph'][3].contentUrl[0] = `http://127.0.0.1:${await closedPort()}/m.fits`;
        await fetchDataset(publish('montage/two/v1', withImage, description), folder, undefined, ENDLESS);
        assert.deepStrictEqual(counts(), { [DESCRIPTION]: 1, 'm.fits': 1, 'workflow.json': 1 });
        assert.strictEqual(listing(folder)['m.fits'], 'image m');
    });

    await test('all addresses are tried in turn, three times, without one that answered 404', async () => {
        const source = publish('montage/two/v1', withImage), [first, second] = twoPlaces;
        const answers = { [first]: 503, [second]: 503 };
        fault = (name, response, content, from) => from in answers && response.writeHead(answers[from]).end();
        await fails(fetchDataset(source, newFolder()), 'm.fits', url(second), 'status 503');
        assert.deepStrictEqual(paths.slice(1), [first, second, first, second, first, second]);
        answers[first] = 404;
        paths = [];
        await fails(fetchDataset(source, newFolder()), 'm.fits', url(second), 'status 503');
        assert.deepStrictEqual(paths.slice(1), [first, second, second, second]);
        answers[second] = 403;
        paths = [];
        await fails(fetchDataset(source, newFolder(), undefined, ENDLESS), 'm.fits', url(second), 'status 403');
        assert.deepStrictEqual(paths.slice(1), [first, second]);
    });

    await test('contentUrl goes before @id, also as one text value, and @id counts if it is empty', async () => {
        for (const [contentUrl, from] of [[url(twoPlaces[0]), 0], [[url(twoPlaces[0])], 0], [[], 1]]) {
            const description = describe('v1', withImage);
            description['@graph'][3].contentUrl = contentUrl;
            paths = [];
            await fetchDataset(publish('montage/two/v1', withImage, description), newFolder());
            assert.strictEqual(paths[1], twoPlaces[from]);
        }
    });

    await test('the address in @id is not tried if contentUrl does not have it and fails', async () => {
        const description = describe('v1', withImage);
        description['@graph'][3].contentUrl = url(twoPlaces[0]);
        fault = (name, response, content, from) => from === twoPlaces[0] && response.writeHead(503).end();
        await fails(fetchDataset(publish('montage/two/v1', withImage, description), newFolder()), url(twoPlaces[0]));
        assert.deepStrictEqual(paths.slice(1), [twoPlaces[0], twoPlaces[0], twoPlaces[0]]);
    });

    const redirected = [['workflow.json', workflow], ['r.fits', 'image a', ['/hop/1']]];
    const redirect = (response, location, status = 302) => response.writeHead(status, { location }).end('moved');
    await test('five redirects in a row are followed, relative ones too', async () => {
        const folder = newFolder(), source = publish('montage/moved/v1', redirected);
        const hops = { '/hop/1': ['2', 301], '/hop/2': ['/hop/3', 302], '/hop/3': [url('/hop/4'), 303],
            '/hop/4': ['?5', 307], '/hop/4?5': ['/archive/ja.fits.gz', 308] };
        fault = (name, response, content, from) => from in hops && redirect(response, ...hops[from]);
        await fetchDataset(source, folder);
        assert.deepStrictEqual(paths.slice(1, 7), [...Object.keys(hops), '/archive/ja.fits.gz']);
        assert.strictEqual(listing(folder)['r.fits'], 'image a');
    });

    const wrongRedirects = [
        ['a redirect loop', '/hop/1', 6],
        ['a redirect to an address that is not valid', 'http://[', 1],
        ['a redirect to ftp', 'ftp://127.0.0.1/r.fits', 1],
        ['a redirect without an address', undefined, 1],
    ];
    for (const [what, location, requested] of wrongRedirects) {
        await test(`${what}: an error with the address from the description after 3 tries`, async () => {
            const source = publish('montage/moved/v1', redirected);
            fault = (name, response, content, from) => from === '/hop/1'
                && (location ? redirect(response, location) : response.writeHead(302).end());
            await fails(fetchDataset(source, newFolder()), 'r.fits', url('/hop/1'));
            assert.deepStrictEqual(counts(), { [DESCRIPTION]: 1, 'r.fits': 3 * requested });
        });
    }

    await test('a web page in place of a file without a checksum: the second address follows', async () => {
        const folder = newFolder();
        let closed;
        fault = (name, response, content, from) => {
            if (from !== '/mirror/b.fits') return false;
            closed = once(response, 'close'); // the module has to end this connection, the server does not
            response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).write('<html>');
            return true;
        };
        await fetchDataset(address, folder, undefined, ENDLESS);
        await closed;
        assert.deepStrictEqual(listing(folder), complete);
    });

    await test('a web page in place of a file with a checksum: the checksum decides', async () => {
        const folder = newFolder();
        fault = (name, response, content) => name === 'a.fits'
            && response.writeHead(200, { 'content-type': 'text/html' }).end(content);
        await fetchDataset(address, folder);
        assert.deepStrictEqual(listing(folder), complete);
    });

    // ---- many files ----

    // What the generator writes: the original addresses only, and no checksum for any file.
    const many = (count) => [['workflow.json', workflow, undefined, null], ['tables.tbl', 'a table', undefined, null],
        ...Array.from({ length: count }, (_, i) => [`i${i}.fits`, `image ${i}`, [`/archive/ji${i}.fits.gz`], null])];

    await test('a package with only original addresses and no checksum is fetched completely', async () => {
        const list = many(12), source = publish('montage/many/v1', list), folder = newFolder();
        const own = { 'workflow.json': workflow, 'tables.tbl': 'a table',
            [DESCRIPTION]: published[`/montage/many/v1/${DESCRIPTION}`] };
        assert.ok(!/contentUrl|sha256/.test(own[DESCRIPTION]));
        await fetchDataset(source, folder);
        const { '.dataset/': state, '.dataset/complete': mark, ...fetched } = listing(folder);
        assert.deepStrictEqual(fetched, { ...Object.fromEntries(list), ...own });
        const second = folderWith({ ...own, 'workflow.json': 'changed by the user' });
        await fetchDataset(second);
        assert.strictEqual(listing(second)['workflow.json'], 'changed by the user');
        for (const [name, content] of list.slice(1)) assert.strictEqual(listing(second)[name], content);
    });

    await test('a folder in place of a file beside the description: an error, nothing is changed', async () => {
        const source = publish('montage/many/v1', many(1));
        for (const inFolder of [inPackage, { 'workflow.json': workflow,
            [DESCRIPTION]: published[`/montage/many/v1/${DESCRIPTION}`] }]) { // with and without a checksum
            const folder = folderWith(inFolder), table = path.join(folder, 'tables.tbl');
            fs.rmSync(table, { force: true });
            fs.mkdirSync(table);
            await refuses(folder, undefined, table, 'not a file');
            await refuses(inFolder === inPackage ? address : source, folder, table, 'not a file');
        }
        assert.deepStrictEqual(requests, [DESCRIPTION, DESCRIPTION]);
    });

    await test('a web page in place of a file beside the description, without a checksum: an error', async () => {
        const source = publish('montage/many/v1', many(1)), folder = newFolder();
        fault = (name, response) => name === 'tables.tbl'
            && response.writeHead(200, { 'content-type': 'text/html' }).end('<html>');
        await fails(fetchDataset(source, folder), source + '/tables.tbl', 'web page');
        assert.ok(!fs.existsSync(path.join(folder, 'tables.tbl')));
    });

    await test('four downloads run at a time, over connections that are kept open', async () => {
        const source = publish('montage/many/v1', many(15)), before = connections; // 16 files before workflow.json
        let waiting = [], most = 0;
        fault = (name, response, content) => {
            if ([DESCRIPTION, 'workflow.json'].includes(name)) return false;
            waiting.push(() => response.end(content));
            most = Math.max(most, waiting.length);
            // A fifth request, if there were one, would arrive during the sleep.
            if (waiting.length === 4) sleep(50).then(() => waiting.splice(0).forEach((answer) => answer()));
            return true;
        };
        await fetchDataset(source, newFolder(), 5000);
        assert.strictEqual(most, 4);
        assert.strictEqual(requests.length, 18);
        assert.ok(connections - before <= 5, `${connections - before} connections for 18 requests`);
    });

    await test('after 20 failed files no new one is started, the next call goes on', async () => {
        const list = many(40), source = publish('montage/many/v1', list), folder = newFolder();
        const good = ['tables.tbl', 'i0.fits', 'i1.fits', 'i2.fits'];
        const held = []; // the answers of three images, so that only one download at a time fails
        let failures = 0;
        fault = (name, response, content) => {
            if (!name.endsWith('.fits')) return false;
            if (good.includes(name)) return held.push(() => response.end(content));
            // The module closes this connection when it has the 20th failure.
            if (++failures === 20) response.socket.once('close', () => held.forEach((answer) => answer()));
            return response.writeHead(404).end();
        };
        const error = await fetchDataset(source, folder, 2000).then(() => assert.fail('no error'), (err) => err);
        const bad = Object.keys(counts()).filter((name) => ![DESCRIPTION, ...good].includes(name));
        assert.strictEqual(bad.length, 20);
        assert.ok(!bad.includes('workflow.json'));
        const lines = error.message.split('\n').slice(1);
        assert.strictEqual(lines.length, bad.length);
        for (const name of bad) {
            assert.ok(lines.includes(`${name}: ${url(`/archive/j${name}.gz`)}: HTTP status 404`), error.message);
        }
        fault = () => false;
        requests = [];
        await fetchDataset(source, folder);
        const rest = [DESCRIPTION, ...list.map(([name]) => name).filter((name) => !good.includes(name))];
        assert.deepStrictEqual(counts(), Object.fromEntries(rest.map((name) => [name, 1])));
        assert.strictEqual(requests.at(-1), 'workflow.json');
    });

    // ---- the description ----

    for (const name of ['images/a.tar', '../a.tar', '/a.tar', '.a.tar', '.dataset', '..']) {
        await test(`the file name ${name} is refused, nothing is changed`, async () => {
            const bad = 'montage/bad/v1', list = [...files, [name, 'content']];
            await refuses(publish(bad, list), newFolder(), name);
            assert.deepStrictEqual(requests, [DESCRIPTION]);
            await refuses(publish(bad, [...files, [name, 'content', ['/archive/a.fits']]]), newFolder(), name);
            assert.deepStrictEqual(requests, [DESCRIPTION, DESCRIPTION]);
        });
    }

    for (const name of [DESCRIPTION, 'a.fits', 'tables.tbl']) {
        await test(`an image with the name of another file, ${name}, is refused, nothing is changed`, async () => {
            const bad = publish('montage/bad/v1', [...files, [name, 'content', ['/archive/x.fits']]]);
            await refuses(bad, newFolder(), name);
            assert.deepStrictEqual(requests, [DESCRIPTION]);
        });
    }

    const incomplete = [
        ['without workflow.json', 'workflow.json', (graph) => { graph[1].hasPart.shift(); }],
        ['with workflow.json listed by a web address', 'workflow.json', (graph) => {
            graph[1].hasPart[0]['@id'] = graph[2]['@id'] = url('/archive/workflow.json');
            graph[2].localPath = 'workflow.json'; }],
        ['without a list of files', 'workflow.json', (graph) => { delete graph[1].hasPart; }],
        ['without the entry of a listed file', 'tables.tbl', (graph) => { graph.pop(); }],
        ['without the local name of an image', 'ja.fits.gz', (graph) => { delete graph[3].localPath; }],
        ['with an image that has an ftp address', 'b.fits', (graph) => { graph[4].contentUrl[1] = 'ftp://host/b'; }],
        ['with an image that has a list as address', 'b.fits', (graph) => { graph[4].contentUrl = [[url('/b')]]; }],
        ['with an image that is listed by an ftp address', 'ftp://host/b', (graph) => {
            graph[1].hasPart[2]['@id'] = graph[4]['@id'] = 'ftp://host/b'; }],
        ['with an empty checksum', 'tables.tbl', (_, table) => { table.sha256 = ''; }],
        ['with a checksum in capitals', 'tables.tbl', (_, table) => { table.sha256 = table.sha256.toUpperCase(); }],
        ['with a checksum that is too short', 'tables.tbl', (_, table) => { table.sha256 = table.sha256.slice(1); }],
        ['with a checksum in a list', 'tables.tbl', (_, table) => { table.sha256 = [table.sha256]; }],
    ];
    for (const [what, text, change] of incomplete) {
        await test(`a description ${what} is refused, nothing is changed`, async () => {
            const bad = 'montage/bad/v1', description = describe(bad, files);
            change(description['@graph'], description['@graph'].at(-1));
            await refuses(publish(bad, files, description), newFolder(), text);
            assert.deepStrictEqual(requests, [DESCRIPTION]);
            await refuses(folderWith({ ...inPackage, [DESCRIPTION]: JSON.stringify(description) }), undefined, text);
            assert.deepStrictEqual(requests, [DESCRIPTION]);
        });
    }

    // ---- the usage text ----

    // docopt refuses valid commands when a > is missing. The file is read as text, since running it
    // needs docopt.
    await test('in the usage text of bin/hflow.js, each < has its > in the same line', () => {
        const program = fs.readFileSync(path.join(__dirname, '..', 'bin', 'hflow.js'), 'utf8');
        const usage = program.match(/var doc = "([^"]*)"/)[1];
        const wrong = usage.split('\n').filter((line) => /[<>]/.test(line.replace(/<[^<>]*>/g, '')));
        assert.deepStrictEqual(wrong, []);
    });

    // ---- the logs of hflow run and hflow recover ----

    // Runs a workflow with the real common/wfRun.js. The modules that need installed packages have
    // stand-ins. That of the engine prints what it and createInstanceFromFile received, emits three
    // events for each log and ends after endMs.
    const RUN = `
        const Module = require('module'), { EventEmitter } = require('events'), load = Module._load;
        const [wfRun, opts, endMs] = process.argv.slice(1);
        const received = {}, events = new EventEmitter();
        const standIns = {
            redis: { createClient: () => ({ select: (db, done) => done() }) },
            glob: { sync: () => [] },
            '../wflib': { init: () => ({ createInstanceFromFile: (file, url, { vars }, done) => {
                Object.assign(received, { file, vars });
                done(null, 1, {});
            } }) },
            '../engine2': function(config, wflib, wfId, done) {
                // as in eventlog/index.js, a listener gets the time first
                this.eventServer = { on: (...args) => events.on(...args), emit: (log, event) => events.emit(log, 'time', event) };
                this.runInstance = () => {
                    console.log(JSON.stringify({ ...received, config }));
                    for (const n of [1, 2, 3]) {
                        for (const log of ['persist', 'prov']) this.eventServer.emit(log, [log, n]);
                    }
                    if (endMs === '0') this.syncCb();
                    else setTimeout(this.syncCb, endMs);
                };
                setImmediate(done);
            },
        };
        Module._load = function(request, parent) {
            return parent && parent.filename === wfRun && standIns[request] || load.apply(this, arguments);
        };
        require(wfRun).hflowRun(JSON.parse(opts));`;

    // Returns the exit code, the error output and, of a run that succeeded, what the stand-ins received.
    // HF_VAR_ variables of the caller would change the variables of the workflow and the messages.
    function hflowRun(folder, opts, endMs = 0) {
        const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('HF_VAR_')));
        const { status, stdout, stderr } = spawnSync(process.execPath,
            ['-e', RUN, path.join(__dirname, '..', 'common', 'wfRun.js'), JSON.stringify(opts), String(endMs)],
            { cwd: folder, env, encoding: 'utf8', timeout: 30000 });
        return { status, stderr, ...(status === 0 && JSON.parse(stdout.trim().split('\n').at(-1))) };
    }
    const recover = (folder, log, vars) =>
        hflowRun(folder, { recover: true, '<persistence-log>': log, '--var': vars });
    const entry = (...event) => JSON.stringify({ 0: 'time', 1: event }) + '\n';
    // The name of the newest persistence log.
    const lastLog = (folder) => fs.readdirSync(folder).filter((name) => /^wf\.[\d-]+\.log$/.test(name)).sort().at(-1);

    // Each log has to hold exactly its own events, in order.
    function writesLogs(options, endMs) {
        const folder = folderWith({ 'workflow.json': '' });
        const opts = { '<workflow_dir_or_file>': folder, ...options };
        const { status, stderr } = hflowRun(folder, opts, endMs);
        assert.strictEqual(status, 0, stderr);
        const entries = (log) => [1, 2, 3].map((n) => entry(log, n)).join('');
        const info = entry('info', folder, JSON.stringify(opts), path.join(folder, 'workflow.json'));
        assert.deepStrictEqual(listing(folder), {
            'workflow.json': '',
            [lastLog(folder)]: info + entries('persist'),
            ...(options['--log-provenance'] && { 'provenance_log.txt': entries('prov') }),
        });
    }
    await test('hflow run with both logs: each has exactly its own entries, in order', () =>
        writesLogs({ '--persist': true, '--log-provenance': true }, 200));
    await test('hflow run that ends right after the last entries: the log has all entries', () =>
        writesLogs({ '--persist': true }, 0));

    await test('hflow recover drops half an entry at the end of the log, not a whole one, and refuses one in the middle', () => {
        const folder = folderWith({}), half = entry('fired', 1, 2, 4, ['lost']).slice(0, -5);
        const log = entry('info', folder, '{}') + entry('fired', 1, 2, 3, ['kept']);
        fs.writeFileSync(path.join(folder, 'end.log'), log + half);
        const { status, stderr, config } = recover(folder, 'end.log');
        assert.strictEqual(status, 0, stderr);
        assert.deepStrictEqual(config.recoveryData.outputs, { '2_3': ['kept'] });
        assert.match(stderr, /^.*end\.log.*\n$/); // one line
        fs.writeFileSync(path.join(folder, 'whole.log'), log + entry('fired', 1, 2, 4, ['last']).trimEnd());
        const whole = recover(folder, 'whole.log');
        assert.deepStrictEqual([whole.stderr, whole.config.recoveryData.outputs], ['', { '2_3': ['kept'], '2_4': ['last'] }]);
        fs.writeFileSync(path.join(folder, 'middle.log'), log + half + '\n' + entry('fired', 1, 2, 5, ['later']));
        const refused = recover(folder, 'middle.log');
        assert.strictEqual(refused.status, 1);
        assert.match(refused.stderr, /SyntaxError/);
    });

    await test('hflow recover opens the workflow file of the run, or workflow.json if the log names none', () => {
        for (const [given, name] of [['other.json', 'other.json'], ['.', 'workflow.json']]) {
            const folder = folderWith({ 'other.json': '' });
            fs.symlinkSync('other.json', path.join(folder, 'workflow.json'));
            const run = hflowRun(folder, { '<workflow_dir_or_file>': given, '--persist': true });
            assert.strictEqual(run.file, name); // as given, not resolved
            const { file, config } = recover(folder, lastLog(folder));
            assert.deepStrictEqual([file, config.workdir], [path.join(folder, name), folder]);
        }
        const folder = folderWith({ 'run.log': '' });
        fs.writeFileSync(path.join(folder, 'run.log'), entry('info', folder, '{}'));
        assert.strictEqual(recover(folder, 'run.log').file, path.join(folder, 'workflow.json'));
    });

    await test('hflow recover has the variables of the run and its own, which win, and so has the next one', () => {
        const folder = folderWith({});
        const has = ({ vars }, a, b) => assert.deepStrictEqual([vars.a, vars.b], [a, b]);
        hflowRun(folder, { '<workflow_dir_or_file>': folder, '--persist': true, '--var': ['a=1', 'b=1'] });
        has(recover(folder, lastLog(folder), ['b=2']), '1', '2');
        has(recover(folder, lastLog(folder)), '1', '2');
        fs.writeFileSync(path.join(folder, 'run.log'), entry('info', folder, '{}'));
        has(recover(folder, 'run.log', ['b=2']), undefined, '2');
    });

    await test('two firings overlap, the second finishes first: each log entry has the id of its own firing', () => {
        const load = Module._load;
        Module._load = function(request) {
            return ['async', 'log4js'].includes(request) ? {} : load.apply(this, arguments);
        };
        let ProcLogic;
        try {
            ({ ProcLogic } = require('../engine2/process.js'));
        } finally {
            Module._load = load;
        }
        const proc = new ProcLogic(), events = [], finish = {};
        Object.assign(proc, {
            appId: 1, procId: 2, outs: [5], fullInfo: { cinset: {}, coutset: {} },
            engine: { eventServer: { emit: (log, event) => events.push(event) } },
            wflib: { invokeProcFunction: (appId, procId, firingId, ...rest) => {
                finish[firingId] = () => rest.at(-1)(null, [], [{ data: ['result ' + firingId] }]);
            } },
        });
        for (const id of [3, 4]) {
            proc.firingId = id;
            proc.invokeFunction(() => {});
        }
        finish[4]();
        finish[3]();
        assert.deepStrictEqual(events, [4, 3].map((id) =>
            ['fired', 1, 2, id, [{ data: ['result ' + id], _id: 5, source: 2, firingId: id }], []]));
    });

    process.exit(failed ? 1 : 0);
}

main().catch((err) => {
    console.log('not ok - ' + err.stack);
    process.exit(1);
});
