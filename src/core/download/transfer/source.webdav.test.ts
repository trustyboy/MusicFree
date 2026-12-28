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
