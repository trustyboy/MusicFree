import Animated, { LinearTransition } from 'react-native-reanimated';
import {
    act,
    create,
    type ReactTestInstance,
    type ReactTestRenderer,
} from 'react-test-renderer';

import { MusicRow } from '@/widgets/MusicRow';

import HistoryScreen from '..';

import type { MusicItem } from '@/types';
import type { ReactNode } from 'react';

interface NativeListProps {
    data: readonly MusicItem[];
    renderItem: (info: { item: MusicItem; index: number }) => ReactNode;
}

let mockItems: readonly MusicItem[] = [];
const mockScrollToOffset = jest.fn();
const mockScrollToEnd = jest.fn();

jest.mock('react-native-reanimated', () => {
    const React = jest.requireActual<typeof import('react')>('react');
    return {
        __esModule: true,
        default: {
            View: 'AnimatedView',
            FlatList: React.forwardRef<unknown, NativeListProps>(
                (props, ref) => {
                    React.useImperativeHandle(
                        ref,
                        () => ({
                            scrollToOffset: mockScrollToOffset,
                            getNativeScrollRef: () => ({
                                scrollToEnd: mockScrollToEnd,
                            }),
                        }),
                        [],
                    );
                    const first = props.data[0];
                    return first
                        ? props.renderItem({ item: first, index: 0 })
                        : null;
                },
            ),
        },
        Easing: jest.requireActual('react-native').Easing,
        LinearTransition: {},
        useReducedMotion: () => true,
        useSharedValue: (value: number) => React.useRef({ value }).current,
        useAnimatedStyle: (style: () => object) => style(),
    };
});

jest.mock('@react-navigation/native', () => ({ useNavigation: () => ({}) }));
jest.mock('react-native-safe-area-context', () => ({
    useSafeAreaInsets: () => ({ bottom: 0 }),
}));
jest.mock('@/components/layout/AppBar', () => ({ AppBar: () => null }));
jest.mock('@/components/layout/PaperPane', () => ({
    PaperPane: ({ children }: { children: ReactNode }) => children,
}));
jest.mock('@/components/layout/Screen', () => ({
    Screen: ({ children }: { children: ReactNode }) => children,
}));
jest.mock('@/components/ui/ContentUnavailable', () => ({
    ContentUnavailable: () => null,
}));
jest.mock('@/components/ui/Icon', () => ({ Icon: () => null }));
jest.mock('@/core/history', () => ({
    history: {},
    useHistory: () => mockItems,
}));
jest.mock('@/core/player', () => ({ useHasCurrentMusic: () => false }));
jest.mock('@/hooks/useBackAction', () => ({ useBackAction: () => undefined }));
jest.mock('@/hooks/useContentColumn', () => ({
    useContentColumn: () => undefined,
}));
jest.mock('@/hooks/useScreenReaderEnabled', () => ({
    useScreenReaderEnabled: () => false,
}));
jest.mock('@/i18n', () => ({ useT: () => (key: string) => key }));
jest.mock('@/widgets/MusicBar', () => ({ MusicBar: () => null }));
jest.mock('@/widgets/MusicRow', () => ({ MusicRow: () => null }));
jest.mock('@/widgets/overlays/ActionSheetPanel', () => ({}));
jest.mock('@/widgets/overlays/ConfirmDialog', () => ({}));
jest.mock('@/widgets/overlays/MusicItemOptionsPanel', () => ({}));

it('第 15 条记录启用滚动浮钮，跳首尾后隐藏且不重建动画列表', () => {
    const items: MusicItem[] = Array.from({ length: 15 }, (_, index) => ({
        id: String(index),
        platform: 'test',
        title: `歌曲 ${index + 1}`,
        artist: '',
        album: '',
        artwork: '',
        duration: 0,
    }));
    let renderer: ReactTestRenderer | undefined;
    try {
        mockItems = items.slice(0, 14);
        act(() => {
            renderer = create(<HistoryScreen />);
        });
        if (!renderer) throw new Error('最近播放页未挂载');
        const screen = renderer;
        const list = () => screen.root.findByType(Animated.FlatList);
        const isButton = ({ props }: ReactTestInstance) =>
            props.accessibilityRole === 'button' &&
            typeof props.onPress === 'function';
        const visibleButtons = () =>
            screen.root
                .findAllByType(Animated.View)
                .filter(view => !view.props.accessibilityElementsHidden)
                .flatMap(view => view.findAll(isButton));
        const visibleLabels = () =>
            visibleButtons().map(button => button.props.accessibilityLabel);
        const drag = () => act(() => list().props.onScrollBeginDrag?.());
        const top = 'mediaList.a11y.toTop';
        const bottom = 'mediaList.a11y.toBottom';
        const press = (label: string) =>
            act(() => {
                const button = visibleButtons().find(
                    node => node.props.accessibilityLabel === label,
                );
                if (!button) throw new Error(`浮钮不可见：${label}`);
                button.props.onPress();
            });
        const originalList = list();

        drag();
        expect(list().props.data).toHaveLength(14);
        expect(screen.root.findAll(isButton)).toHaveLength(0);

        mockItems = items;
        act(() => screen.update(<HistoryScreen />));
        expect(list().props.data).toBe(items);
        expect(visibleLabels()).toEqual([]);

        drag();
        expect(visibleLabels()).toEqual([top, bottom]);
        press(top);
        expect(mockScrollToOffset).toHaveBeenCalledWith({
            offset: 0,
            animated: false,
        });
        expect(visibleLabels()).toEqual([]);

        drag();
        expect(visibleLabels()).toEqual([top, bottom]);
        press(bottom);
        expect(mockScrollToEnd).toHaveBeenCalledWith({ animated: false });
        expect(visibleLabels()).toEqual([]);

        expect(list()).toBe(originalList);
        expect(list().props.itemLayoutAnimation).toBe(LinearTransition);
        expect(list().findByType(MusicRow).props.item).toBe(items[0]);
    } finally {
        act(() => renderer?.unmount());
    }
});
