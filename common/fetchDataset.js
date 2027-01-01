/**
 * Gets the files of a workflow package, for `hflow fetch`.
 *
 * A package is a folder with 'workflow.json', small files that its tasks read,
 * and 'ro-crate-metadata.json', a description in the RO-Crate format that lists
 * every file. An input image is listed by its web address and may be missing.
 *
 * '.dataset' in the folder belongs to this module. It has the partial downloads
 * and, after a complete fetch, the file 'complete' with the SHA-256 of the
 * description and the address of the package, if there was one.
 */
const fs = require('fs'), http = require('http'), https = require('https'), path = require('path');
const { createHash } = require('crypto');
const { buffer } = require('stream/consumers');
const { pipeline } = require('stream/promises');
const { setTimeout: sleep } = require('timers/promises');

const DESCRIPTION = 'ro-crate-metadata.json', WORKFLOW = 'workflow.json';
const MAX_REDIRECTS = 5, MAX_FAILED = 20; // no new download starts after so many failed files

// The message is empty if a host has several addresses and none accepts the connection.
const reason = (err) => err.message || err.code;

const isAddress = (value) => typeof value === 'string' && /^https?:\/\//i.test(value);

// Resolves to the response, with any status.
function request(url, idleMs) {
    return new Promise((resolve, reject) => {
        // The DSS archive drops a request without a User-Agent
        const options = { timeout: idleMs, headers: { 'User-Agent': 'node' } };
        let stream = (/^https:/i.test(url) ? https : http).get(url, options, (response) => {
            stream = response; // its reader gets an error only from the response itself
            resolve(response);
        }).on('error', (err) => {
            reject(err);
            // Without a length, a response that breaks off would seem complete. A complete one may still be read.
            if (!stream.complete) stream.destroy(err);
        }).on('timeout', () => stream.destroy(Error(`no data arrived for ${idleMs / 1000} s`)))
            .on('close', () => reject(Error('the connection was closed without an answer'))); // no effect after one
    });
}

// Resolves to the response with the file, after redirects.
async function get(url, idleMs) {
    for (let n = 0; n <= MAX_REDIRECTS; n++) {
        const response = await request(url, idleMs);
        const { statusCode, headers: { location } } = response;
        if (statusCode === 200) return response;
        response.destroy();
        if (![301, 302, 303, 307, 308].includes(statusCode) || !location) {
            // S3 answers 403 for a missing file if the public may not list the bucket
            const hint = statusCode === 403 ? ', missing or not public' : '';
            throw Object.assign(Error(`HTTP status ${statusCode}${hint}`), { gone: [403, 404].includes(statusCode) });
        }
        url = new URL(location, url);
    }
    throw Error(`more than ${MAX_REDIRECTS} redirects`);
}

// Tries the addresses of a file in turn, 3 times. 'read' gets the response and
// returns a promise. A failure of it is a failed try.
async function download({ urls, sum }, idleMs, pauseMs, read) {
    for (const pause of [pauseMs, 5 * pauseMs, null]) {
        let error;
        for (const url of urls) {
            try {
                const response = await get(url, idleMs);
                if (sum === undefined && /^text\/html/i.test(response.headers['content-type'])) {
                    response.destroy();
                    throw Error('a web page came instead of the file');
                }
                return await read(response);
            } catch (err) {
                error = Error(`${url}: ${reason(err)}`);
                if (err.gone) urls = urls.filter((other) => other !== url);
            }
        }
        if (!urls.length || pause === null) throw error;
        console.error(`${error.message}, trying the file again in ${pause / 1000} s`);
        await sleep(pause);
    }
}

