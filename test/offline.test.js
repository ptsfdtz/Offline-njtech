const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { run } = require('../src/index');

const bytes = Uint8Array.of(5, 7, 9);
const first = { url: 'https://files.invalid/../../folder/a b(1).MP4?signature=private' };
const second = { url: 'https://files.invalid/%2e%2e/%5Cfoo.exe?name=movie.mp4' };
const video = { seasons: [{ id: 17 }, { id: 18 }] };
const config = '{"online_token":"fake-token"}';

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(__dirname, '.case-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const settings = path.join(root, 'config.json');
    await fs.writeFile(settings, '\uFEFF' + config);
    const list = path.join(root, 'urls.txt');
    await fs.writeFile(list, 'stale list, do not touch');
    const folder = path.join(root, 'media', 'video-123');
    const calls = [];
    const logs = [];
    async function start({
        id = '123',
        info = () => Response.json(video),
        episodes = () => Response.json({ episodes: [first] }),
        file = () => new Response(bytes)
    } = {}) {
        let step = 0;
        return run({
            root,
            ask: async () => id,
            log: message => logs.push(message),
            request: async (url, options) => {
                calls.push({ url, options });
                const handler = [info, episodes][step++] || file;
                return handler(url);
            }
        });
    }
    return { root, settings, list, folder, calls, logs, start };
}

test('missing, malformed or unsafe configuration and invalid IDs stop before any request', async t => {
    const { settings, start, calls } = await fixture(t);
    await fs.unlink(settings);
    await assert.rejects(start(), /缺少 config.json/);
    for (const text of ['{', 'null', '{}', '{"online_token":" "}', '{"online_token":"x;extra=y"}']) {
        await fs.writeFile(settings, text);
        await assert.rejects(start(), /config.json/);
    }
    await fs.writeFile(settings, config);
    for (const id of ['', '  ', 'x/y', '..', 'a?b', '123#', '1'.repeat(129)]) {
        await assert.rejects(start({ id }), /视频 ID/);
    }
    assert.equal(calls.length, 0);
});

test('failed or malformed metadata never consumes the previous list or starts a file', async t => {
    const { start, root, list, calls } = await fixture(t);
    await assert.rejects(start({ info: () => new Response('private', { status: 403 }) }), /HTTP 403/);
    await assert.rejects(start({ info: () => new Response('bad') }), /JSON/);
    for (const seasons of [null, [], [{ id: '../x' }], [{ id: null }]]) {
        await assert.rejects(start({ info: () => Response.json({ seasons }) }), /分季/);
    }
    for (const episodes of [null, [], [first, null], [first, { url: 'file:///tmp/name' }],
        [{ url: 'https://me:secret@files.invalid/x' }], [{ url: 'https://bad host/' }]]) {
        await assert.rejects(start({ episodes: () => Response.json({ episodes }) }), /分季|地址/);
    }
    assert.ok(calls.every(({ url }) => url.startsWith('https://online.njtech.edu.cn/api/v2/')));
    assert.equal(await fs.readFile(list, 'utf8'), 'stale list, do not touch');
    assert.deepEqual((await fs.readdir(root)).sort(), ['config.json', 'urls.txt']);
});

test('only the first season is used; local names, logs and media requests exclude credentials', async t => {
    const { start, folder, calls, logs, list } = await fixture(t);
    await start({
        id: ' 123 ',
        episodes: () => Response.json({ episodes: [first, second] }),
        file: () => new Response(bytes, { headers: { 'content-length': '3' } })
    });
    assert.deepEqual(calls.map(item => item.url), [
        'https://online.njtech.edu.cn/api/v2/videos/123?id=123',
        'https://online.njtech.edu.cn/api/v2/video_seasons/17?order=asc&orderBy=index',
        'https://files.invalid/folder/a%20b%281%29.MP4?signature=private',
        'https://files.invalid/%5Cfoo.exe?name=movie.mp4'
    ]);
    calls.forEach(({ options }, i) => {
        assert.equal(options.headers.Cookie, i < 2 ? 'online_token=fake-token' : undefined);
        assert.equal(options.redirect, 'error');
    });
    assert.doesNotMatch(logs.join(' '), /fake-token|signature|files\.invalid/);
    assert.equal(await fs.readFile(list, 'utf8'), 'stale list, do not touch');
    assert.deepEqual((await fs.readdir(folder)).sort(), ['001.mp4', '002.bin']);
    assert.deepEqual(await fs.readFile(path.join(folder, '001.mp4')), Buffer.from(bytes));
});

