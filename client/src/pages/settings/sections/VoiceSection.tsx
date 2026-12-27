import React, { useCallback } from 'react';
import Card from '../../../components/ui/Card';
import { useToast } from '../../../components/ui/Toast';
import { voiceOrdersApi, type VoiceOrderSettings } from '../../../services/voiceOrdersApi';
import { useSectionLock } from '../useSectionLock';
import { useSettingsForm } from '../useSettingsForm';
import { CheckRow, Field, LoadState, LockBanner, SectionHeading, SettingsFooter, useRegisterSettingsForm } from '../SettingsKit';
import type { SectionProps } from '../SettingsLayout';

interface VoiceForm {
  settings: Partial<VoiceOrderSettings> & Record<string, any>;
  /** A newly typed transcription API key; empty keeps the stored one. */
  apiKey: string;
}

const MB = 1048576;

/**
 * Voice orders (Cloud; prototype placeholder `s-cloud-admin-08`). The old VoiceOrderSettingsPanel
 * (WP-10b): same GET/PUT `/shop/voice-orders/settings` and payload (all settings, plus
 * `transcription_api_key` only when a new key is typed); now on the shared footer and edit lock.
 */
export default function VoiceSection({ canEdit, label, userName }: SectionProps) {
  const toast = useToast();
  const lock = useSectionLock('voice', canEdit, userName);

  const load = useCallback(async (): Promise<VoiceForm> => ({ settings: { ...(await voiceOrdersApi.getSettings()) }, apiKey: '' }), []);
  const save = useCallback(async (next: VoiceForm): Promise<VoiceForm> => {
    const patch: Record<string, unknown> = { ...next.settings };
    if (next.apiKey.trim()) patch.transcription_api_key = next.apiKey.trim();
    const updated = await voiceOrdersApi.updateSettings(patch);
    return { settings: updated ? { ...updated } : next.settings, apiKey: '' };
  }, []);
  const form = useSettingsForm<VoiceForm>({
    load,
    save,
    lock,
    canEdit,
    onSaved: () => toast.success('Saved'),
    onError: (m) => toast.error(m || 'Could not save the voice settings'),
  });
  useRegisterSettingsForm(form);
  const v = form.value;
  const ro = !form.editable;
  const set = (patch: VoiceForm['settings']) => form.update((p) => ({ ...p, settings: { ...p.settings, ...patch } }));
  const s = v?.settings;

  return (
    <div>
      <SectionHeading>{label}</SectionHeading>
      <LockBanner lock={lock} />
      <LoadState form={form} />
      {v && s && (
        <div className="grid max-w-[820px] grid-cols-1 gap-3.5 min-[901px]:grid-cols-2">
          <Card title="Voice ordering" subtitle="Customers record their order in the mobile app">
            <div className="grid gap-3.5">
              <CheckRow checked={!!s.is_enabled} disabled={ro} onChange={(val) => set({ is_enabled: val })}>
                Accept voice orders
              </CheckRow>
              <div className="text-caption text-fg-subtle">Needs mobile ordering to be on (Mobile app &amp; branding).</div>
              <Field label="Longest recording" htmlFor="voice-max-seconds" hint="10–300 seconds">
                <div className="relative">
                  <input
                    id="voice-max-seconds"
                    type="number"
                    min={10}
                    max={300}
                    className="input pr-12 tabular-nums"
                    value={s.max_recording_seconds ?? ''}
                    disabled={ro}
                    onChange={(e) => set({ max_recording_seconds: parseInt(e.target.value, 10) })}
                  />
                  <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-caption text-fg-subtle">sec</span>
                </div>
              </Field>
              <Field label="Largest upload" htmlFor="voice-max-mb" hint="1–50 MB">
                <div className="relative">
                  <input
                    id="voice-max-mb"
                    type="number"
                    min={1}
                    max={50}
                    className="input pr-12 tabular-nums"
                    value={Math.round((s.max_upload_bytes || 0) / MB)}
                    disabled={ro}
                    onChange={(e) => set({ max_upload_bytes: parseInt(e.target.value, 10) * MB })}
                  />
                  <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-caption text-fg-subtle">MB</span>
                </div>
              </Field>
            </div>
          </Card>
          <Card title="Transcription" subtitle="Turn recordings into text so the order is quicker to enter" className="self-start">
            <div className="grid gap-3.5">
              <CheckRow checked={!!s.transcription_enabled} disabled={ro} onChange={(val) => set({ transcription_enabled: val })}>
                Transcribe recordings automatically
              </CheckRow>
              <Field label="Transcription service" htmlFor="voice-provider">
                <select
                  id="voice-provider"
                  className="input"
                  value={s.transcription_provider || 'none'}
                  disabled={ro}
                  onChange={(e) => set({ transcription_provider: e.target.value })}
                >
                  <option value="none">None</option>
                  <option value="openai_whisper">OpenAI Whisper</option>
                  <option value="google" disabled>
                    Google (not available yet)
                  </option>
                  <option value="azure" disabled>
                    Azure (not available yet)
                  </option>
                </select>
              </Field>
              <Field
                label={s.transcription_api_key_set ? 'API key (saved)' : 'API key'}
                htmlFor="voice-api-key"
                hint={s.transcription_api_key_set ? 'Leave blank to keep the saved key.' : undefined}
              >
                <input
                  id="voice-api-key"
                  type="password"
                  autoComplete="new-password"
                  className="input font-mono"
                  value={v.apiKey}
                  placeholder={s.transcription_api_key_set ? 'Saved' : 'Paste the API key'}
                  disabled={ro}
                  onChange={(e) => form.update((p) => ({ ...p, apiKey: e.target.value }))}
                />
              </Field>
            </div>
          </Card>
        </div>
      )}
      {v && canEdit && <SettingsFooter form={form} />}
    </div>
  );
}
