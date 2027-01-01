/**
 * Tests for common/fetchDataset.js, which the command 'hflow fetch' runs to
 * get the input of a workflow from a web address.
 * A web server in this process is the source. 'fault' replaces its answer for
 * single files: an error, a broken or a stalled connection. To interrupt a
 * fetch, the module runs in a child process, which is killed when the server
 * sees the request for a certain file.
 * Self-contained: needs tar, but no installed dependencies and no network.
 * Run with:  node tests/fetchDataset.js
 */
const assert = require('assert');
const { createHash } = require('crypto');
const { execFileSync, spawn } = require('child_process');
const dns = require('dns');
const { once } = require('events');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const MODULE = path.join(__dirname, '..', 'common', 'fetchDataset.js');
// The pauses between the tries are short here.
const fetchDataset = (address, folder, idleMs, pauseMs = 1) =>
    require(MODULE).fetchDataset(address, folder, idleMs, pauseMs);

const DESCRIPTION = 'ro-crate-metadata.json';
const SHORT_LIMIT = 300; // ms without data, for the tests in which the source stalls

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
let requests = [];      // names of the requested files, in order
let connections = 0;
let fault = () => false; // (name, response, content) => true if it took over the answer

const server = http.createServer((request, response) => {
    const name = path.basename(request.url), content = published[request.url];
    requests.push(name);
    if (fault(name, response, content)) return;
    response.statusCode = content ? 200 : 404;
    response.end(content);
}).on('connection', () => connections++);

const sha256 = (content) => createHash('sha256').update(content).digest('hex');

// 'files' is a list of [name, content] in the order of the description.
function describe(identifier, files) {
    return { '@graph': [
        { '@id': DESCRIPTION, '@type': 'CreativeWork', about: { '@id': './' } },
        { '@id': './', '@type': 'Dataset', identifier, hasPart: files.map(([name]) => ({ '@id': name })) },
        ...files.map(([name, content]) => ({ '@id': name, '@type': 'File', sha256: sha256(content) })),
    ] };
}

// Returns the address at which the files and the description can be fetched.
function publish(place, files, description = describe(place, files)) {
    for (const [name, content] of files) published[`/${place}/${name}`] = content;
    published[`/${place}/${DESCRIPTION}`] = JSON.stringify(description);
    return `http://127.0.0.1:${server.address().port}/${place}`;
}

function tar(files) {
    const folder = newFolder();
    for (const name in files) {
        fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
        fs.writeFileSync(path.join(folder, name), files[name]);
    }
    return execFileSync('tar', ['-cf', '-', ...Object.keys(files)], { cwd: folder });
}

// ---- the folder ----

let folders = 0;
const newFolder = () => path.join(tmp, String(++folders)); // does not exist yet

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

// The call has to fail without a change in the folder.
async function refuses(address, folder, ...texts) {
    const before = listing(folder), existed = fs.existsSync(folder);
    await fails(fetchDataset(address, folder), address, ...texts);
    assert.deepStrictEqual(listing(folder), before);
    assert.strictEqual(fs.existsSync(folder), existed);
}

