/**
 * Gets the input of a workflow from a web address, for `hflow fetch`.
 *
 * At the address lie the files of a data set and their description in the
 * RO-Crate format, which has the SHA-256 of each file. 'workflow.json' is the
 * last file to appear in the folder; just before it, the description is stored
 * in '.dataset'. So a folder is complete if it has both and 'workflow.json'
 * has the SHA-256 from the stored description.
 */
const fs = require('fs'), http = require('http'), https = require('https'), path = require('path');
const { execFileSync } = require('child_process');
const { createHash } = require('crypto');
const { text } = require('stream/consumers');
const { pipeline } = require('stream/promises');
const { setTimeout: sleep } = require('timers/promises');

const DESCRIPTION = 'ro-crate-metadata.json', WORKFLOW = 'workflow.json';

// The message is empty if a host has several addresses and none accepts the connection.
const reason = (err) => err.message || err.code;

// Resolves to the response. Each request has its own connection, since the
// server may close a shared one while an archive is unpacked.
function get(url, idleMs) {
    return new Promise((resolve, reject) => {
        let stream = (/^https:/i.test(url) ? https : http).get(url, { agent: false, timeout: idleMs }, (response) => {
            stream = response; // its reader gets the error of a timeout only from the response itself
            if (response.statusCode === 200) return resolve(response);
            response.destroy();
            // S3 answers 403 for a missing file if the public may not list the bucket
            const hint = response.statusCode === 403 ? ', missing or not public' : '';
            reject(Error(`HTTP status ${response.statusCode}${hint}`));
        }).on('error', reject).on('timeout', () => stream.destroy(Error(`no data arrived for ${idleMs / 1000} s`)))
            .on('close', () => reject(Error('the connection was closed without an answer'))); // no effect after one
    });
}

// 'read' gets the response and returns a promise. A failure of it is a failed try.
async function download(url, idleMs, pauseMs, read) {
    const pauses = [pauseMs, 5 * pauseMs]; // between the 3 tries
    for (let n = 0; ; n++) {
        try {
            return await read(await get(url, idleMs));
        } catch (err) {
            if (n === pauses.length) throw err;
            console.error(`${url}: ${reason(err)}, trying again in ${pauses[n] / 1000} s`);
            await sleep(pauses[n]);
        }
    }
}

async function sha256(file) {
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

// Returns the names and the SHA-256 of the files in the description, workflow.json last.
function listFiles(description, address) {
    const entries = new Map(JSON.parse(description)['@graph'].map((entry) => [entry['@id'], entry]));
    const { identifier, hasPart = [] } = entries.get('./') || {};
    if (!address.endsWith('/' + identifier)) throw Error(`the address does not end with the identifier ${identifier}`);
    const files = [].concat(hasPart).map(({ '@id': name }) => ({ name, sum: (entries.get(name) || {}).sha256 }));
    for (const { name, sum } of files) {
        if (!/^[\w-][\w.-]*$/.test(name)) throw Error(`the file name ${name} is not allowed`);
        if (typeof sum !== 'string' || !/^[0-9a-f]{64}$/.test(sum)) {
            throw Error(`the SHA-256 of ${name} in the description is not 64 characters 0-9 and a-f`);
        }
    }
    if (!files.some(({ name }) => name === WORKFLOW)) throw Error(`the description does not list ${WORKFLOW}`);
    return files.sort((a, b) => (a.name === WORKFLOW) - (b.name === WORKFLOW));
}

/**
 * Fetches a data set into a folder that has no workflow.json. Does nothing if
 * the folder has the complete data set. Every error names the address.
 *
 * @param {string} address  - address of the data set, ends with its identifier
 * @param {string} folder   - is created if it does not exist
 * @param {number} [idleMs] - a download that gets no data for so long is broken
 * @param {number} [pauseMs] - pause after the first try of a file; after the second it is 5 times as long
 */
async function fetchDataset(address, folder, idleMs = 60000, pauseMs = 1000) {
    const base = address.replace(/\/+$/, ''), workflow = path.join(folder, WORKFLOW);
    const stored = path.join(folder, '.dataset', DESCRIPTION), part = path.join(folder, '.dataset', 'part');
    let url = base;
    try {
        if (fs.existsSync(workflow)) {
            let expected; // stays undefined if no description of this data set is stored
            try { expected = listFiles(fs.readFileSync(stored, 'utf8'), base).pop().sum; } catch (err) { }
            if (await sha256(workflow) === expected) return;
            throw Error(`${workflow} is not from a complete fetch of this data set, nothing was changed`);
        }
        url = `${base}/${DESCRIPTION}`;
        const description = await download(url, idleMs, pauseMs, text);
        const files = listFiles(description, base);
        fs.rmSync(stored, { force: true });
        fs.mkdirSync(path.dirname(stored), { recursive: true });
        for (const { name, sum } of files) {
            url = `${base}/${name}`;
            await download(url, idleMs, pauseMs, async (response) => {
                await pipeline(response, fs.createWriteStream(part));
                if (await sha256(part) !== sum) throw Error('wrong SHA-256');
            });
            if (name.endsWith('.tar')) {
                execFileSync('tar', ['-xof', '.dataset/part'], { cwd: folder, stdio: 'inherit' });
                fs.rmSync(part);
                continue;
            }
            if (name === WORKFLOW) { // everything else is in place
                fs.writeFileSync(stored + '.new', description);
                fs.renameSync(stored + '.new', stored);
            }
            fs.renameSync(part, path.join(folder, name));
        }
    } catch (err) {
        throw Error(`${url}: ${reason(err)}`);
    }
}

exports.fetchDataset = fetchDataset;
