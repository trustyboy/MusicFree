import { exists, writeFile } from '@dr.pogodin/react-native-fs';

import { resolveWebdavMusicCache } from './webdavMusicCache';

import type { MusicItem } from '@/types';

// 用 Jest 时钟驱动原生定时器，保留 withTimeout 的真实取消路径。
jest.mock('@/native/specs/NativeTimer', () => {
    const handles = new Map<number, ReturnType<typeof setTimeout>>();
    let fire: (event: { id: number }) => void;
    return {
        onTimerFire: (callback: typeof fire) => {
            fire = callback;
        },
        setTimeout: (id: number, ms: number) => {
            handles.set(
                id,
                setTimeout(() => fire({ id }), ms),
            );
        },
        clearTimeout: (id: number) => {
            clearTimeout(handles.get(id));
            handles.delete(id);
        },
    };
});

jest.mock('@dr.pogodin/react-native-fs', () => ({
    CachesDirectoryPath: '/cache',
    exists: jest.fn(async () => false),
    mkdir: jest.fn(async () => undefined),
    writeFile: jest.fn(async () => undefined),
}));

const mockExists = jest.mocked(exists);
const mockWriteFile = jest.mocked(writeFile);

/** 构造测试音乐条目 */
function makeItem(url = 'https://cdn.example.com/a.m4s'): MusicItem {
    return {
        id: '1',
        platform: 'test',
        title: '歌名',
        artist: '歌手',
        url,
    } as MusicItem;
}

/** 构造一个最小含 ftyp 与 sidx 的 MP4 前缀字节 */
function makeMp4HeaderWithSidx(): Uint8Array {
    // ftyp(16) + sidx(44)：version 0，timescale=1000，1 个 reference 时长 2000ms
    const buf = new ArrayBuffer(60);
    const v = new DataView(buf);
    const u8 = new Uint8Array(buf);
    v.setUint32(0, 16);
    u8.set([0x66, 0x74, 0x79, 0x70], 4); // ftyp
    u8.set([0, 0, 0, 0], 8);
    v.setUint32(16, 44);
    u8.set([0x73, 0x69, 0x64, 0x78], 20); // sidx
    u8.set([0, 0, 0, 0], 24); // version=0 flags=0
    v.setUint32(28, 1); // reference_ID
    v.setUint32(32, 1000); // timescale
    // 36..43: earliest_presentation_time + first_offset 默认 0
    u8[46] = 0;
    u8[47] = 1; // reference_count = 1（44..45 为 reserved，46..47 为计数）
    v.setUint32(48, 1000); // referenced_size
    v.setUint32(52, 2000); // subsegment_duration = 2s
    return u8;
}

