/**
 * WebDAV 音乐缓存优先解析（gf 分支定制独立模块）
 *
 * 在插件解析真实播放源之前检查私有 WebDAV 目录中是否已有该曲缓存：
 * 1. progressive 直链：结合原始音源扩展名优先级并行 HEAD 常见格式，按优先级取第一个命中；
 * 2. 未命中 progressive 时 HEAD `.m4s`：复用或生成本地 DASH MPD（按 Content-Length 参与缓存键），
 *    以本地 MPD 文件路径 + DASH 交给播放引擎；
 * 3. 不做「假 mp4」兼容探测；任何异常或超时均返回 null，落回正常插件解析链。
 */
import {
    CachesDirectoryPath,
    exists,
    mkdir,
    writeFile,
} from '@dr.pogodin/react-native-fs';

import { TimeoutError, withTimeout } from '@/infra/timer';

import type { MusicItem, QualityKey } from '@/types';

/** WebDAV 音乐缓存根地址（私有服务地址，后续如需可抽入配置） */
const WEBDAV_MUSIC_BASE_URL = 'https://git.fzwise.com:81/music';

/** 本地 MPD 缓存目录（应用缓存目录下，系统可回收空间） */
const WEBDAV_MPD_DIR = `${CachesDirectoryPath}/webdav_mpd`;

/** 整轮探测共享的时间上限（毫秒），包括直链、M4S 和本地 MPD 准备 */
const PROBE_TIMEOUT_MS = 5000;

/** m4s 文件头探测读取字节数（需覆盖 moov 与 sidx box） */
const M4S_HEAD_PROBE_BYTES = 65536;

/** 普通直链按优先级排列，m4s 只走 DASH。 */
const PROGRESSIVE_EXTS = [
    'mp4',
    'mp3',
    'm4a',
    'aac',
    'flac',
    'ogg',
    'opus',
    'wav',
    'wave',
    'wma',
    'ape',
    'aiff',
    'aif',
    'webm',
    'mkv',
    'caf',
];

/** WebDAV 缓存命中结果：可直接交给播放器的 URL 与流类型 */
interface WebdavMusicCacheHit {
    url: string;
    streamType: 'progressive' | 'dash';
}

type WebdavProbeResult =
    | WebdavMusicCacheHit['streamType']
    | 'miss'
    | 'error'
    | 'timeout'
    | 'invalidMpd';

/** 命中缓存的 URL 也能识别来源，避免为播放重试修改持久化格式。 */
function isWebdavMusicCacheUrl(url: string): boolean {
    return (
        url.startsWith(WEBDAV_MUSIC_BASE_URL.replace(/\/+$/, '') + '/') ||
        url.startsWith(`file://${WEBDAV_MPD_DIR}/`)
    );
}

/**
 * 根据原始音源扩展名生成优先候选扩展名（不含 m4s）。
 * 源为 m4s 或未知时 mp4 最优先，与优先使用 mp4 缓存的策略一致。
 */
