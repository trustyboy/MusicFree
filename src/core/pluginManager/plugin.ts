import {
    CacheControl,
    internalSerializeKey,
    localPluginPlatform,
} from "@/constants/commonConst";
import pathConst from "@/constants/pathConst";
import Mp3Util from "@/native/mp3Util";
import Base64 from "@/utils/base64";
import delay from "@/utils/delay";
import { addFileScheme, getFileName } from "@/utils/fileUtils";
import { getMediaExtraProperty, patchMediaExtra } from "@/utils/mediaExtra";
import { getLocalPath, isSameMediaItem, resetMediaItem } from "@/utils/mediaUtils";
import notImplementedFunction from "@/utils/notImplementedFunction.ts";
import axios from "axios";
import bigInt from "big-integer";
import * as cheerio from "cheerio";
import { satisfies } from "compare-versions";
import CryptoJs from "crypto-js";
import dayjs from "dayjs";
import he from "he";
import { produce } from "immer";
import { nanoid } from "nanoid";
import objectPath from "object-path";
import qs from "qs";
import { default as DeviceInfo, default as deviceInfoModule } from "react-native-device-info";
import RNFS, { exists, readFile, stat, writeFile } from "react-native-fs";
import { URL } from "react-native-url-polyfill";
import * as webdav from "webdav";
import { devLog, errorLog, trace } from "../../utils/log";
import Network from "../../utils/network";
import MediaCache from "../mediaCache";
import _internalPluginMeta from "./meta";
import { IPluginManager } from "@/types/core/pluginManager";

axios.defaults.timeout = 2000;
axios.interceptors.response.use((response) => {
    // 统一setcookie格式，nodejs环境是数组，移动端环境都放在第一个元素
    const setCookie = response.headers["set-cookie"];
    if(setCookie && setCookie.length === 1) {
        const splitedCookie = setCookie[0].split(",");
        response.headers["set-cookie"] = splitedCookie;
        response.headers["x-set-cookie"] = setCookie;
    }

    return response;
});

const sha256 = CryptoJs.SHA256;

const deprecatedCookieManager = {
    get: notImplementedFunction,
    set: notImplementedFunction,
    flush: notImplementedFunction,
};

const packages: Record<string, any> = {
    cheerio,
    "crypto-js": CryptoJs,
    axios,
    dayjs,
    "big-integer": bigInt,
    qs,
    he,
    "@react-native-cookies/cookies": deprecatedCookieManager,
    webdav,
};

const _require = (packageName: string) => {
    let pkg = packages[packageName];
    pkg.default = pkg;
    return pkg;
};

const _consoleBind = function (
    method: "log" | "error" | "info" | "warn",
    ...args: any
) {
    const fn = console[method];
    if (fn) {
        fn(...args);
        devLog(method, ...args);
    }
};

const _console = {
    log: _consoleBind.bind(null, "log"),
    warn: _consoleBind.bind(null, "warn"),
    info: _consoleBind.bind(null, "info"),
    error: _consoleBind.bind(null, "error"),
};

const appVersion = deviceInfoModule.getVersion();

function formatAuthUrl(url: string) {
    const urlObj = new URL(url);

    try {
        if (urlObj.username && urlObj.password) {
            const auth = `Basic ${Base64.btoa(
                `${decodeURIComponent(urlObj.username)}:${decodeURIComponent(
                    urlObj.password,
                )}`,
            )}`;
            urlObj.username = "";
            urlObj.password = "";

            return {
                url: urlObj.toString(),
                auth,
            };
        }
    } catch (e) {
        return {
            url,
        };
    }
    return {
        url,
    };
}

export enum PluginState {
    // 初始化
    Initializing,
    // 加载中
    Loading,
    // 已加载
    Mounted,
    // 出现错误
    Error
}

export enum PluginErrorReason {
    // 版本不匹配
    VersionNotMatch,
    // 无法解析
    CannotParse,
}


export interface ILazyProps {
    name: string;
    hash: string;
    path: string;
    supportedMethods?: string[];
    loadFuncCode?: () => Promise<string>;
    instance?: IPlugin.IPluginDefine;
}

class PluginMethodsWrapper implements IPlugin.IPluginInstanceMethods {
    private plugin: Plugin;
    private ensurePluginIsMounted: () => Promise<void>;

    constructor(plugin: Plugin, ensurePluginIsMounted: () => Promise<void>) {
        this.plugin = plugin;
        this.ensurePluginIsMounted = ensurePluginIsMounted;
    }


    /** 搜索 */
    async search<T extends ICommon.SupportMediaType>(
        query: string,
        page: number,
        type: T,
    ): Promise<IPlugin.ISearchResult<T>> {
        await this.ensurePluginIsMounted();
        if (!this.plugin.instance.search) {
            return {
                isEnd: true,
                data: [],
            };
        }

        const result =
            (await this.plugin.instance.search(query, page, type)) ?? {};
        if (Array.isArray(result.data)) {
            result.data.forEach(_ => {
                resetMediaItem(_, this.plugin.name);
            });
            return {
                isEnd: result.isEnd ?? true,
                data: result.data,
            };
        }
        return {
            isEnd: true,
            data: [],
        };
    }