test('reruns skip existing files without deleting unrelated partial files', async t => {
    const { start, folder, calls, logs } = await fixture(t);
    await fs.mkdir(folder, { recursive: true });
    const target = path.join(folder, '001.mp4');
    await fs.writeFile(target, 'original');
    await fs.writeFile(path.join(folder, '.other.part'), 'unrelated');
    await start();
    assert.equal(calls.length, 2);
    assert.match(logs.at(-1), /跳过 1/);
    assert.equal(await fs.readFile(target, 'utf8'), 'original');
    assert.equal(await fs.readFile(path.join(folder, '.other.part'), 'utf8'), 'unrelated');
});

test('bad status, login page, empty body, wrong length and interrupted streams leave no partial files', async t => {
    const { start, folder } = await fixture(t);
    for (const file of [
        () => new Response(bytes, { status: 403 }),
        () => new Response(bytes, { status: 206 }),
        () => new Response('<html>login</html>', { headers: { 'content-type': 'text/html' } }),
        () => new Response(new Uint8Array()),
        () => new Response(bytes, { headers: { 'content-length': '5' } }),
        () => { throw new Error('signed-URL'); },
        () => new Response(new ReadableStream({
            start(controller) { controller.enqueue(bytes); },
            pull(controller) { controller.error(new Error('interrupted')); }
        }))
    ]) {
        await assert.rejects(start({ file }), /^Error: 001\.mp4：/);
        assert.deepEqual(await fs.readdir(folder), []);
    }
});

test('a concurrent writer cannot be overwritten between the initial check and publication', async t => {
    const { start, folder, logs } = await fixture(t);
    const target = path.join(folder, '001.mp4');
    await start({ file: async () => {
        assert.match((await fs.readdir(folder))[0], /\.part$/);
        await fs.writeFile(target, 'other process', { flag: 'wx' });
        return new Response(bytes);
    } });
    assert.match(logs.at(-1), /跳过 1/);
    assert.equal(await fs.readFile(target, 'utf8'), 'other process');
    assert.deepEqual(await fs.readdir(folder), ['001.mp4']);
});

test('when hard links are unavailable the program never falls back to an overwriting copy', async t => {
    const { start, folder } = await fixture(t);
    t.mock.method(fs, 'link', async () => {
        throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' });
    });
    await assert.rejects(start(), /硬链接/);
    assert.deepEqual(await fs.readdir(folder), []);
});

test('a directory link or junction cannot redirect output', async t => {
    const { root, start, calls } = await fixture(t);
    const unrelated = path.join(root, 'unrelated');
    await fs.mkdir(unrelated);
    await fs.symlink(unrelated, path.join(root, 'media'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(start(), /不是普通目录/);
    assert.equal(calls.length, 2);
    assert.deepEqual(await fs.readdir(unrelated), []);
});

test('a retry after interruption keeps the completed file and fetches only the missing one', async t => {
    const { start, folder, calls } = await fixture(t);
    const episodes = () => Response.json({ episodes: [first, second] });
    await assert.rejects(start({
        episodes,
        file: url => url.includes('foo') ? new Response(null, { status: 500 }) : new Response(bytes)
    }), /002\.bin/);
    assert.deepEqual(await fs.readdir(folder), ['001.mp4']);
    calls.length = 0;
    await start({ episodes, file: () => new Response(Uint8Array.of(1)) });
    assert.equal(calls.length, 3);
    assert.match(calls[2].url, /foo/);
    assert.deepEqual(await fs.readFile(path.join(folder, '001.mp4')), Buffer.from(bytes));
    assert.deepEqual(await fs.readFile(path.join(folder, '002.bin')), Buffer.from([1]));
});

test('the CLI resolves configuration relative to the script and fails closed on errors or EOF', async t => {
    const { root, settings } = await fixture(t);
    const source = path.join(root, 'src');
    await fs.mkdir(source);
    for (const name of ['index.js', 'output.js']) {
        await fs.copyFile(path.join(__dirname, '..', 'src', name), path.join(source, name));
    }
    const stub = path.join(root, 'stub.cjs');
    await fs.writeFile(stub, 'globalThis.fetch = () => { throw new Error("private request") };');
    const cli = input => spawnSync(process.execPath, ['--require', stub, path.join(source, 'index.js')], {
        input, cwd: source, encoding: 'utf8', timeout: 5000
    });
    const failed = cli('123\n');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /无法读取视频信息/);
    assert.doesNotMatch(failed.stderr, /fake-token|private request/);
    const empty = cli('');
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /视频 ID/);
    await fs.unlink(settings);
    const missing = cli('123\n');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /缺少 config.json/);
});