function getPriorityExts(sourceUrl?: string): string[] {
    const sourceExt = sourceUrl
        ?.match(/.*\/.+\.([^./?#]+)/)?.[1]
        ?.toLowerCase();
    const preferred =
        !sourceExt || ['m4s', 'mpd', 'm3u8'].includes(sourceExt)
            ? ['mp4', 'm4a', 'mp3']
            : [sourceExt, 'mp4', 'm4a', 'mp3'];
    return Array.from(new Set(preferred));
}

/** 清理歌曲标题/歌手中的非法文件名字符，作为 WebDAV 与本地 MPD 基础文件名 */
function getBaseFileName(item: MusicItem): string {
    return `${item.title}-${item.artist}`.replace(/[/|\\?*"<>:]/g, '_');
}

/** 构建 WebDAV 上某个媒体文件的编码 URL */
function buildMediaUrl(baseFileName: string, ext: string): string {
    const baseUrl = WEBDAV_MUSIC_BASE_URL.replace(/\/+$/, '');
    return `${baseUrl}/${encodeURIComponent(`${baseFileName}.${ext}`)}`;
}

/** 给本地绝对路径补上 file:// scheme（若已带则原样返回） */
function addFileScheme(localPath: string): string {
    return localPath.startsWith('file://') ? localPath : `file://${localPath}`;
}

/** 读取大端 32 位无符号整数（算术拼装避免位运算符号问题） */
function readUint32BE(bytes: Uint8Array, offset: number): number {
    return (
        bytes[offset]! * 16777216 +
        bytes[offset + 1]! * 65536 +
        bytes[offset + 2]! * 256 +
        bytes[offset + 3]!
    );
}

/** 解析 ISO BMFF 顶层 box 列表（用于定位 sidx 与初始化区段末尾） */
function parseTopLevelBoxes(
    bytes: Uint8Array,
): Array<{ type: string; offset: number; size: number }> {
    const boxes: Array<{ type: string; offset: number; size: number }> = [];
    let offset = 0;
    while (offset + 8 <= bytes.length) {
        let size = readUint32BE(bytes, offset);
        const type = String.fromCharCode(
            bytes[offset + 4]!,
            bytes[offset + 5]!,
            bytes[offset + 6]!,
            bytes[offset + 7]!,
        );
        // size==1 表示 64 位 largesize，此处只处理常规 32 位 size
        if (size === 0) {
            size = bytes.length - offset;
        }
        if (size < 8) {
            break;
        }
        boxes.push({ type, offset, size });
        offset += size;
        if (boxes.length > 32) {
            break;
        }
    }
    return boxes;
}

/** 从 sidx box 解析媒体时长（秒）；解析失败返回 null */
function parseSidxDurationSeconds(
    bytes: Uint8Array,
    sidxOffset: number,
    sidxSize: number,
): number | null {
    try {
        // FullBox: size(4) + type(4) + version(1) + flags(3)
        const start = sidxOffset + 8;
        if (start + 4 > bytes.length) {
            return null;
        }
        const version = bytes[start]!;
        let cursor = start + 4;
        cursor += 4; // reference_ID
        if (cursor + 4 > bytes.length) {
            return null;
        }
        const timescale = readUint32BE(bytes, cursor);
        cursor += 4;
        if (!timescale) {
            return null;
        }
        // version 0 为 32 位时间，version 1 为 64 位时间
        cursor += version === 0 ? 8 : 16;
        if (cursor + 4 > bytes.length) {
            return null;
        }
        cursor += 2; // reserved
        const referenceCount = bytes[cursor]! * 256 + bytes[cursor + 1]!;
        cursor += 2;

        let totalDuration = 0;
        for (let i = 0; i < referenceCount; i++) {
            if (
                cursor + 12 > bytes.length ||
                cursor + 12 > sidxOffset + sidxSize
            ) {
                break;
            }
            cursor += 4; // referenced_size（首 bit 为类型标志）
            totalDuration += readUint32BE(bytes, cursor);
            cursor += 8; // subsegment_duration + SAP 字段
        }
        return totalDuration > 0 ? totalDuration / timescale : null;
    } catch {
        return null;
    }
}

/** 转义 MPD XML 特殊字符 */
function escapeXml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

/** 生成 on-demand DASH MPD 文本，BaseURL 指向远端 m4s */
function buildDashMpdXml(
    mediaUrl: string,
    initEnd: number,
    sidxStart: number,
    sidxEnd: number,
    durationSeconds: number,
): string {
    const safeDuration =
        Number.isFinite(durationSeconds) && durationSeconds > 0
            ? durationSeconds
            : 3600;
    return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" mediaPresentationDuration="PT${safeDuration.toFixed(
        3,
    )}S" minBufferTime="PT1.500S">
  <Period id="0" start="PT0S">
    <AdaptationSet id="0" contentType="audio" mimeType="audio/mp4" segmentAlignment="true">
      <Representation id="0" bandwidth="128000" codecs="mp4a.40.2" audioSamplingRate="44100">
        <BaseURL>${escapeXml(mediaUrl)}</BaseURL>
        <SegmentBase indexRange="${sidxStart}-${sidxEnd}">
          <Initialization range="0-${initEnd}"/>
        </SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>
`;
}

/**
 * 为 WebDAV 上的 m4s 准备可播放的本地 MPD 路径。
 * 本地缓存键包含 Content-Length，远端文件更新后旧 MPD 自动失效。
 */
async function prepareM4sLocalMpdPath(
    mediaUrl: string,
    baseFileName: string,
    contentLength: string,
    signal: AbortSignal,
): Promise<string | null> {
    await mkdir(WEBDAV_MPD_DIR);
    const safeLen = (contentLength || '0').replace(/[^\d]/g, '') || '0';
    const mpdPath = `${WEBDAV_MPD_DIR}/${baseFileName}_${safeLen}.mpd`;

    if (await exists(mpdPath)) {
        return mpdPath;
    }

    const response = await fetch(mediaUrl, {
        method: 'GET',
        headers: { Range: `bytes=0-${M4S_HEAD_PROBE_BYTES - 1}` },
        signal,
    });
    if (!(response.ok || response.status === 206)) {
        return null;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const boxes = parseTopLevelBoxes(bytes);
    const sidx = boxes.find(box => box.type === 'sidx');
    if (!sidx) {
        return null;
    }

    const initEnd = sidx.offset - 1;
    const sidxStart = sidx.offset;
    const sidxEnd = sidx.offset + sidx.size - 1;
    if (initEnd < 0) {
        return null;
    }

    const durationSeconds =
        parseSidxDurationSeconds(bytes, sidx.offset, sidx.size) ?? 3600;
    const mpdXml = buildDashMpdXml(
        mediaUrl,
        initEnd,
        sidxStart,
        sidxEnd,
        durationSeconds,
    );
    if (signal.aborted) return null;
    await writeFile(mpdPath, mpdXml, 'utf8');
    return mpdPath;
}

/** 直链并行探测、按优先级取结果。命中后取消剩余请求，下载只查直链。 */
async function resolveWebdavMusicCache(
    item: MusicItem,
    quality: QualityKey,
    options: {
        /** 上层解析剩余时间。 */
        budgetMs?: number;
        /** 下载器只接受普通直链。 */
        progressiveOnly?: boolean;
        /** 每轮只上报一次固定分类，不传 URL、文件名和异常原文。 */
        onResult?: (result: WebdavProbeResult, elapsedMs: number) => void;
    } = {},
): Promise<WebdavMusicCacheHit | null> {
    const startedAt = Date.now();
    const timeoutMs = Math.min(
        options.budgetMs ?? PROBE_TIMEOUT_MS,
        PROBE_TIMEOUT_MS,
    );
    if (timeoutMs <= 0) return null;
    const controller = new AbortController();
    const { signal } = controller;
    let bestIndex = Infinity;
    const best: { hit: WebdavMusicCacheHit | null } = { hit: null };
    let result: WebdavProbeResult = 'miss';

    async function probe(): Promise<void> {
        const base = getBaseFileName(item);
        const url = item.qualities?.[quality]?.url ?? item.url;
        const extensions = [
            ...new Set([...getPriorityExts(url), ...PROGRESSIVE_EXTS]),
        ];
        const pending = extensions.map(async (ext, index) => {
            try {
                const candidate = buildMediaUrl(base, ext);
                const head = await fetch(candidate, { method: 'HEAD', signal });
                // 高优先级请求卡住时，超时仍可采用已命中的最佳直链。
                if (head.ok && index < bestIndex) {
                    best.hit = { url: candidate, streamType: 'progressive' };
                    bestIndex = index;
                }
            } catch {
                if (!signal.aborted) result = 'error';
            }
        });
        for (const [index, request] of pending.entries()) {
            await request;
            if (bestIndex <= index || signal.aborted) return;
        }
        if (options.progressiveOnly) return;

        const m4s = buildMediaUrl(base, 'm4s');
        const head = await fetch(m4s, { method: 'HEAD', signal });
        if (!head.ok || signal.aborted) return;
        const path = await prepareM4sLocalMpdPath(
            m4s,
            base,
            head.headers.get('content-length') ?? '0',
            signal,
        );
        if (path) {
            best.hit = { url: addFileScheme(path), streamType: 'dash' };
        } else {
            result = 'invalidMpd';
        }
    }

    try {
        await withTimeout(probe(), timeoutMs);
    } catch (error) {
        result = error instanceof TimeoutError ? 'timeout' : 'error';
    } finally {
        controller.abort();
    }
    options.onResult?.(best.hit?.streamType ?? result, Date.now() - startedAt);
    return best.hit;
}

export { resolveWebdavMusicCache, isWebdavMusicCacheUrl };
export type { WebdavMusicCacheHit, WebdavProbeResult };
