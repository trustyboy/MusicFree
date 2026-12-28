/**
 * WebDAV 音乐缓存优先解析（gf 分支定制独立模块）
 *
 * 在插件解析真实播放源之前检查私有 WebDAV 目录中是否已有该曲缓存：
 * 1. progressive 直链：结合原始音源扩展名优先级并行 HEAD 常见格式，按优先级取第一个命中；
 * 2. 未命中 progressive 时 HEAD `.m4s`：复用或生成本地 DASH MPD（按 Content-Length 参与缓存键），
 *    以本地 MPD 文件路径 + StreamType.Dash 交给播放引擎；
 * 3. 不做「假 mp4」兼容探测；任何异常或超时均返回 null，落回正常插件解析链。
 */
import {
    CachesDirectoryPath,
    exists,
    mkdir,
    writeFile,
} from '@dr.pogodin/react-native-fs';

import { StreamType } from '@/native/audioEngine';

import type { MusicItem, QualityKey } from '@/types';

/** WebDAV 音乐缓存根地址（私有服务地址，后续如需可抽入配置） */
const WEBDAV_MUSIC_BASE_URL = 'https://git.fzwise.com:81/music';

/** 本地 MPD 缓存目录（应用缓存目录下，系统可回收空间） */
const WEBDAV_MPD_DIR = `${CachesDirectoryPath}/webdav_mpd`;

/** 单次 HEAD / Range 探测超时（毫秒）：避免 WebDAV 不可达时拖住解析预算 */
const PROBE_TIMEOUT_MS = 5000;

/** m4s 文件头探测读取字节数（需覆盖 moov 与 sidx box） */
const M4S_HEAD_PROBE_BYTES = 65536;

/**
 * progressive 直链候选格式与默认 MIME。
 * m4s 不在此列，固定走 DASH MPD 专用路径。
 */
const PROGRESSIVE_CANDIDATES: ReadonlyArray<{
    ext: string;
    mime: string;
}> = [
    { ext: 'mp4', mime: 'audio/mp4' },
    { ext: 'mp3', mime: 'audio/mpeg' },
    { ext: 'm4a', mime: 'audio/mp4' },
    { ext: 'aac', mime: 'audio/aac' },
    { ext: 'flac', mime: 'audio/flac' },
    { ext: 'ogg', mime: 'audio/ogg' },
    { ext: 'opus', mime: 'audio/opus' },
    { ext: 'wav', mime: 'audio/wav' },
    { ext: 'wave', mime: 'audio/wav' },
    { ext: 'wma', mime: 'audio/x-ms-wma' },
    { ext: 'ape', mime: 'audio/x-ape' },
    { ext: 'aiff', mime: 'audio/aiff' },
    { ext: 'aif', mime: 'audio/aiff' },
    { ext: 'webm', mime: 'audio/webm' },
    { ext: 'mkv', mime: 'audio/x-matroska' },
    { ext: 'caf', mime: 'audio/x-caf' },
];

/** WebDAV 缓存命中结果：可直接交给播放器的 URL 与流类型 */
interface WebdavMusicCacheHit {
    url: string;
    streamType: StreamType;
}

/** 带超时的 fetch 封装；超时后中止底层请求 */
async function fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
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
        !sourceExt || sourceExt === 'm4s'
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
    timeoutMs: number,
): Promise<string | null> {
    await mkdir(WEBDAV_MPD_DIR);
    const safeLen = (contentLength || '0').replace(/[^\d]/g, '') || '0';
    const mpdPath = `${WEBDAV_MPD_DIR}/${baseFileName}_${safeLen}.mpd`;

    if (await exists(mpdPath)) {
        return mpdPath;
    }

    const response = await fetchWithTimeout(
        mediaUrl,
        {
            method: 'GET',
            headers: { Range: `bytes=0-${M4S_HEAD_PROBE_BYTES - 1}` },
        },
        timeoutMs,
    );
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
    await writeFile(mpdPath, mpdXml, 'utf8');
    return mpdPath;
}

/**
 * 检查 WebDAV 音乐缓存并返回可播音源。
 * @param item 待播放音乐条目
 * @param quality 当前请求音质（用于推断原始音源扩展名优先级）
 * @param budgetMs 本次解析剩余预算（毫秒），用于约束探测超时
 * @returns 命中返回 URL 与流类型；未命中或异常返回 null
 */
async function resolveWebdavMusicCache(
    item: MusicItem,
    quality: QualityKey,
    budgetMs?: number,
): Promise<WebdavMusicCacheHit | null> {
    try {
        if (!item) {
            return null;
        }
        const timeoutMs = Math.max(
            500,
            Math.min(
                PROBE_TIMEOUT_MS,
                budgetMs !== undefined ? budgetMs : PROBE_TIMEOUT_MS,
            ),
        );
        const baseFileName = getBaseFileName(item);
        const sourceUrl = item.qualities?.[quality]?.url ?? item.url;
        const priorityExts = getPriorityExts(sourceUrl);

        const orderedCandidates = [
            ...priorityExts.map(ext => {
                const found = PROGRESSIVE_CANDIDATES.find(c => c.ext === ext);
                return found ?? { ext, mime: 'audio/mp4' };
            }),
            ...PROGRESSIVE_CANDIDATES.filter(
                c => !priorityExts.includes(c.ext),
            ),
        ];

        // 1) progressive 直链：并行 HEAD，按候选优先级取第一个命中（避免慢响应乱序抢占）
        const probeResults = await Promise.all(
            orderedCandidates.map(async candidate => {
                const url = buildMediaUrl(baseFileName, candidate.ext);
                try {
                    const head = await fetchWithTimeout(
                        url,
                        { method: 'HEAD' },
                        timeoutMs,
                    );
                    return { ext: candidate.ext, url, ok: head.ok };
                } catch {
                    return { ext: candidate.ext, url, ok: false };
                }
            }),
        );
        const progressiveHit = probeResults.find(r => r.ok);
        if (progressiveHit) {
            return {
                url: progressiveHit.url,
                streamType: StreamType.Progressive,
            };
        }

        // 2) m4s：复用或生成本地 DASH MPD，以 Dash 流类型播放
        const m4sUrl = buildMediaUrl(baseFileName, 'm4s');
        const m4sHead = await fetchWithTimeout(
            m4sUrl,
            { method: 'HEAD' },
            timeoutMs,
        );
        if (m4sHead.ok) {
            const contentLength = m4sHead.headers.get('content-length') ?? '0';
            const mpdPath = await prepareM4sLocalMpdPath(
                m4sUrl,
                baseFileName,
                contentLength,
                timeoutMs,
            );
            if (mpdPath) {
                return {
                    url: addFileScheme(mpdPath),
                    streamType: StreamType.Dash,
                };
            }
        }
    } catch (e) {
        console.warn(
            '[WebDAV] 检查音乐缓存失败',
            e instanceof Error ? e.message : e,
        );
    }
    return null;
}

export { resolveWebdavMusicCache };
export type { WebdavMusicCacheHit };
