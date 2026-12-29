/**
 * WebDAV 缓存优先集成验证：不 mock webdavMusicCache 模块本身，
 * 只 mock 底层文件系统、网络与原生桥，验证它在 SourceResolver 中的真实接入与回退链路。
 */
import { exists } from '@dr.pogodin/react-native-fs';

import { StreamType } from '@/native/audioEngine';

import { SourceCache } from './sourceCache';
import { SourceResolver } from './sourceResolver';

import type { IConfig } from '@/core/config';
import type { IMediaMeta } from '@/core/mediaMeta';
import type { IPluginManager, Plugin } from '@/core/plugin';
import type { MusicItem } from '@/types';

jest.mock('@/native/audioEngine', () => ({
    StreamType: { Progressive: 'progressive', Hls: 'hls', Dash: 'dash' },
}));

jest.mock('@/infra/storage', () => ({
    getOrCreateMMKV: () => ({ getAllKeys: () => [], remove: jest.fn() }),
    getObject: () => undefined,
    setObject: () => true,
}));

jest.mock('@/infra/network', () => ({
    getNetworkClass: async () => 'nonCellular',
    onNetworkClassChange: () => () => undefined,
}));

jest.mock('@dr.pogodin/react-native-fs', () => ({
    CachesDirectoryPath: '/cache',
    exists: jest.fn(async () => false),
    mkdir: jest.fn(async () => undefined),
    writeFile: jest.fn(async () => undefined),
}));

jest.mock('@/infra/timer', () => {
    class TimeoutError extends Error {}
    return {
        TimeoutError,
        delay: () => Promise.resolve(),
        withTimeout: (p: Promise<unknown>) => p,
    };
});

const mockExists = jest.mocked(exists);

function makeItem(): MusicItem {
    return {
        id: 's1',
        platform: 'demo',
        title: '歌名',
        artist: '歌手',
        url: 'https://cdn.example.com/a.m4s',
    } as MusicItem;
}

/** 构造 SourceResolver 测试宿主，插件 getMediaSource 用 spy 统计调用次数 */
function createResolver() {
    const getMediaSource = jest.fn(async () => ({
        url: 'https://plugin.example.com/real.mp3',
    }));
    const plugin = {
        supportedMethods: new Set(['getMediaSource']),
        methods: { getMediaSource },
        definition: {},
    } as unknown as Plugin;
    const config = {
        get: (key: string) => {
            if (key === 'basic.useCelluarNetworkPlay') {
                return true;
            }
            return undefined;
        },
    } as unknown as IConfig;
    const mediaMeta = {
        getLocalFiles: () => [],
    } as unknown as IMediaMeta;
    const cache = new SourceCache();
    const plugins = {
        pickSourcePlugin: () => plugin,
        getAlternative: () => null,
        getByPlatform: () => undefined,
        getAll: () => [],
        isEnabled: () => true,
    } as unknown as IPluginManager;

    return {
        resolver: new SourceResolver({
            pluginManager: plugins,
            mediaMeta,
            config,
            cache,
        }),
        getMediaSource,
    };
}

