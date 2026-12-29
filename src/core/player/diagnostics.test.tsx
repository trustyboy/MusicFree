import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import {
    recordPlayback,
    recordPlaybackError,
    recordWebdav,
    setPlaybackDiagnostics,
    usePlaybackDiagnostics,
} from './diagnostics';

import type { AudioErrorCode } from '@/native/audioEngine';

it('诊断默认关闭，离页后保留最近 100 条，过滤未知错误码并在关闭时清空', () => {
    let lines: readonly string[] | null = null;
    function Viewer() {
        lines = usePlaybackDiagnostics();
        return null;
    }
    let screen!: ReactTestRenderer;
    recordPlayback('started', 1);
    act(() => {
        screen = create(<Viewer />);
    });
    expect(lines).toBeNull();
    act(() => setPlaybackDiagnostics(true));
    act(() => screen.unmount());
    for (let i = 0; i < 100; i++) recordPlayback('started', i);
    recordWebdav('timeout', 5000);
    recordPlaybackError(
        'https://user:secret@example.org' as AudioErrorCode,
        101,
    );
    act(() => {
        screen = create(<Viewer />);
    });
    expect(lines).toHaveLength(100);
    expect(lines).toContainEqual(expect.stringContaining('webdav.timeout'));
    expect(lines).toContainEqual(expect.stringContaining('E_UNKNOWN'));
    expect(JSON.stringify(lines)).not.toContain('secret');
    act(() => setPlaybackDiagnostics(false));
    expect(lines).toBeNull();
    act(() => setPlaybackDiagnostics(true));
    expect(lines).toEqual([]);
    act(() => setPlaybackDiagnostics(false));
    act(() => screen.unmount());
});