    /** 获取真实源 */
    async getMediaSource(
        musicItem: IMusic.IMusicItemBase,
        quality: IMusic.IQualityKey = "standard",
        retryCount = 1,
        notUpdateCache = false,
    ): Promise<IPlugin.IMediaSourceResult | null> {
        await this.ensurePluginIsMounted();
        // 1. 本地搜索 其实直接读mediameta就好了
        const localPathInMediaExtra = getMediaExtraProperty(musicItem, "localPath");
        const localPath = getLocalPath(musicItem);
        if (localPath && (await exists(localPath))) {
            trace("本地播放", localPath);
            if (localPathInMediaExtra !== localPath) {
                // 修正一下本地数据
                patchMediaExtra(musicItem, {
                    localPath,
                });

            }
            return {
                url: addFileScheme(localPath),
            };
        } else if (localPathInMediaExtra) {
            patchMediaExtra(musicItem, {
                localPath: undefined,
            });
        }

        if (musicItem.platform === localPluginPlatform) {
            throw new Error("本地音乐不存在");
        }
        // 2. 缓存播放
        const mediaCache = MediaCache.getMediaCache(
            musicItem,
        ) as IMusic.IMusicItem | null;
        const pluginCacheControl =
            this.plugin.instance.cacheControl ?? "no-cache";
        if (
            mediaCache &&
            mediaCache?.source?.[quality]?.url &&
            (pluginCacheControl === CacheControl.Cache ||
                (pluginCacheControl === CacheControl.NoCache &&
                    Network.isOffline))
        ) {
            trace("播放", "缓存播放");
            const qualityInfo = mediaCache.source[quality];
            return {
                url: qualityInfo!.url,
                headers: mediaCache.headers,
                userAgent:
                    mediaCache.userAgent ?? mediaCache.headers?.["user-agent"],
            };
        }

        // 检查 WebDAV 缓存（优先 progressive 直链，m4s 走本地 MPD + dash）
        const webdavSource = await this.checkWebDAVMusic(musicItem, quality);
        if (webdavSource) {
            devLog("info", "getMediaSource 命中 WebDAV", webdavSource);
            return webdavSource;
        }
        }

        // 3. 替代插件
        const alternativePlugin = Plugin.pluginManager?.getAlternativePlugin(this.plugin) as Plugin | null;
        const parserPlugin = alternativePlugin?.instance?.getMediaSource ? alternativePlugin : this.plugin;

        if (alternativePlugin) {
            devLog("info", "设置了替代插件，实际使用的插件为", parserPlugin.name);
        }