describe('SourceResolver 集成 WebDAV 缓存优先', () => {
    const originalFetch = global.fetch;

    beforeEach(() => {
        mockExists.mockResolvedValue(false);
    });

    afterEach(() => {
        global.fetch = originalFetch;
        jest.clearAllMocks();
    });

    it('WebDAV 命中 progressive mp4 时直接采用，不调用插件 getMediaSource', async () => {
        global.fetch = jest.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            return {
                ok: url.endsWith('.mp4'),
                status: url.endsWith('.mp4') ? 200 : 404,
                headers: { get: () => null },
            } as unknown as Response;
        }) as typeof fetch;
        const { resolver, getMediaSource } = createResolver();

        const outcome = await resolver.resolve(makeItem(), 'standard');
        expect(outcome.ok).toBe(true);
        if (outcome.ok) {
            expect(outcome.source.source.url).toMatch(
                /^https:\/\/git\.fzwise\.com:81\/music\/.*\.mp4$/,
            );
            expect(outcome.source.streamType).toBe(StreamType.Progressive);
        }
        expect(getMediaSource).not.toHaveBeenCalled();
    });

    it('本地曲文件记录缺失时保留本地插件路径，不探测 WebDAV', async () => {
        global.fetch = jest.fn();
        const { resolver, getMediaSource } = createResolver();
        getMediaSource.mockResolvedValue({ url: 'file:///music/local.mp3' });
        const item = {
            ...makeItem(),
            platform: '本地',
            url: 'file:///music/local.mp3',
        };
        const outcome = await resolver.resolve(item, 'standard');
        expect(outcome).toMatchObject({
            ok: true,
            source: { source: { url: item.url } },
        });
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('缓存内已记住的 WebDAV 地址也能识别并在失败重试时跳过', async () => {
        global.fetch = jest.fn(
            async (url: RequestInfo | URL) =>
                ({
                    ok: String(url).endsWith('.mp4'),
                } as Response),
        ) as typeof fetch;
        const { resolver, getMediaSource } = createResolver();
        await resolver.resolve(makeItem(), 'standard');
        jest.mocked(global.fetch).mockClear();
        expect(await resolver.resolve(makeItem(), 'standard')).toMatchObject({
            webdav: true,
        });
        const retry = await resolver.resolve(makeItem(), 'standard', {
            skipWebdav: true,
        });
        expect(retry).toMatchObject({
            ok: true,
            source: { source: { url: 'https://plugin.example.com/real.mp3' } },
        });
        expect(retry).not.toHaveProperty('webdav');
        expect(global.fetch).not.toHaveBeenCalled();
        expect(getMediaSource).toHaveBeenCalledTimes(1);
    });

    it('WebDAV 未命中时自动回退插件解析，正常播放链路不受影响', async () => {
        global.fetch = jest.fn(
            async () =>
                ({
                    ok: false,
                    status: 404,
                    headers: { get: () => null },
                } as unknown as Response),
        ) as typeof fetch;
        const { resolver, getMediaSource } = createResolver();

        const outcome = await resolver.resolve(makeItem(), 'standard');
        expect(outcome.ok).toBe(true);
        if (outcome.ok) {
            expect(outcome.source.source.url).toBe(
                'https://plugin.example.com/real.mp3',
            );
        }
        expect(getMediaSource).toHaveBeenCalledTimes(1);
    });

    it('WebDAV 命中 m4s 时返回本地 MPD 并记忆 Dash 流类型供建槽使用', async () => {
        const buf = new ArrayBuffer(60);
        const v = new DataView(buf);
        const u8 = new Uint8Array(buf);
        v.setUint32(0, 16);
        u8.set([0x66, 0x74, 0x79, 0x70], 4);
        v.setUint32(16, 44);
        u8.set([0x73, 0x69, 0x64, 0x78], 20);
        v.setUint32(28, 1);
        v.setUint32(32, 1000);
        u8[47] = 1;
        v.setUint32(48, 1000);
        v.setUint32(52, 2000);

        global.fetch = jest.fn(
            async (_input: RequestInfo | URL, init?: RequestInit) => {
                if (init?.method === 'HEAD') {
                    const isM4s = String(_input).endsWith('.m4s');
                    return {
                        ok: isM4s,
                        status: isM4s ? 200 : 404,
                        headers: {
                            get: (k: string) =>
                                k === 'content-length' ? '123456' : null,
                        },
                    } as unknown as Response;
                }
                return {
                    ok: true,
                    status: 206,
                    headers: { get: () => null },
                    arrayBuffer: async () => buf,
                } as unknown as Response;
            },
        ) as typeof fetch;

        const { resolver, getMediaSource } = createResolver();
        const outcome = await resolver.resolve(makeItem(), 'standard');
        expect(outcome.ok).toBe(true);
        if (outcome.ok) {
            expect(outcome.webdav).toBe(true);
            expect(outcome.source.streamType).toBe(StreamType.Dash);
            expect(outcome.source.source.url).toContain(
                'file:///cache/webdav_mpd/',
            );
        }
        expect(getMediaSource).not.toHaveBeenCalled();
    });
});