describe('webdavMusicCache 缓存优先解析', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.useRealTimers();
        jest.clearAllMocks();
    });

    it('命中 progressive 时优先使用 mp4 直链且不探测 m4s', async () => {
        global.fetch = jest.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            const isMp4 = url.endsWith('.mp4');
            return {
                ok: isMp4,
                status: isMp4 ? 200 : 404,
                headers: { get: () => null },
            } as unknown as Response;
        }) as typeof fetch;

        const hit = await resolveWebdavMusicCache(makeItem(), 'standard');
        expect(hit).toEqual({
            url: 'https://git.fzwise.com:81/music/%E6%AD%8C%E5%90%8D-%E6%AD%8C%E6%89%8B.mp4',
            streamType: 'progressive',
        });
        const urls = (global.fetch as jest.Mock).mock.calls.map(c =>
            String(c[0]),
        );
        expect(urls.some(u => u.endsWith('.m4s'))).toBe(false);
    });

    it('原始音源扩展名非 m4s 时优先尝试同源格式', async () => {
        global.fetch = jest.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            const ok = url.endsWith('.flac') || url.endsWith('.mp4');
            return {
                ok,
                status: ok ? 200 : 404,
                headers: { get: () => null },
            } as unknown as Response;
        }) as typeof fetch;

        const hit = await resolveWebdavMusicCache(
            makeItem('https://cdn.example.com/a.flac'),
            'standard',
        );
        expect(hit?.url.endsWith('.flac')).toBe(true);
    });

    it('m4s 未命中直链时生成本地 MPD 并以 Dash 返回', async () => {
        mockExists.mockResolvedValue(false);
        global.fetch = jest.fn(
            async (_input: RequestInfo | URL, init?: RequestInit) => {
                if (init?.method === 'HEAD') {
                    const url = String(_input);
                    return {
                        ok: url.endsWith('.m4s'),
                        status: url.endsWith('.m4s') ? 200 : 404,
                        headers: {
                            get: (k: string) =>
                                k === 'content-length' ? '99999' : null,
                        },
                    } as unknown as Response;
                }
                const bytes = makeMp4HeaderWithSidx();
                return {
                    ok: true,
                    status: 206,
                    headers: { get: () => null },
                    arrayBuffer: async () => bytes.buffer,
                } as unknown as Response;
            },
        ) as typeof fetch;

        const hit = await resolveWebdavMusicCache(makeItem(), 'standard');
        expect(hit?.streamType).toBe('dash');
        expect(hit?.url).toContain('file:///cache/webdav_mpd/');
        expect(hit?.url.endsWith('.mpd')).toBe(true);
        expect(mockWriteFile).toHaveBeenCalledTimes(1);
        const written = String(mockWriteFile.mock.calls[0]?.[1]);
        expect(written).toContain('<MPD ');
        expect(written).toContain('PT2.000S');
    });

    it('下载未命中时只探测直链，跳过 M4S 和 MPD', async () => {
        const fetchMock = jest.fn(
            async (_url: RequestInfo | URL) => ({ ok: false } as Response),
        );
        global.fetch = fetchMock as typeof fetch;
        const hit = await resolveWebdavMusicCache(makeItem(), 'standard', {
            progressiveOnly: true,
        });
        expect(hit).toBeNull();
        expect(fetchMock).toHaveBeenCalledTimes(16);
        expect(
            fetchMock.mock.calls.some(([url]) => String(url).endsWith('.m4s')),
        ).toBe(false);
        expect(mockWriteFile).not.toHaveBeenCalled();
    });

    it('直链和 M4S 共享剩余时间，超时即返回并取消底层请求', async () => {
        jest.useFakeTimers();
        const onResult = jest.fn();
        let m4sSignal: AbortSignal | null | undefined;
        global.fetch = jest.fn(
            (input: RequestInfo | URL, init?: RequestInit) => {
                if (String(input).endsWith('.m4s')) {
                    m4sSignal = init?.signal;
                    return new Promise<Response>(() => undefined);
                }
                return new Promise<Response>(resolve => {
                    setTimeout(() => resolve({ ok: false } as Response), 60);
                });
            },
        ) as typeof fetch;
        const pending = resolveWebdavMusicCache(makeItem(), 'standard', {
            budgetMs: 100,
            onResult,
        });
        await jest.advanceTimersByTimeAsync(100);
        expect(m4sSignal?.aborted).toBe(true);
        await expect(pending).resolves.toBeNull();
        expect(onResult).toHaveBeenCalledWith('timeout', 100);
        expect(jest.getTimerCount()).toBe(0);
    });

    it('优先候选卡住时，超时仍可采用已命中的下一档', async () => {
        jest.useFakeTimers();
        global.fetch = jest.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.endsWith('.mp4'))
                return new Promise<Response>(() => undefined);
            return { ok: url.endsWith('.m4a') } as Response;
        }) as typeof fetch;
        const pending = resolveWebdavMusicCache(makeItem(), 'standard');
        await jest.advanceTimersByTimeAsync(5000);
        expect((await pending)?.url).toMatch(/\.m4a$/);
    });

    it('全部候选未命中或请求异常时返回 null', async () => {
        global.fetch = jest.fn(
            async () =>
                ({
                    ok: false,
                    status: 404,
                    headers: { get: () => null },
                } as unknown as Response),
        ) as typeof fetch;
        expect(
            await resolveWebdavMusicCache(makeItem(), 'standard'),
        ).toBeNull();

        global.fetch = jest.fn(async () => {
            throw new Error('network down');
        }) as typeof fetch;
        const warnSpy = jest
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        expect(
            await resolveWebdavMusicCache(makeItem(), 'standard'),
        ).toBeNull();
        warnSpy.mockRestore();
    });
});