async function sha256(file) {
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

// A symbolic link to a file is one too.
const isFile = (name) => fs.existsSync(name) && fs.statSync(name).isFile();

// A file without a SHA-256 in the description is right if it is there.
const isRight = async (file, sum) => isFile(file) && (sum === undefined || await sha256(file) === sum);

// Returns the files in the description. An image has its own web addresses, any
// other file lies beside the description, at 'address' if the package has one.
function listFiles(description, address) {
    const entries = new Map(JSON.parse(description)['@graph'].map((entry) => [entry['@id'], entry]));
    const { hasPart = [] } = entries.get('./') || {}, names = new Set([DESCRIPTION]);
    const files = [].concat(hasPart).map(({ '@id': id }) => {
        const entry = entries.get(id), isImage = isAddress(id);
        if (!entry) throw Error(`the description lists ${id}, but has no entry for it`);
        const name = isImage ? entry.localPath : id, sum = entry.sha256, contentUrl = [].concat(entry.contentUrl || []);
        if (typeof name !== 'string' || !/^[\w-][\w.-]*$/.test(name)) {
            throw Error(`the file name ${name} of ${id} is not allowed`);
        }
        if (names.has(name)) throw Error(`the file name ${name} of ${id} is taken by another file`);
        names.add(name);
        if (sum !== undefined && (typeof sum !== 'string' || !/^[0-9a-f]{64}$/.test(sum))) {
            throw Error(`the SHA-256 of ${name} in the description is not 64 characters 0-9 and a-f`);
        }
        const urls = !isImage ? [`${address}/${name}`] : contentUrl.length ? contentUrl : [id];
        if (isImage && !urls.every(isAddress)) throw Error(`an address of ${name} is not an http or https address`);
        return { name, sum, isImage, urls };
    });
    if (!files.some(({ name, isImage }) => name === WORKFLOW && !isImage)) {
        throw Error(`the description does not list ${WORKFLOW} as a file beside it`);
    }
    return files;
}

/**
 * Puts a complete workflow package into a folder, or completes the package in
 * a folder. Files that are there and right are kept. Ends at once if a former
 * call has completed the package and all files are there. Every error names the source.
 *
 * @param {string} source    - web address of the package, or the folder that has it
 * @param {string} [folder]  - where a package from the web goes, is created if it does not exist
 * @param {number} [idleMs]  - a download that gets no data for so long is broken
 * @param {number} [pauseMs] - pause after the first try of a file; after the second it is 5 times as long
 */
async function fetchDataset(source, folder, idleMs = 60000, pauseMs = 1000) {
    const address = folder == null ? '' : source.replace(/\/+$/, '');
    const at = (name) => path.join(folder ?? source, name), stored = at(DESCRIPTION);
    const state = at('.dataset'), mark = path.join(state, 'complete');
    const failed = []; // a line for each file

    async function fetchFile({ name, sum, urls }) {
        const part = path.join(state, name + '.part');
        await download({ urls, sum }, idleMs, pauseMs, async (response) => {
            await pipeline(response, fs.createWriteStream(part));
            if (!await isRight(part, sum)) throw Error('wrong SHA-256');
            fs.renameSync(part, at(name));
        });
    }

    // Fetches the files that are not there or wrong, 4 at a time.
    const fetchFiles = (files) => Promise.all([1, 2, 3, 4].map(async () => {
        while (files.length && failed.length < MAX_FAILED) {
            const file = files.shift();
            try {
                if (!await isRight(at(file.name), file.sum)) await fetchFile(file);
            } catch (err) {
                failed.push(`${file.name}: ${reason(err)}`);
            }
        }
    }));

    try {
        if (folder == null && isAddress(source)) throw Error('the folder for the package is not given');
        if (folder != null && !isAddress(address)) throw Error('the address has to start with http:// or https://');
        let description = fs.existsSync(stored) ? fs.readFileSync(stored) : null;
        const [markedSum, markedAddress] = fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').split('\n') : [];
        const isComplete = description && markedSum === await sha256(stored);
        if (!description && !address) throw Error(`${stored} is missing`);
        if (!description && fs.existsSync(at(WORKFLOW))) {
            throw Error(`${at(WORKFLOW)} is there without ${DESCRIPTION}, nothing was changed`);
        }
        if (address && !(isComplete && markedAddress === address)) {
            const published = await download({ urls: [`${address}/${DESCRIPTION}`] }, idleMs, pauseMs, buffer);
            if (description && !description.equals(published)) {
                throw Error(`${stored} differs from the one at the address, nothing was changed`);
            }
            description = published;
        }

        const files = listFiles(description, address);
        for (const { name, sum } of files.filter(({ isImage }) => !isImage)) {
            const isThere = fs.existsSync(at(name));
            if (!isThere && !address) throw Error(`${at(name)} is missing`);
            if (isThere && !await isRight(at(name), sum)) {
                throw Error(`${at(name)} is not a file or has a wrong SHA-256, nothing was changed`);
            }
        }
        if (isComplete && files.every(({ name }) => isFile(at(name)))) {
            if (address && markedAddress !== address) fs.writeFileSync(mark, `${markedSum}\n${address}`);
            return;
        }

        fs.rmSync(state, { recursive: true, force: true });
        fs.mkdirSync(state, { recursive: true });
        if (!fs.existsSync(stored)) {
            fs.writeFileSync(path.join(state, DESCRIPTION), description);
            fs.renameSync(path.join(state, DESCRIPTION), stored);
        }
        // The files beside the description that are there were checked above. They stay, also if they change now.
        const wanted = files.filter(({ name, isImage }) => isImage || !fs.existsSync(at(name)));
        await fetchFiles(wanted.filter(({ name }) => name !== WORKFLOW));
        if (!failed.length) await fetchFiles(wanted.filter(({ name }) => name === WORKFLOW));
        if (failed.length) {
            throw Error(`these files failed (after ${MAX_FAILED}, no new one is started):\n${failed.join('\n')}`);
        }
        fs.writeFileSync(mark, `${await sha256(stored)}\n${address}`);
    } catch (err) {
        throw Error(`cannot fetch ${source}: ${reason(err)}`);
    }
}

exports.fetchDataset = fetchDataset;