let count = 0, failed = 0;
async function test(name, body) {
    count++;
    requests = [];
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
    const images = { 'images/a.fits': 'image a', 'images/b.fits': 'image b' };
    const files = [['workflow.json', workflow], ['images.tar', tar(images)], ['tables.tbl', 'a table']];
    const order = ['images.tar', 'tables.tbl', 'workflow.json'];
    const everything = [DESCRIPTION, ...order];
    const place = 'montage/test/v1', address = publish(place, files);
    const complete = { ...images, 'images/': '', 'tables.tbl': 'a table', 'workflow.json': workflow,
        '.dataset/': '', ['.dataset/' + DESCRIPTION]: published[`/${place}/${DESCRIPTION}`] };

    // The call has to fetch every file and to leave the complete data set.
    async function fetchesEverything(folder) {
        requests = [];
        await fetchDataset(address, folder);
        assert.deepStrictEqual(requests, everything);
        assert.deepStrictEqual(listing(folder), complete);
        return folder;
    }

    await test('a new folder ends complete and equal to the source, workflow.json comes last', async () => {
        const before = connections;
        await fetchesEverything(newFolder());
        // A kept connection could be closed by the server while an archive is unpacked.
        assert.strictEqual(connections - before, requests.length, 'not every request has its own connection');
    });

    await test('a second call ends without a request, also with another host in the address', async () => {
        const folder = await fetchesEverything(newFolder());
        requests = [];
        await fetchDataset(address, folder);
        await fetchDataset(`https://unreachable.invalid/${place}/`, folder);
        assert.deepStrictEqual(requests, []);
        assert.deepStrictEqual(listing(folder), complete);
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
        ['stalls before the answer', 'no data', () => {}],
        ['stalls during the answer', 'no data', startAnswer],
    ];
    for (const [what, text, answer] of faults) {
        for (const file of everything) {
            if (file === DESCRIPTION && text === 'SHA-256') continue; // nothing lists its checksum
            await test(`${file} ${what}: an error with its address after 3 tries`, async () => {
                const folder = newFolder();
                fault = (name, response, content) => name === file && (answer(response, content), true);
                await fails(fetchDataset(address, folder, text === 'no data' ? SHORT_LIMIT : undefined),
                    `${address}/${file}`, text);
                assert.deepStrictEqual(requests,
                    everything.slice(0, everything.indexOf(file)).concat([file, file, file]));
                assert.ok(!fs.existsSync(path.join(folder, 'workflow.json')));
                if (file === DESCRIPTION) assert.ok(!fs.existsSync(folder));
                fault = () => false;
                await fetchesEverything(folder);
            });
        }
    }

    await test('a host with two IP addresses, both refuse the connection: an error with the reason', async () => {
        const closed = net.createServer().listen(0, '127.0.0.1');
        await once(closed, 'listening');
        const port = closed.address().port;
        closed.close();
        await once(closed, 'close');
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

    async function interrupt(folder, file) {
        const reached = new Promise((resolve) => {
            fault = (name) => name === file && (resolve(), true);
        });
        const child = spawn(process.execPath,
            ['-e', 'require(process.argv[1]).fetchDataset(process.argv[2], process.argv[3])', MODULE, address, folder]);
        children.push(child);
        await reached;
        child.kill('SIGKILL');
        await once(child, 'exit');
        fault = () => false;
    }
    for (const file of everything) {
        await test(`interrupted at ${file}: the next call fetches everything`, async () => {
            const folder = newFolder();
            await interrupt(folder, file);
            await fetchesEverything(folder);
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
        await fetchesEverything(folder);
        await fetchesEverything(onlyState(folder));
    });

    for (const left of ['nothing', '.dataset of a complete fetch']) {
        await test(`an archive holds workflow.json, the next file is missing, in a folder with ${left}`, async () => {
            const trap = publish('montage/trap/v1', [['images.tar', tar({ 'workflow.json': workflow })],
                ['tables.tbl', 'a table'], ['workflow.json', workflow]]);
            let folder = newFolder();
            if (left !== 'nothing') {
                await fetchDataset(trap, folder);
                folder = onlyState(folder);
            }
            fault = (name, response) => name === 'tables.tbl' && response.writeHead(404).end();
            await fails(fetchDataset(trap, folder), trap + '/tables.tbl');
            assert.strictEqual(listing(folder)['workflow.json'], workflow);
            fault = () => false;
            await refuses(trap, folder, path.join(folder, 'workflow.json'));
        });
    }

    await test('a .tar file that is not an archive: an error with its address, also in the next call', async () => {
        const broken = publish('montage/no-archive/v1',
            [['images.tar', 'not an archive'], ['workflow.json', workflow]]);
        const folder = newFolder();
        for (const call of [1, 2]) {
            await fails(fetchDataset(broken, folder), broken + '/images.tar');
            assert.ok(!fs.existsSync(path.join(folder, 'workflow.json')), 'workflow.json after call ' + call);
        }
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
        assert.deepStrictEqual(requests, []);
    });

    await test('a complete fetch of another data set: an error, nothing is changed or requested', async () => {
        const other = publish('montage/test/v2', files);
        const folder = await fetchesEverything(newFolder());
        requests = [];
        await refuses(other, folder, path.join(folder, 'workflow.json'));
        assert.deepStrictEqual(requests, []);
    });

    await test('an identifier that is not the end of the address: an error, nothing is changed', async () => {
        const wrong = publish('montage/wrong-place/v1', files, describe(place, files));
        const partOfName = publish('montage/test/rev1', files, describe('v1', files));
        for (const folder of [newFolder(), onlyState(await fetchesEverything(newFolder()))]) {
            await refuses(wrong, folder, place);
            await refuses(partOfName, folder, 'v1');
        }
    });

    for (const name of ['images/a.tar', '../a.tar', '/a.tar', '.a.tar', '.dataset', '..']) {
        await test(`the file name ${name} is refused, nothing is changed`, async () => {
            const bad = 'montage/bad/v1', list = [...files, [name, 'content']];
            await refuses(publish(bad, list), newFolder(), name);
            assert.deepStrictEqual(requests, [DESCRIPTION]);
        });
    }

    const incomplete = [
        ['without workflow.json', 'workflow.json', (graph) => { graph[1].hasPart.shift(); }],
        ['without a list of files', 'workflow.json', (graph) => { delete graph[1].hasPart; }],
        ['without the entry of a listed file', 'tables.tbl', (graph) => { graph.pop(); }],
        ['without the checksum of a listed file', 'tables.tbl', (graph) => { delete graph[4].sha256; }],
        ['with a checksum in capitals', 'tables.tbl', (_, table) => { table.sha256 = table.sha256.toUpperCase(); }],
        ['with a checksum that is too short', 'tables.tbl', (_, table) => { table.sha256 = table.sha256.slice(1); }],
        ['with a checksum in a list', 'tables.tbl', (_, table) => { table.sha256 = [table.sha256]; }],
    ];
    for (const [what, text, change] of incomplete) {
        await test(`a description ${what} is refused, nothing is changed`, async () => {
            const bad = 'montage/bad/v1', description = describe(bad, files);
            change(description['@graph'], description['@graph'][4]);
            await refuses(publish(bad, files, description), newFolder(), text);
            assert.deepStrictEqual(requests, [DESCRIPTION]);
        });
    }

    process.exit(failed ? 1 : 0);
}

main().catch((err) => {
    console.log('not ok - ' + err.stack);
    process.exit(1);
});
