import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { showToast } from '@/components/overlay';
import { Switch } from '@/components/ui/Switch';
import { Text } from '@/components/ui/Text';
import { setPlaybackDiagnostics, usePlaybackDiagnostics } from '@/core/player';
import { copyText } from '@/infra/clipboard';

import { PlaybackDiagnostics } from './PlaybackDiagnostics';

jest.mock('@/components/overlay', () => ({ showToast: jest.fn() }));
jest.mock('@/components/ui/Switch', () => ({ Switch: () => null }));
jest.mock('@/components/ui/Text', () => ({ Text: () => null }));
jest.mock('@/core/player', () => ({
    setPlaybackDiagnostics: jest.fn(),
    usePlaybackDiagnostics: jest.fn(),
}));
jest.mock('@/design', () => ({ space: { xs: 4, sm: 8 } }));
jest.mock('@/i18n', () => ({ useT: () => (key: string) => key }));
jest.mock('@/infra/clipboard', () => ({
    copyText: jest.fn(async () => undefined),
}));

it('开启后提示复现，收到记录才允许复制，关闭后收起', async () => {
    let screen!: ReactTestRenderer;
    const update = (lines: readonly string[] | null) => {
        jest.mocked(usePlaybackDiagnostics).mockReturnValue(lines);
        act(() => screen.update(<PlaybackDiagnostics />));
    };
    const button = () =>
        screen.root.findAllByType(Text).find(node => node.props.onPress);
    jest.mocked(usePlaybackDiagnostics).mockReturnValue(null);
    act(() => {
        screen = create(<PlaybackDiagnostics />);
    });
    expect(screen.root.findByType(Switch).props.checked).toBe(false);
    act(() => screen.root.findByType(Switch).props.onChange(true));
    expect(setPlaybackDiagnostics).toHaveBeenCalledWith(true);
    update([]);
    expect(screen.root.findByType(Switch).props.checked).toBe(true);
    expect(button()).toBeUndefined();
    update(['webdav.miss', 'plugin.source']);
    expect(copyText).not.toHaveBeenCalled();
    await act(async () => button()?.props.onPress());
    expect(copyText).toHaveBeenCalledWith('webdav.miss\nplugin.source');
    expect(showToast).toHaveBeenCalledWith('errorScreen.copied', {
        type: 'success',
    });
    act(() => screen.root.findByType(Switch).props.onChange(false));
    expect(setPlaybackDiagnostics).toHaveBeenCalledWith(false);
    update(null);
    expect(button()).toBeUndefined();
    act(() => screen.unmount());
});
