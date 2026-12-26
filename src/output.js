const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

class Problem extends Error {}

async function outputDirectory(root, id) {
    let dir = root;
    for (const name of ['media', 'video-' + id]) {
        dir = path.join(dir, name);
        try {
            await fs.mkdir(dir);
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
        // Do not follow a pre-existing link or Windows directory junction.
        const stat = await fs.lstat(dir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
            throw new Problem('保存位置不是普通目录，请检查 media 及其子目录。');
        }
    }
    return dir;
}

async function existingFile(target) {
    try {
        const stat = await fs.lstat(target);
        if (stat.isFile()) return true;
        throw new Problem('目标位置不是普通文件，已停止。请检查 media 中的同名路径。');
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
    }
}

async function writeComplete(response, file) {
    const type = response.headers.get('content-type') || '';
    if (response.status !== 200 || !response.body || response.headers.has('content-range') ||
        /^(text\/)|json|xml|mpegurl/i.test(type)) {
        await response.body?.cancel();
        throw new Problem('没有返回完整文件（HTTP ' + response.status + '），请检查手动授权和文件状态。');
    }
    const stream = file.createWriteStream();
    await pipeline(Readable.fromWeb(response.body), stream);
    const expected = response.headers.get('content-length');
    if (!stream.bytesWritten || (expected !== null && Number(expected) !== stream.bytesWritten)) {
        throw new Problem('文件为空或长度与响应不符，未保存。');
    }
}

async function saveEpisode(request, url, folder, number) {
    // The server can supply a media extension, never a directory or local basename.
    const suffix = new URL(url).pathname.match(/\.(mp4|m4v|webm|mkv|mov|flv|avi|ts|mp3|m4a|wav|aac|ogg)$/i);
    const filename = String(number).padStart(3, '0') + (suffix ? suffix[0].toLowerCase() : '.bin');
    const target = path.join(folder, filename);
    if (await existingFile(target)) return { filename, saved: false };

    const temp = path.join(folder, '.' + randomUUID() + '.part');
    const file = await fs.open(temp, 'wx', 0o600);
    try {
        // No Cookie header is forwarded to file servers.
        const response = await request(url, { redirect: 'error', headers: { 'Accept-Encoding': 'identity' } });
        await writeComplete(response, file);
        try {
            // link is atomic and refuses replacement even if another run won the race.
            await fs.link(temp, target);
        } catch (error) {
            if (error.code === 'EEXIST' && await existingFile(target)) return { filename, saved: false };
            throw new Problem('无法发布文件，请确认保存目录可写且文件系统支持硬链接。');
        }
        return { filename, saved: true };
    } catch (error) {
        if (error instanceof Problem) throw new Problem(filename + '：' + error.message);
        throw new Problem(filename + '：传输或写入失败，请检查连接、目录权限和剩余空间。');
    } finally {
        await file.close();
        await fs.unlink(temp);
    }
}

module.exports = { outputDirectory, saveEpisode, Problem };
