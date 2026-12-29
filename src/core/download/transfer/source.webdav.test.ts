import { resolveWebdavMusicCache } from '@/infra/webdavMusicCache';

import { resolveDownloadSource } from './source';

import type { Plugin } from '@/core/plugin';
import type { MusicItem } from '@/types';

jest.mock('@/infra/webdavMusicCache', () => ({
    resolveWebdavMusicCache: jest.fn(),
}));

const mockWebdav = jest.mocked(resolveWebdavMusicCache);
const music = { platform: 'demo', id: 's1', title: 't' } as MusicItem;

describe('下载源 WebDAV 缓存优先', () => {
    afterEach(() => {
        jest.clearAllMocks();
    });

    it('WebDAV 有 progressive 直链时优先用于下载且不请求插件', async () => {
        mockWebdav.mockResolvedValue({
            url: 'https://git.fzwise.com:81/music/a.mp4',
            streamType: 'progressive',
        });
        const getMediaSource = jest.fn(async () => ({
            url: 'https://plugin.example.com/a.flac',
        }));
        const plugin = { methods: { getMediaSource } } as unknown as Plugin;

        const result = await resolveDownloadSource(
            plugin,
            music,
            'standard',
            'asc',
        );
        expect(result?.url).toBe('https://git.fzwise.com:81/music/a.mp4');
        expect(getMediaSource).not.toHaveBeenCalled();
    });

    it('WebDAV 仅返回本地 MPD（DASH）时跳过它并回退插件直链下载', async () => {
        mockWebdav.mockResolvedValue({
            url: 'file:///cache/webdav_mpd/a_1.mpd',
            streamType: 'dash',
        });
        const getMediaSource = jest.fn(async () => ({
            url: 'https://plugin.example.com/real.m4a',
        }));
        const plugin = { methods: { getMediaSource } } as unknown as Plugin;

        const result = await resolveDownloadSource(
            plugin,
            music,
            'standard',
            'asc',
        );
        expect(result?.url).toBe('https://plugin.example.com/real.m4a');
        expect(getMediaSource).toHaveBeenCalled();
    });

    it('本地条目缺少文件时不探测 WebDAV', async () => {
        const getMediaSource = jest.fn(async () => null);
        const plugin = { methods: { getMediaSource } } as unknown as Plugin;
        const result = await resolveDownloadSource(
            plugin,
            { ...music, platform: '本地' },
            'standard',
            'asc',
        );
        expect(result).toBeNull();
        expect(mockWebdav).not.toHaveBeenCalled();
    });

    it('升级已有高音质文件时跳过 WebDAV，只采用更高档的音源', async () => {
        const getMediaSource = jest.fn(async () => ({
            url: 'https://plugin.example.com/super.flac',
            quality: 'super',
        }));
        const plugin = { methods: { getMediaSource } } as unknown as Plugin;
        const result = await resolveDownloadSource(
            plugin,
            music,
            'super',
            'asc',
            'high',
        );
        expect(mockWebdav).not.toHaveBeenCalled();
        expect(result?.resolvedQuality).toBe('super');
    });

    it('未命中后逐档回退只探测一次 WebDAV，且仅取直链', async () => {
        mockWebdav.mockResolvedValue(null);
        const getMediaSource = jest.fn(async () => null);
        const plugin = { methods: { getMediaSource } } as unknown as Plugin;
        await resolveDownloadSource(plugin, music, 'super', 'desc');
        expect(getMediaSource).toHaveBeenCalledTimes(4);
        expect(mockWebdav).toHaveBeenCalledTimes(1);
        expect(mockWebdav).toHaveBeenCalledWith(music, 'super', {
            progressiveOnly: true,
        });
    });

    it('首次下载不把音质未知的缓存标成无损', async () => {
        mockWebdav.mockResolvedValue({
            url: 'https://cache.example.com/a.mp4',
            streamType: 'progressive',
        });
        const result = await resolveDownloadSource(
            {} as Plugin,
            music,
            'super',
            'asc',
        );
        expect(result).toMatchObject({
            resolvedQuality: 'standard',
            webdav: true,
        });
    });

    it('已有更高音质文件（owned）时不拿低音质 WebDAV 覆盖', async () => {
        mockWebdav.mockResolvedValue({
            url: 'https://git.fzwise.com:81/music/a-low.mp3',
            streamType: 'progressive',
        });
        const getMediaSource = jest.fn(async () => ({
            url: 'https://plugin.example.com/super.flac',
        }));
        const plugin = { methods: { getMediaSource } } as unknown as Plugin;

        const result = await resolveDownloadSource(
            plugin,
            music,
            'low',
            'asc',
            'super',
        );
        expect(result).toBeNull();
        expect(mockWebdav).not.toHaveBeenCalled();
    });
});
