const fs = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline');
const { Problem, outputDirectory, saveEpisode } = require('./output');

const api = 'https://online.njtech.edu.cn/api/v2';

async function readToken(root) {
    let config;
    try {
        const text = await fs.readFile(path.join(root, 'config.json'), 'utf8');
        config = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (error) {
        if (error.code === 'ENOENT') {
            throw new Problem('缺少 config.json。请按照 README 在 main.ps1 同级目录手动创建。');
        }
        throw new Problem('无法读取 config.json，请检查文件权限和 JSON 格式。');
    }
    const token = config?.online_token;
    if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token) || /[;,"]/.test(token)) {
        throw new Problem('config.json 中的 online_token 为空或格式无效，请检查手动授权。');
    }
    return token;
}

async function askForId() {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        process.stdout.write('请输入视频 ID: ');
        for await (const line of rl) return line;
        return '';
    } finally {
        rl.close();
    }
}

async function getData(request, url, token) {
    let response;
    try {
        response = await request(url, {
            headers: { Cookie: 'online_token=' + token },
            redirect: 'error'
        });
    } catch {
        throw new Problem('无法读取视频信息，请检查连接及手动授权。');
    }
    if (response.status !== 200) {
        await response.body?.cancel();
        throw new Problem('读取视频信息失败（HTTP ' + response.status + '），请检查视频 ID 和手动授权。');
    }
    try {
        return await response.json();
    } catch {
        throw new Problem('视频信息不是有效的 JSON，请检查手动授权。');
    }
}

function validId(id) {
    return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id);
}

function episodeUrl(episode) {
    const value = episode?.url;
    const invalid = new Problem('列表中有无效的文件地址，本次未开始下载。');
    if (typeof value !== 'string' || !/^https?:\/\/[^/\s]/i.test(value) || /[\x00-\x1f\\]/.test(value)) {
        throw invalid;
    }
    let url;
    try {
        url = new URL(value);
    } catch {
        throw invalid;
    }
    if (url.username || url.password) throw invalid;
    return url.href.replace(/\(/g, '%28').replace(/\)/g, '%29');
}

async function run({
    root = path.resolve(__dirname, '..'),
    ask = askForId,
    request = globalThis.fetch,
    log = console.log
} = {}) {
    if (!request) throw new Problem('请使用支持内置 fetch 的 Node.js，建议 22 或更高版本。');
    const token = await readToken(root);
    const id = (await ask()).trim();
    if (!validId(id)) throw new Problem('请输入有效的视频 ID，不要输入网址或路径。');

    const video = await getData(request, api + '/videos/' + id + '?id=' + id, token);
    const season = Array.isArray(video?.seasons) ? video.seasons[0]?.id : undefined;
    if (!validId(season) && !(Number.isSafeInteger(season) && season >= 0)) {
        throw new Problem('未找到可用的首个分季，请检查视频 ID 和权限。');
    }
    const data = await getData(request, api + '/video_seasons/' + season + '?order=asc&orderBy=index', token);
    if (!Array.isArray(data?.episodes) || data.episodes.length === 0) {
        throw new Problem('分季没有可下载的文件。请检查视频 ID 和权限。');
    }

    // Validate the complete response before creating files. Never reuse a previous run's list.
    const urls = data.episodes.map(episodeUrl);
    const folder = await outputDirectory(root, id);
    let saved = 0;
    log('保存目录：' + folder);
    for (const [index, url] of urls.entries()) {
        log('正在处理第 ' + (index + 1) + ' 个文件，共 ' + urls.length + ' 个。');
        const result = await saveEpisode(request, url, folder, index + 1);
        if (result.saved) saved++;
        log((result.saved ? '已保存 ' : '同名文件已存在，跳过 ') + result.filename);
    }
    log('已保存 ' + saved + ' 个文件，跳过 ' + (urls.length - saved) + ' 个已有文件。');
}

if (require.main === module) {
    run().catch(error => {
        // Native errors may contain signed URLs, credentials or fragments of the response.
        console.error(error instanceof Problem ? error.message : '操作失败，请检查本地目录权限与可用空间。');
        process.exitCode = 1;
    });
}

module.exports = { run };