        // 4. 插件解析
        if (!parserPlugin.instance.getMediaSource) {
            const { url, auth } = formatAuthUrl(
                musicItem?.qualities?.[quality]?.url ?? musicItem.url,
            );
            return {
                url: url,
                headers: auth
                    ? {
                        Authorization: auth,
                    }
                    : undefined,
            };
        }
        try {
            const { url, headers } = (await parserPlugin.instance.getMediaSource(
                musicItem,
                quality,
            )) ?? { url: musicItem?.qualities?.[quality]?.url };
            if (!url) {
                throw new Error("NOT RETRY");
            }
            trace("播放", "插件播放");
            const result = {
                url,
                headers,
                userAgent: headers?.["user-agent"],
            } as IPlugin.IMediaSourceResult;
            const authFormattedResult = formatAuthUrl(result.url!);
            if (authFormattedResult.auth) {
                result.url = authFormattedResult.url;
                result.headers = {
                    ...(result.headers ?? {}),
                    Authorization: authFormattedResult.auth,
                };
            }

            if (
                pluginCacheControl !== CacheControl.NoStore &&
                !notUpdateCache
            ) {
                // 更新缓存
                const cacheSource = {
                    headers: result.headers,
                    userAgent: result.userAgent,
                    url,
                };
                let realMusicItem = {
                    ...musicItem,
                    ...(mediaCache || {}),
                };
                realMusicItem.source = {
                    ...(realMusicItem.source || {}),
                    [quality]: cacheSource,
                };

                MediaCache.setMediaCache(realMusicItem);
            }
            return result;
        } catch (e: any) {
            if (retryCount > 0 && e?.message !== "NOT RETRY") {
                await delay(150);
                return this.getMediaSource(musicItem, quality, --retryCount);
            }
            errorLog("获取真实源失败", e?.message);
            devLog("error", "获取真实源失败", e, e?.message);
            return null;
        }
    }

    /** 获取音乐详情 */
    async getMusicInfo(
        musicItem: ICommon.IMediaBase,
    ): Promise<Partial<IMusic.IMusicItem> | null> {
        await this.ensurePluginIsMounted();
        if (!this.plugin.instance.getMusicInfo) {
            return null;
        }
        try {
            return (
                this.plugin.instance.getMusicInfo(
                    resetMediaItem(musicItem, undefined, true),
                ) ?? null
            );
        } catch (e: any) {
            devLog("error", "获取音乐详情失败", e, e?.message);
            return null;
        }
    }

     * WebDAV 音乐缓存目录（可后续改为配置项）。
     */
    private static readonly webDAVMusicBaseUrl = "https://git.fzwise.com:81/music";

    /**
     * 清理歌曲标题/歌手中的非法文件名字符。
     * @param musicItem 音乐条目。
     * @returns 可用于 WebDAV 与本地 MPD 缓存的基础文件名（不含扩展名）。
     */
    private getWebDAVBaseFileName(musicItem: IMusic.IMusicItemBase): string {
        return `${musicItem.title}-${musicItem.artist}`.replace(
            /[/|\\?*"<>:]/g,
            "_",
        );
    }

    /**
     * 构建 WebDAV 上某个媒体文件的编码 URL。
     * @param baseFileName 已清理的文件名（不含扩展名）。
     * @param ext 扩展名（不含点）。
     * @returns 可直接 fetch / 作为 MPD BaseURL 的完整 URL。
     */
    private buildWebDAVMediaUrl(baseFileName: string, ext: string): string {
        const baseUrl = PluginMethodsWrapper.webDAVMusicBaseUrl.replace(
            /\/$/,
            "",
        );
        return `${baseUrl}/${encodeURIComponent(`${baseFileName}.${ext}`)}`;
    }

    /**
     * 读取大端 32 位无符号整数。
     * @param bytes 字节数组。
     * @param offset 起始偏移。
     * @returns 数值。
     */
    private readUint32BE(bytes: Uint8Array, offset: number): number {
        return (
            ((bytes[offset] << 24) |
                (bytes[offset + 1] << 16) |
                (bytes[offset + 2] << 8) |
                bytes[offset + 3]) >>>
            0
        );
    }

    /**
     * 解析 ISO BMFF 顶层 box 列表（用于定位 moov / sidx）。
     * @param bytes 文件前缀字节。
     * @returns box 列表。
     */
    private parseTopLevelBoxes(
        bytes: Uint8Array,
    ): Array<{ type: string; offset: number; size: number }> {
        const boxes: Array<{ type: string; offset: number; size: number }> = [];
        let offset = 0;
        while (offset + 8 <= bytes.length) {
            let size = this.readUint32BE(bytes, offset);
            const type = String.fromCharCode(
                bytes[offset + 4],
                bytes[offset + 5],
                bytes[offset + 6],
                bytes[offset + 7],
            );
            // size==1 表示 64 位 largesize，这里只处理常规 size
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

    /**
     * 从 sidx box 解析媒体时长（秒）。
     * @param bytes 含 sidx 的缓冲。
     * @param sidxOffset sidx 起始偏移。
     * @param sidxSize sidx 大小。
     * @returns 时长秒数；解析失败返回 null。
     */
    private parseSidxDurationSeconds(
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
            const version = bytes[start];
            let cursor = start + 4; // skip version + flags
            cursor += 4; // reference_ID
            if (cursor + 4 > bytes.length) {
                return null;
            }
            const timescale = this.readUint32BE(bytes, cursor);
            cursor += 4;
            if (!timescale) {
                return null;
            }
            if (version === 0) {
                cursor += 8; // earliest_presentation_time + first_offset (32+32)
            } else {
                cursor += 16; // 64+64
            }
            if (cursor + 4 > bytes.length) {
                return null;
            }
            cursor += 2; // reserved
            const referenceCount =
                (bytes[cursor] << 8) | bytes[cursor + 1];
            cursor += 2;

            let totalDuration = 0;
            for (let i = 0; i < referenceCount; i++) {
                if (cursor + 12 > bytes.length || cursor + 12 > sidxOffset + sidxSize) {
                    break;
                }
                cursor += 4; // referenced_size (+ type bit)
                totalDuration += this.readUint32BE(bytes, cursor);
                cursor += 8; // duration + SAP fields
            }
            if (totalDuration <= 0) {
                return null;
            }
            return totalDuration / timescale;
        } catch {
            return null;
        }
    }

    /**
     * 转义 MPD XML 中的特殊字符。
     * @param value 原始字符串。
     * @returns 可写入 XML 的文本。
     */
    private escapeXml(value: string): string {
        return value
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&apos;");
    }

    /**
     * 将秒数格式化为 MPD 的 PT 时长字符串。
     * @param seconds 秒。
     * @returns 如 PT245.5S。
     */
    private formatMpdDuration(seconds: number): string {
        const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 3600;
        return `PT${safe.toFixed(3)}S`;
    }

    /**
     * 根据 m4s 媒体 URL 与 sidx 区间生成 on-demand DASH MPD 文本。
     * @param mediaUrl WebDAV 上 m4s 的完整 URL。
     * @param initEnd Initialization 结束字节（含）。
     * @param sidxStart sidx 起始字节。
     * @param sidxEnd sidx 结束字节（含）。
     * @param durationSeconds 媒体时长。
     * @returns MPD XML 字符串。
     */
    private buildDashMpdXml(
        mediaUrl: string,
        initEnd: number,
        sidxStart: number,
        sidxEnd: number,
        durationSeconds: number,
    ): string {
        const duration = this.formatMpdDuration(durationSeconds);
        const baseUrl = this.escapeXml(mediaUrl);
        return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" mediaPresentationDuration="${duration}" minBufferTime="PT1.500S">
  <Period id="0" start="PT0S">
    <AdaptationSet id="0" contentType="audio" mimeType="audio/mp4" segmentAlignment="true">
      <Representation id="0" bandwidth="128000" codecs="mp4a.40.2" audioSamplingRate="44100">
        <BaseURL>${baseUrl}</BaseURL>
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
     * 确保 WebDAV MPD 缓存目录存在。
     */
    private async ensureWebDAVMpdDir(): Promise<void> {
        const dir = pathConst.webdavMpdPath;
        if (!(await exists(dir))) {
            await RNFS.mkdir(dir);
        }
    }

    /**
     * 本地 MPD 缓存路径。
     * 使用 contentLength 参与命名，远端文件更新后自动失效重生。
     * @param baseFileName 基础文件名。
     * @param contentLength HEAD 返回的 Content-Length，未知时用 0。
     * @returns 绝对路径。
     */
    private getWebDAVMpdCachePath(
        baseFileName: string,
        contentLength: string,
    ): string {
        const safeLen = (contentLength || "0").replace(/[^\d]/g, "") || "0";
        return `${pathConst.webdavMpdPath}${baseFileName}_${safeLen}.mpd`;
    }

    /**
     * 为 WebDAV 上的 m4s 准备可播放的 DASH 源。
     * 优先复用本地已生成的 MPD，不存在时再 Range 探测并写入缓存。
     * @param mediaUrl m4s 直链。
     * @param baseFileName 基础文件名。
     * @param contentLength 远端 Content-Length。
     * @returns 播放源；无法生成 MPD 时返回 null。
     */
    private async resolveWebDAVM4sSource(
        mediaUrl: string,
        baseFileName: string,
        contentLength: string,
    ): Promise<IPlugin.IMediaSourceResult | null> {
        await this.ensureWebDAVMpdDir();
        const mpdPath = this.getWebDAVMpdCachePath(baseFileName, contentLength);

        if (await exists(mpdPath)) {
            devLog("info", "WebDAV m4s 命中本地 MPD 缓存", {
                mpdPath,
                mediaUrl,
            });
            return {
                url: addFileScheme(mpdPath),
                type: "dash",
                contentType: "application/dash+xml",
            };
        }

        // 本地无 MPD：读文件头解析 sidx，生成 on-demand MPD
        devLog("info", "WebDAV m4s 本地无 MPD，开始探测生成", {
            mediaUrl,
            mpdPath,
        });
        const response = await fetch(mediaUrl, {
            method: "GET",
            headers: {
                Range: "bytes=0-65535",
            },
        });
        if (!(response.ok || response.status === 206)) {
            devLog("warn", "WebDAV m4s Range 探测失败", {
                status: response.status,
                mediaUrl,
            });
            return null;
        }
        const buffer = await response.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        const boxes = this.parseTopLevelBoxes(bytes);
        const sidx = boxes.find(box => box.type === "sidx");
        if (!sidx) {
            devLog("warn", "WebDAV m4s 未找到 sidx，无法生成 MPD", {
                mediaUrl,
                boxes: boxes.map(b => `${b.type}@${b.offset}`),
            });
            return null;
        }

        const initEnd = sidx.offset - 1;
        const sidxStart = sidx.offset;
        const sidxEnd = sidx.offset + sidx.size - 1;
        if (initEnd < 0) {
            devLog("warn", "WebDAV m4s sidx 位置异常", { sidxStart });
            return null;
        }

        const durationSeconds =
            this.parseSidxDurationSeconds(bytes, sidx.offset, sidx.size) ?? 3600;
        const mpdXml = this.buildDashMpdXml(
            mediaUrl,
            initEnd,
            sidxStart,
            sidxEnd,
            durationSeconds,
        );
        await writeFile(mpdPath, mpdXml, "utf8");

        devLog("info", "WebDAV m4s MPD 已生成并缓存", {
            mpdPath,
            mediaUrl,
            initEnd,
            sidxStart,
            sidxEnd,
            durationSeconds,
        });

        return {
            url: addFileScheme(mpdPath),
            type: "dash",
            contentType: "application/dash+xml",
        };
    }

    /**
     * progressive 直链扩展名与默认 MIME（Android ExoPlayer 常见可播格式）。
     * 顺序：后台 ffmpeg 产物 mp4 优先，再按常见下载/本地音源覆盖。
     * m4s 不在此列，走 DASH MPD 专用路径。
     */
    private static readonly webDAVProgressiveCandidates: Array<{
        ext: string;
        mime: string;
    }> = [
        { ext: "mp4", mime: "audio/mp4" },
        { ext: "mp3", mime: "audio/mpeg" },
        { ext: "m4a", mime: "audio/mp4" },
        { ext: "aac", mime: "audio/aac" },
        { ext: "flac", mime: "audio/flac" },
        { ext: "ogg", mime: "audio/ogg" },
        { ext: "opus", mime: "audio/opus" },
        { ext: "wav", mime: "audio/wav" },
        { ext: "wave", mime: "audio/wav" },
        { ext: "wma", mime: "audio/x-ms-wma" },
        { ext: "ape", mime: "audio/x-ape" },
        { ext: "aiff", mime: "audio/aiff" },
        { ext: "aif", mime: "audio/aiff" },
        { ext: "webm", mime: "audio/webm" },
        { ext: "mkv", mime: "audio/x-matroska" },
        { ext: "caf", mime: "audio/x-caf" },
    ];

    /**
     * 根据原始音源扩展名生成 WebDAV 优先候选扩展名（不含 m4s，m4s 固定最后走 DASH）。
     * 源为 m4s 或未知时 mp4 最优先，与优先使用 mp4 缓存的策略一致。
     * @param source 原始音源地址，用于推断插件音源的文件扩展名。
     * @returns 去重后的优先扩展名列表。
     */
    private getWebDAVPriorityExts(source?: string): string[] {
        const sourceExt = source?.match(/.*\/.+\.([^./?#]+)/)?.[1]?.toLowerCase();
        const preferred =
            !sourceExt || sourceExt === "m4s"
                ? ["mp4", "m4a", "mp3"]
                : [sourceExt, "mp4", "m4a", "mp3"];
        return Array.from(new Set(preferred));
    }

    /**
     * 检查 WebDAV 上是否存在可播放的音乐缓存。
     * 策略：
     * 1. 按原始音源扩展名优先 + 常见 progressive 格式并行 HEAD，按优先级取第一个命中；
     * 2. 未命中 progressive 时再 HEAD .m4s，复用/生成本地 MPD 以 type=dash 播放；
     * 3. 不做「假 mp4」兼容探测。
     * @param musicItem 待播放音乐。
     * @param quality 音质，用于推断原始音源地址。
     * @returns 可交给播放器的音源；未命中返回 null。
     */
    async checkWebDAVMusic(
        musicItem: IMusic.IMusicItemBase,
        quality: IMusic.IQualityKey = "standard",
    ): Promise<IPlugin.IMediaSourceResult | null> {
        try {
            if (!musicItem) {
                return null;
            }

            const baseFileName = this.getWebDAVBaseFileName(musicItem);
            devLog("info", "WebDAV 缓存检查开始", {
                title: musicItem.title,
                artist: musicItem.artist,
                baseFileName,
                quality,
            });

            // 推断原始音源地址，用于优先匹配同源格式缓存
            const sourceUrl = musicItem?.qualities?.[quality]?.url ?? musicItem.url;
            const priorityExts = this.getWebDAVPriorityExts(sourceUrl);
            const orderedCandidates = [
                ...priorityExts.map(ext => {
                    const found = PluginMethodsWrapper.webDAVProgressiveCandidates.find(c => c.ext === ext);
                    return found ?? { ext, mime: "audio/mp4" };
                }),
                ...PluginMethodsWrapper.webDAVProgressiveCandidates.filter(
                    c => !priorityExts.includes(c.ext),
                ),
            ];

            // 1) progressive 直链：并行 HEAD，按优先级顺序取第一个命中
            const progressiveProbeResults = await Promise.all(
                orderedCandidates.map(
                    async candidate => {
                        const url = this.buildWebDAVMediaUrl(
                            baseFileName,
                            candidate.ext,
                        );
                        try {
                            const head = await fetch(url, { method: "HEAD" });
                            return {
                                candidate,
                                url,
                                ok: head.ok,
                                status: head.status,
                                contentType: head.headers.get("content-type"),
                                contentLength: head.headers.get("content-length"),
                            };
                        } catch (e: any) {
                            return {
                                candidate,
                                url,
                                ok: false,
                                status: 0,
                                contentType: null as string | null,
                                contentLength: null as string | null,
                                error: e?.message,
                            };
                        }
                    },
                ),
            );
            const progressiveStatuses: Record<string, number> = {};
            for (const item of progressiveProbeResults) {
                progressiveStatuses[item.candidate.ext] = item.status;
            }
            const progressiveHit = progressiveProbeResults.find(item => item.ok);
            if (progressiveHit) {
                devLog("info", "WebDAV 命中 progressive 直链", {
                    ext: progressiveHit.candidate.ext,
                    url: progressiveHit.url,
                    contentType: progressiveHit.contentType,
                    contentLength: progressiveHit.contentLength,
                });
                return {
                    url: progressiveHit.url,
                    contentType:
                        progressiveHit.contentType ??
                        progressiveHit.candidate.mime,
                };
            }

            // 2) m4s：本地 MPD 缓存或生成后 dash 播放
            const m4sUrl = this.buildWebDAVMediaUrl(baseFileName, "m4s");
            devLog("info", "WebDAV 候选 HEAD", { ext: "m4s", url: m4sUrl });
            const m4sHead = await fetch(m4sUrl, { method: "HEAD" });
            if (m4sHead.ok) {
                const contentLength =
                    m4sHead.headers.get("content-length") ?? "0";
                devLog("info", "WebDAV 命中 m4s", {
                    url: m4sUrl,
                    contentType: m4sHead.headers.get("content-type"),
                    contentLength,
                });
                return await this.resolveWebDAVM4sSource(
                    m4sUrl,
                    baseFileName,
                    contentLength,
                );
            }

            devLog("warn", "WebDAV 未命中 progressive/m4s", {
                baseFileName,
                progressiveStatuses,
                m4sStatus: m4sHead.status,
            });
        } catch (e: any) {
            devLog("error", "检查 WebDAV 音乐失败", {
                message: e?.message,
                stack: e?.stack,
            });
            devLog("error", "检查 WebDAV 音乐失败", {
                message: (e as any)?.message,
                stack: (e as any)?.stack,
            });
        }
        return null;
    }

    /**
     *
     * getLyric(musicItem) => {
     *      lyric: string;
     *      trans: string;
     * }
     *
     */
    /** 获取歌词 */
    async getLyric(
        originalMusicItem: IMusic.IMusicItemBase,
    ): Promise<ILyric.ILyricSource | null> {
        await this.ensurePluginIsMounted();
        // 1.额外存储的meta信息（关联歌词）
        const associatedLrc = getMediaExtraProperty(originalMusicItem, "associatedLrc");
        let musicItem: IMusic.IMusicItem;
        if (associatedLrc) {
            musicItem = associatedLrc as IMusic.IMusicItem;
        } else {
            musicItem = originalMusicItem as IMusic.IMusicItem;
        }

        const musicItemCache = MediaCache.getMediaCache(
            musicItem,
        ) as IMusic.IMusicItemCache | null;

        /** 原始歌词文本 */
        let rawLrc: string | null = musicItem.rawLrc || null;
        let translation: string | null = null;

        // 2. 本地手动设置的歌词
        const platformHash = CryptoJs.MD5(musicItem.platform).toString(
            CryptoJs.enc.Hex,
        );
        const idHash = CryptoJs.MD5(musicItem.id).toString(CryptoJs.enc.Hex);
        if (
            await RNFS.exists(
                pathConst.localLrcPath + platformHash + "/" + idHash + ".lrc",
            )
        ) {
            rawLrc = await RNFS.readFile(
                pathConst.localLrcPath + platformHash + "/" + idHash + ".lrc",
                "utf8",
            );

            if (
                await RNFS.exists(
                    pathConst.localLrcPath +
                    platformHash +
                    "/" +
                    idHash +
                    ".tran.lrc",
                )
            ) {
                translation =
                    (await RNFS.readFile(
                        pathConst.localLrcPath +
                        platformHash +
                        "/" +
                        idHash +
                        ".tran.lrc",
                        "utf8",
                    )) || null;
            }

            return {
                rawLrc,
                translation: translation || undefined, // TODO: 这里写的不好
            };
        }

        // 2. 缓存歌词 / 对象上本身的歌词
        if (musicItemCache?.lyric) {
            // 缓存的远程结果
            let cacheLyric: ILyric.ILyricSource | null =
                musicItemCache.lyric || null;
            // 缓存的本地结果
            let localLyric: ILyric.ILyricSource | null =
                musicItemCache.$localLyric || null;

            // 优先用缓存的结果
            if (cacheLyric.rawLrc || cacheLyric.translation) {
                return {
                    rawLrc: cacheLyric.rawLrc,
                    translation: cacheLyric.translation,
                };
            }

            // 本地其实是缓存的路径
            if (localLyric) {
                let needRefetch = false;
                if (localLyric.rawLrc && (await exists(localLyric.rawLrc))) {
                    rawLrc = await readFile(localLyric.rawLrc, "utf8");
                } else if (localLyric.rawLrc) {
                    needRefetch = true;
                }
                if (
                    localLyric.translation &&
                    (await exists(localLyric.translation))
                ) {
                    translation = await readFile(
                        localLyric.translation,
                        "utf8",
                    );
                } else if (localLyric.translation) {
                    needRefetch = true;
                }

                if (!needRefetch && (rawLrc || translation)) {
                    return {
                        rawLrc: rawLrc || undefined,
                        translation: translation || undefined,
                    };
                }
            }
        }

        // 3. 无缓存歌词/无自带歌词/无本地歌词
        let lrcSource: ILyric.ILyricSource | null;
        if (isSameMediaItem(originalMusicItem, musicItem)) {
            lrcSource =
                (await this.plugin.instance
                    ?.getLyric?.(resetMediaItem(musicItem, undefined, true))
                    ?.catch(() => null)) || null;
        } else {
            lrcSource =
                (await Plugin.pluginManager?.getByMedia(musicItem)
                    ?.instance?.getLyric?.(
                        resetMediaItem(musicItem, undefined, true),
                    )
                    ?.catch(() => null)) || null;
        }

        if (lrcSource) {
            rawLrc = lrcSource?.rawLrc || rawLrc;
            translation = lrcSource?.translation || null;

            const deprecatedLrcUrl = lrcSource?.lrc || musicItem.lrc;

            // 本地的文件名
            let filename: string | undefined = `${pathConst.lrcCachePath
            }${nanoid()}.lrc`;
            let filenameTrans: string | undefined = `${pathConst.lrcCachePath
            }${nanoid()}.lrc`;

            // 旧版本兼容
            if (!(rawLrc || translation)) {
                if (deprecatedLrcUrl) {
                    rawLrc = (
                        await axios
                            .get(deprecatedLrcUrl, { timeout: 3000 })
                            .catch(() => null)
                    )?.data;
                } else if (musicItem.rawLrc) {
                    rawLrc = musicItem.rawLrc;
                }
            }

            if (rawLrc) {
                await writeFile(filename, rawLrc, "utf8");
            } else {
                filename = undefined;
            }
            if (translation) {
                await writeFile(filenameTrans, translation, "utf8");
            } else {
                filenameTrans = undefined;
            }

            if (rawLrc || translation) {
                MediaCache.setMediaCache(
                    produce(musicItemCache || musicItem, draft => {
                        musicItemCache?.$localLyric?.rawLrc;
                        objectPath.set(draft, "$localLyric.rawLrc", filename);
                        objectPath.set(
                            draft,
                            "$localLyric.translation",
                            filenameTrans,
                        );
                        return draft;
                    }),
                );
                return {
                    rawLrc: rawLrc || undefined,
                    translation: translation || undefined,
                };
            }
        }

        // 6. 如果是本地文件
        const localFilePath = getLocalPath(originalMusicItem);
        if (
            originalMusicItem.platform !== localPluginPlatform &&
            localFilePath
        ) {
            const res = await localFilePluginDefine!.getLyric!(originalMusicItem);
            devLog("info", "本地文件歌词");

            if (res) {
                return res;
            }
        }
        devLog("warn", "无歌词");

        return null;
    }


    /** 获取专辑信息 */
    async getAlbumInfo(
        albumItem: IAlbum.IAlbumItemBase,
        page: number = 1,
    ): Promise<IPlugin.IAlbumInfoResult | null> {
        await this.ensurePluginIsMounted();
        if (!this.plugin.instance.getAlbumInfo) {
            return {
                albumItem,
                musicList: (albumItem?.musicList ?? []).map(
                    resetMediaItem,
                    this.plugin.name,
                    true,
                ),
                isEnd: true,
            };
        }
        try {
            const result = await this.plugin.instance.getAlbumInfo(
                resetMediaItem(albumItem, undefined, true),
                page,
            );
            if (!result) {
                throw new Error();
            }
            result?.musicList?.forEach(_ => {
                resetMediaItem(_, this.plugin.name);
                _.album = albumItem.title;
            });

            if (page <= 1) {
                // 合并信息
                return {
                    albumItem: { ...albumItem, ...(result?.albumItem ?? {}) },
                    isEnd: result.isEnd === false ? false : true,
                    musicList: result.musicList,
                };
            } else {
                return {
                    isEnd: result.isEnd === false ? false : true,
                    musicList: result.musicList,
                };
            }
        } catch (e: any) {
            trace("获取专辑信息失败", e?.message);
            devLog("error", "获取专辑信息失败", e, e?.message);

            return null;
        }
    }

    /** 获取歌单信息 */
    async getMusicSheetInfo(
        sheetItem: IMusic.IMusicSheetItem,
        page: number = 1,
    ): Promise<IPlugin.ISheetInfoResult | null> {
        await this.ensurePluginIsMounted();
        if (!this.plugin.instance.getMusicSheetInfo) {
            return {
                sheetItem,
                musicList: sheetItem?.musicList ?? [],
                isEnd: true,
            };
        }
        try {
            const result = await this.plugin.instance?.getMusicSheetInfo?.(
                resetMediaItem(sheetItem, undefined, true),
                page,
            );
            if (!result) {
                throw new Error();
            }
            result?.musicList?.forEach(_ => {
                resetMediaItem(_, this.plugin.name);
            });

            if (page <= 1) {
                // 合并信息
                return {
                    sheetItem: { ...sheetItem, ...(result?.sheetItem ?? {}) },
                    isEnd: result.isEnd === false ? false : true,
                    musicList: result.musicList,
                };
            } else {
                return {
                    isEnd: result.isEnd === false ? false : true,
                    musicList: result.musicList,
                };
            }
        } catch (e: any) {
            trace("获取歌单信息失败", e, e?.message);
            devLog("error", "获取歌单信息失败", e, e?.message);

            return null;
        }
    }

    /** 查询作者信息 */
    async getArtistWorks<T extends IArtist.ArtistMediaType>(
        artistItem: IArtist.IArtistItem,
        page: number,
        type: T,
    ): Promise<IPlugin.ISearchResult<T>> {
        await this.ensurePluginIsMounted();
        if (!this.plugin.instance.getArtistWorks) {
            return {
                isEnd: true,
                data: [],
            };
        }
        try {
            const result = await this.plugin.instance.getArtistWorks(
                artistItem,
                page,
                type,
            );
            if (!result.data) {
                return {
                    isEnd: true,
                    data: [],
                };
            }
            result.data?.forEach(_ => resetMediaItem(_, this.plugin.name));
            return {
                isEnd: result.isEnd ?? true,
                data: result.data,
            };
        } catch (e: any) {
            trace("查询作者信息失败", e?.message);
            devLog("error", "查询作者信息失败", e, e?.message);

            throw e;
        }
    }

    /** 导入歌单 */
    async importMusicSheet(urlLike: string): Promise<IMusic.IMusicItem[]> {
        await this.ensurePluginIsMounted();
        try {
            const result =
                (await this.plugin.instance?.importMusicSheet?.(urlLike)) ?? [];
            result.forEach(_ => resetMediaItem(_, this.plugin.name));
            return result;
        } catch (e: any) {
            console.log(e);
            devLog("error", "导入歌单失败", e, e?.message);

            return [];
        }
    }

    /** 导入单曲 */
    async importMusicItem(urlLike: string): Promise<IMusic.IMusicItem | null> {
        await this.ensurePluginIsMounted();
        try {
            const result = await this.plugin.instance?.importMusicItem?.(
                urlLike,
            );
            if (!result) {
                throw new Error();
            }
            resetMediaItem(result, this.plugin.name);
            return result;
        } catch (e: any) {
            devLog("error", "导入单曲失败", e, e?.message);

            return null;
        }
    }

    /** 获取榜单 */
    async getTopLists(): Promise<IMusic.IMusicSheetGroupItem[]> {
        await this.ensurePluginIsMounted();
        try {
            const result = await this.plugin.instance?.getTopLists?.();
            if (!result) {
                throw new Error();
            }
            return result;
        } catch (e: any) {
            devLog("error", "获取榜单失败", e, e?.message);
            return [];
        }
    }

    /** 获取榜单详情 */
    async getTopListDetail(
        topListItem: IMusic.IMusicSheetItemBase,
        page: number,
    ): Promise<IPlugin.ITopListInfoResult> {
        await this.ensurePluginIsMounted();
        const result = await this.plugin.instance?.getTopListDetail?.(
            topListItem,
            page,
        );
        if (!result) {
            throw new Error();
        }
        if (result.musicList) {
            result.musicList.forEach(_ =>
                resetMediaItem(_, this.plugin.name),
            );
        } else {
            result.musicList = [];
        }
        if (result.isEnd !== false) {
            result.isEnd = true;
        }
        return result;
    }

    /** 获取推荐歌单的tag */
    async getRecommendSheetTags(): Promise<IPlugin.IGetRecommendSheetTagsResult> {
        await this.ensurePluginIsMounted();
        try {
            const result =
                await this.plugin.instance?.getRecommendSheetTags?.();
            if (!result) {
                throw new Error();
            }
            return result;
        } catch (e: any) {
            devLog("error", "获取推荐歌单失败", e, e?.message);
            return {
                data: [],
            };
        }
    }

    /** 获取某个tag的推荐歌单 */
    async getRecommendSheetsByTag(
        tagItem: ICommon.IUnique,
        page?: number,
    ): Promise<ICommon.PaginationResponse<IMusic.IMusicSheetItemBase>> {
        await this.ensurePluginIsMounted();
        try {
            const result =
                await this.plugin.instance?.getRecommendSheetsByTag?.(
                    tagItem,
                    page ?? 1,
                );
            if (!result) {
                throw new Error();
            }
            if (result.isEnd !== false) {
                result.isEnd = true;
            }
            if (!result.data) {
                result.data = [];
            }
            result.data.forEach(item => resetMediaItem(item, this.plugin.name));

            return result;
        } catch (e: any) {
            devLog("error", "获取推荐歌单详情失败", e, e?.message);
            return {
                isEnd: true,
                data: [],
            };
        }
    }

    async getMusicComments(
        musicItem: IMusic.IMusicItem,
        page?: number
    ): Promise<ICommon.PaginationResponse<IMedia.IComment>> {
        await this.ensurePluginIsMounted();
        const result = await this.plugin.instance?.getMusicComments?.(
            musicItem,
            page ?? 1
        );
        if (!result) {
            throw new Error();
        }
        if (result.isEnd !== false) {
            result.isEnd = true;
        }
        if (!result.data) {
            result.data = [];
        }

        return result;
    }
}

//#region 插件类
export class Plugin {
    /** 插件名 */
    public name: string = "";
    /** 插件的hash，作为唯一id */
    public hash: string = "";
    /** 插件状态：激活、关闭、错误 */
    public state: PluginState = PluginState.Initializing;
    /** 插件出错时的原因 */
    public errorReason?: PluginErrorReason;
    /** 插件的实例 */
    public instance: IPlugin.IPluginDefine = { platform: "" };
    /** 插件路径 */
    public path: string = "";
    /** 插件方法，内部进行标准化和校验 */
    public methods!: IPlugin.IPluginInstanceMethods;

    public supportedMethods: Set<keyof IPlugin.IPluginInstanceMethods> = new Set();

    private lazyProps: ILazyProps | null = null;

    static pluginManager: IPluginManager;

    static injectDependencies(
        pluginManager: IPluginManager,
    ) {
        Plugin.pluginManager = pluginManager;
    }

    constructor(
        funcCode: string | (() => IPlugin.IPluginDefine) | null,
        pluginPath: string,
        lazyProps: ILazyProps | null = null
    ) {
        this.lazyProps = lazyProps;
        if (!lazyProps) {
            // 如果没有懒加载，直接挂载并初始化
            this.mountPlugin(funcCode!, pluginPath);
            this.methods = new PluginMethodsWrapper(this, async () => {});
        } else {
            // 使用懒加载参数初始化
            this.name = lazyProps.name;
            this.hash = lazyProps.hash;
            this.path = lazyProps.path;
            this.instance = lazyProps.instance ?? {
                platform: lazyProps.name,
            };
            this.supportedMethods = new Set((lazyProps.supportedMethods ?? []) as any);
            // 初始化方法，但实际调用时会先挂载插件
            this.methods = new PluginMethodsWrapper(this, this.ensureMounted.bind(this));
        }
    }

    async ensureMounted() {
        if ((this.state === PluginState.Initializing) && this.lazyProps) {
            this.state = PluginState.Loading;
            // 懒加载
            const loadFuncCode = this.lazyProps.loadFuncCode ?? (() => "");
            try {
                const funcCode = await loadFuncCode();
                this.mountPlugin(funcCode, this.lazyProps.path);
            } catch {
                this.state = PluginState.Error;
                this.errorReason = this.errorReason ?? PluginErrorReason.CannotParse;
            }
        }
    }

    private mountPlugin(
        funcCode: string | (() => IPlugin.IPluginDefine),
        pluginPath: string) {
        this.state = PluginState.Loading;
        let _instance: IPlugin.IPluginDefine;

        const _module: any = { exports: {} };
        try {
            if (typeof funcCode === "string") {
                // 插件的环境变量
                const env = {
                    getUserVariables: () => {
                        return (
                            _internalPluginMeta.getUserVariables(this.name)
                        );
                    },
                    get userVariables() {
                        return this.getUserVariables() ?? {};
                    },
                    appVersion,
                    os: "android",
                    lang: "zh-CN",
                };
                const _process = {
                    platform: "android",
                    version: appVersion,
                    env,
                };

                // eslint-disable-next-line no-new-func
                _instance = Function(`
                    'use strict';
                    return function(require, __musicfree_require, module, exports, console, env, URL, process) {
                        ${funcCode}
                    }
                `)()(
                    _require,
                    _require,
                    _module,
                    _module.exports,
                    _console,
                    env,
                    URL,
                    _process
                );
                if (_module.exports.default) {
                    _instance = _module.exports
                        .default as IPlugin.IPluginInstance;
                } else {
                    _instance = _module.exports as IPlugin.IPluginInstance;
                }
            } else {
                _instance = funcCode();
            }
            // 插件初始化后的一些操作
            if (Array.isArray(_instance.userVariables)) {
                _instance.userVariables = _instance.userVariables.filter(
                    it => it?.key,
                );
            }
            this.checkValid(_instance);
        } catch (e: any) {
            this.state = PluginState.Error;
            this.errorReason = e?.errorReason ?? PluginErrorReason.CannotParse;

            errorLog(`${pluginPath}插件无法解析 `, {
                errorReason: this.errorReason,
                message: e?.message,
                stack: e?.stack,
            });
            _instance = e?.instance ?? {
                platform: "",
                appVersion: "",
                async getMediaSource() {
                    return null;
                },
                async search() {
                    return {};
                },
                async getAlbumInfo() {
                    return null;
                },
            };
        }

        this.instance = _instance;
        this.path = pluginPath;
        this.name = _instance.platform;
        this.supportedMethods = new Set(Object.keys(_instance).filter(
            key => typeof (_instance[key]) === "function",
        ) as any);

        // 检测name & 计算hash
        if (
            this.name === "" ||
            !this.name
        ) {
            this.hash = "";
            this.state = PluginState.Error;
            this.errorReason = this.errorReason ?? PluginErrorReason.CannotParse;
        } else {
            if (typeof funcCode === "string") {
                this.hash = sha256(funcCode).toString();
            } else {
                this.hash = sha256(pluginPath + "@" + appVersion).toString();
            }
        }


        if (this.state !== PluginState.Error) {
            this.state = PluginState.Mounted;
        }
    }

    private checkValid(_instance: IPlugin.IPluginDefine) {
        /** 版本号校验 */
        if (
            _instance.appVersion &&
            !satisfies(DeviceInfo.getVersion(), _instance.appVersion)
        ) {
            throw {
                instance: _instance,
                state: PluginState.Error,
                errorReason: PluginErrorReason.VersionNotMatch,
            };
        }
        return true;
    }
}


const localFilePluginDefine: IPlugin.IPluginDefine = {
    platform: localPluginPlatform,
    async getMusicInfo(musicBase) {
        const localPath = getLocalPath(musicBase);
        if (localPath) {
            const coverImg = await Mp3Util.getMediaCoverImg(localPath);
            return {
                artwork: coverImg,
            };
        }
        return null;
    },
    async getLyric(musicBase) {
        const localPath = getLocalPath(musicBase);
        let rawLrc: string | null = null;
        if (localPath) {
            // 读取内嵌歌词
            try {
                rawLrc = await Mp3Util.getLyric(localPath);
            } catch (e) {
                console.log("读取内嵌歌词失败", e);
            }
            if (!rawLrc) {
                // 读取配置歌词
                const lastDot = localPath.lastIndexOf(".");
                const lrcPath = localPath.slice(0, lastDot) + ".lrc";

                try {
                    if (await exists(lrcPath)) {
                        rawLrc = await readFile(lrcPath, "utf8");
                    }
                } catch { }
            }
        }

        return rawLrc
            ? {
                rawLrc,
            }
            : null;
    },
    async importMusicItem(urlLike) { // 绝对路径
        let meta: any = {};
        let id: string;

        try {
            meta = await Mp3Util.getBasicMeta(urlLike);
            const fileStat = await stat(urlLike);
            id =
                CryptoJs.MD5(fileStat.originalFilepath).toString(
                    CryptoJs.enc.Hex,
                ) || nanoid();
        } catch {
            id = nanoid();
        }

        return {
            id: id,
            platform: localPluginPlatform,
            title: meta?.title ?? getFileName(urlLike),
            artist: meta?.artist ?? "未知歌手",
            duration: parseInt(meta?.duration ?? "0", 10) / 1000,
            album: meta?.album ?? "未知专辑",
            artwork: "",
            [internalSerializeKey]: {
                localPath: urlLike,
            },
            url: urlLike,
        };
    },
    async getMediaSource(musicItem, quality) {
        if (quality === "standard") {
            return {
                url: addFileScheme(musicItem.$?.localPath || musicItem.url),
            };
        }
        return null;
    },

};

export const localFilePlugin = new Plugin(function () {
    return localFilePluginDefine;
}, "internal-plugin://local-file-plugin");
