import { atom, getDefaultStore, useAtomValue } from 'jotai';

import type { WebdavProbeResult } from '@/infra/webdavMusicCache';
import type { AudioErrorCode } from '@/native/audioEngine';
import type { QualityKey } from '@/types';

/** 只接受宿主分类；插件返回值、歌曲信息、URL 和异常文本均不进入日志。 */
type PlaybackEvent =
    | `${AudioErrorCode}`
    | 'started'
    | 'cellularBlocked'
    | 'unavailable'
    | 'retryPlugin'
    | 'similarOnly'
    | 'webdav'
    | 'embedded'
    | 'plugin.source'
    | 'plugin.emptyUrl'
    | 'plugin.none'
    | 'plugin.error'
    | 'plugin.timeout';

const MAX_LINES = 100;
/** null 表示关闭，空数组表示已开启、等待首次播放。只在本次进程内保留。 */
const linesAtom = atom<readonly string[] | null>(null);
let startedAt = 0;

/** 关闭立即清空；重新开启以新的时间原点记录。 */
function setPlaybackDiagnostics(enabled: boolean): void {
    startedAt = Date.now();
    getDefaultStore().set(linesAtom, enabled ? [] : null);
}

/** 错误日志页读取快照，只有用户主动复制时才把它交给剪贴板。 */
function usePlaybackDiagnostics() {
    return useAtomValue(linesAtom);
}

/** 用相对时间定位慢步骤，条数有界，不记录进度事件。 */
function recordPlayback(
    event: PlaybackEvent | `webdav.${WebdavProbeResult}`,
    detail?: QualityKey | number,
): void {
    const store = getDefaultStore();
    const lines = store.get(linesAtom);
    if (!lines) return;
    const field = event.startsWith('webdav.')
        ? 'elapsedMs'
        : event.startsWith('plugin.')
        ? 'quality'
        : 'slot';
    const suffix = detail === undefined ? '' : ` ${field}=${detail}`;
    const line = `+${Date.now() - startedAt}ms ${event}${suffix}`;
    store.set(linesAtom, [...lines.slice(1 - MAX_LINES), line]);
}

/** 每轮 WebDAV 探测只写结果和耗时（毫秒）。 */
function recordWebdav(result: WebdavProbeResult, elapsedMs: number): void {
    recordPlayback(`webdav.${result}`, elapsedMs);
}

/** 原生错误码来自桥，对未知值统一归类，禁止记录自由文本。 */
function recordPlaybackError(code: AudioErrorCode, slotId: number): void {
    const safeCode = [
        'E_SOURCE',
        'E_RESOLVE',
        'E_UNSUPPORTED',
        'E_DECODE',
    ].includes(code)
        ? code
        : 'E_UNKNOWN';
    recordPlayback(safeCode, slotId);
}

export {
    recordPlayback,
    recordPlaybackError,
    recordWebdav,
    setPlaybackDiagnostics,
    usePlaybackDiagnostics,
};
