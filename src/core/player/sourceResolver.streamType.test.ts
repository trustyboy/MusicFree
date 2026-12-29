import { StreamType } from '@/native/audioEngine';

import { SourceResolver } from './sourceResolver';

import type { SourceCache } from './sourceCache';
import type { IConfig } from '@/core/config';
import type { IMediaMeta } from '@/core/mediaMeta';
import type { IPluginManager, Plugin } from '@/core/plugin';
import type { MusicItem } from '@/types';

jest.mock('@/native/audioEngine', () => ({
    StreamType: { Progressive: 'progressive', Hls: 'hls', Dash: 'dash' },
}));

jest.mock('@/infra/storage', () => ({
    getOrCreateMMKV: () => ({}),
    getObject: () => undefined,
    setObject: () => true,
}));

jest.mock('@/infra/network', () => ({
    getNetworkClass: async () => 'nonCellular',
    onNetworkClassChange: () => () => undefined,
}));

jest.mock('@dr.pogodin/react-native-fs', () => ({
    exists: jest.fn(async () => false),
}));

jest.mock('@/infra/timer', () => {
    class TimeoutError extends Error {}
    return {
        TimeoutError,
        delay: () => Promise.resolve(),
        withTimeout: (p: Promise<unknown>) => p,
    };
});

jest.mock('@/infra/webdavMusicCache', () => ({
    isWebdavMusicCacheUrl: () => false,
    resolveWebdavMusicCache: jest.fn(async () => null),
}));

const item = { platform: 'demo', id: 's1', title: 't' } as MusicItem;

function resolveWithPluginSource(source: Record<string, unknown>) {
    const getMediaSource = jest.fn(async () => source);
    const plugin = {
        platform: 'demo',
        supportedMethods: new Set(['getMediaSource']),
        methods: { getMediaSource },
        definition: {},
    } as unknown as Plugin;
    const cache = {
        rememberStreamType: jest.fn(),
        resolveWith: async (
            _key: string,
            factory: () => Promise<{ resolved: unknown } | null>,
        ) => (await factory())?.resolved ?? null,
    } as unknown as SourceCache;
    const config = {
        get: (key: string) =>
            key === 'basic.useCelluarNetworkPlay' ? true : undefined,
    } as unknown as IConfig;
    const mediaMeta = {
        getLocalFiles: () => [],
    } as unknown as IMediaMeta;
    const plugins = {
        pickSourcePlugin: () => plugin,
        getAlternative: () => null,
        getByPlatform: () => undefined,
        getAll: () => [],
        isEnabled: () => true,
    } as unknown as IPluginManager;

    return new SourceResolver({
        pluginManager: plugins,
        mediaMeta,
        config,
        cache,
    }).resolve(item, 'standard');
}

describe('插件 getMediaSource 流类型识别补丁', () => {
    it('URL 无 .m3u8 后缀但 type 为 hls 时识别为 HLS', async () => {
        const outcome = await resolveWithPluginSource({
            url: 'https://cdn.example.com/live/stream?token=abc',
            type: 'hls',
        });
        expect(outcome.ok).toBe(true);
        if (outcome.ok) {
            expect(outcome.source.streamType).toBe(StreamType.Hls);
        }
    });

    it('type 大小写不敏感（如 HLS / DASH）', async () => {
        const upperHls = await resolveWithPluginSource({
            url: 'https://cdn.example.com/play?id=1',
            type: 'HLS',
        });
        expect(upperHls.ok && upperHls.source.streamType).toBe(StreamType.Hls);

        const upperDash = await resolveWithPluginSource({
            url: 'https://cdn.example.com/manifest?a=1',
            type: 'DASH',
        });
        expect(upperDash.ok && upperDash.source.streamType).toBe(StreamType.Dash);
    });

    it('未传 type 或 type 未知时仍按 URL 后缀识别', async () => {
        const fallbackHls = await resolveWithPluginSource({
            url: 'https://cdn.example.com/a.m3u8',
        });
        expect(fallbackHls.ok && fallbackHls.source.streamType).toBe(
            StreamType.Hls,
        );

        const progressive = await resolveWithPluginSource({
            url: 'https://cdn.example.com/a.mp3',
            type: 'other',
        });
        expect(progressive.ok && progressive.source.streamType).toBe(
            StreamType.Progressive,
        );
    });
});
