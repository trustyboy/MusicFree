import { StyleSheet, View } from 'react-native';

import { showToast } from '@/components/overlay';
import { Switch } from '@/components/ui/Switch';
import { Text } from '@/components/ui/Text';
import { setPlaybackDiagnostics, usePlaybackDiagnostics } from '@/core/player';
import { space } from '@/design';
import { useT } from '@/i18n';
import { copyText } from '@/infra/clipboard';

/** 播放诊断仅保留在本次会话，离开页面后继续收集。 */
function PlaybackDiagnostics() {
    const t = useT();
    const lines = usePlaybackDiagnostics();
    const label = t('errorLog.playbackDiagnostics');

    const copy = () => {
        if (!lines?.length) return;
        copyText(lines.join('\n'))
            .then(() => showToast(t('errorScreen.copied'), { type: 'success' }))
            .catch(() =>
                showToast(t('feedback.operationFailed'), { type: 'error' }),
            );
    };

    return (
        <View style={styles.section}>
            <View style={styles.row}>
                <Text style={styles.title}>{label}</Text>
                <Switch
                    checked={lines !== null}
                    onChange={setPlaybackDiagnostics}
                    accessibilityLabel={label}
                />
            </View>
            {lines !== null ? (
                <Text size="sm" color="textSecondary">
                    {t('errorLog.diagnosticsHint')}
                </Text>
            ) : null}
            {lines?.length ? (
                <Text color="primary" onPress={copy} accessibilityRole="button">
                    {t('errorLog.copyDiagnostics')}
                </Text>
            ) : null}
        </View>
    );
}

const styles = StyleSheet.create({
    section: { gap: space.xs },
    row: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
    title: { flex: 1 },
});

export { PlaybackDiagnostics };
