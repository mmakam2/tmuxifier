// The app-wide settings modal: a tabbed shell (hub-style chrome); each tab is
// a self-contained section module rendering into the content area.
import { el, openModal, syncTabSelection, wireTabStrip } from './dom';
import { registerModal } from './modalRegistry';
import { renderBoxesSection } from './settingsBoxes';
import { renderServicesSection } from './settingsServices';
import { renderNetboxSection } from './settingsNetbox';
import { renderGithubSection, stopGithubWatch } from './settingsGithub';
import { renderProxmoxSection, disposeProxmoxSection } from './settingsProxmox';
import { renderPasskeysSection } from './settingsPasskeys';
import { renderDevicesSection, stopDevicesWatch } from './settingsDevices';
import { renderVoiceSection, stopVoiceWatch } from './settingsVoice';
import { renderNotificationsSection } from './settingsNotifications';
import { renderAppearanceSection } from './settingsAppearance';
import { renderHotkeysSection, stopHotkeyRecording } from './settingsHotkeys';

export type SettingsTab = 'boxes' | 'services' | 'netbox' | 'github' | 'proxmox' | 'passkeys' | 'devices' | 'voice' | 'notifications' | 'appearance' | 'hotkeys';

// `dispose` tears down anything a section leaves running after its content is
// replaced. Sections are otherwise stateless: Voice owns a background job
// watch, and Devices an armed-revoke timeout plus an in-flight DELETE; without
// a seam to stop them, either repainted whichever tab was open when the install
// finished / the revoke settled and kept running after the modal closed.
type Section = {
  label: string;
  render: (content: HTMLElement, close: () => void) => void | Promise<void>;
  dispose?: () => void;
};

const SECTIONS: Record<SettingsTab, Section> = {
  // Object.entries order builds the tab strip, so this is the leftmost tab.
  boxes: { label: 'Boxes', render: (content) => renderBoxesSection(content) },
  services: { label: 'Services', render: async (content) => { await renderServicesSection(content); } },
  netbox: { label: 'NetBox', render: renderNetboxSection },
  github: { label: 'GitHub', render: (content) => renderGithubSection(content), dispose: stopGithubWatch },
  // Its render is async over four reads; dispose keeps a late one from painting over the next tab.
  proxmox: { label: 'Proxmox', render: (content) => renderProxmoxSection(content), dispose: disposeProxmoxSection },
  passkeys: { label: 'Passkeys', render: (content) => renderPasskeysSection(content) },
  devices: { label: 'Devices', render: (content) => renderDevicesSection(content), dispose: stopDevicesWatch },
  // renderVoiceSection resolves with the status it painted (the install-settle
  // loop checks it); the tab shell only cares that it finished.
  voice: { label: 'Voice', render: async (content) => { await renderVoiceSection(content); }, dispose: stopVoiceWatch },
  notifications: { label: 'Notifications', render: (content) => renderNotificationsSection(content) },
  appearance: { label: 'Appearance', render: (content) => renderAppearanceSection(content) },
  // Hotkeys' dispose ends a recording left running, so its capture listener
  // and the switcher/voice suppression never outlive the tab.
  hotkeys: { label: 'Hotkeys', render: (content) => renderHotkeysSection(content), dispose: stopHotkeyRecording },
};

export function openSettingsModal(tab: SettingsTab = 'boxes', onClose?: () => void): void {
  const modal = el('div', { class: 'modal settings-modal' });
  const tabStrip = el('div', { class: 'pve-tabs' });
  const content = el('div', { class: 'pve-content' });

  let current: SettingsTab | null = null;
  const disposeCurrent = () => {
    if (current) SECTIONS[current].dispose?.();
    current = null;
  };

  const { close } = openModal({ modal, onClose: () => { disposeCurrent(); unregister(); onClose?.(); } });
  // Body-mounted: logout/session-expiry teardown closes it via the registry.
  const unregister = registerModal(close);

  function selectTab(t: SettingsTab) {
    // Leaving a tab stops whatever it left running, before the next section
    // paints over its content.
    disposeCurrent();
    current = t;
    syncTabSelection(tabStrip, t);
    void SECTIONS[t].render(content, close);
  }
  for (const [key, s] of Object.entries(SECTIONS) as [SettingsTab, Section][]) {
    tabStrip.append(el('button', { type: 'button', class: 'pve-tab', 'data-tab': key, onclick: () => selectTab(key) }, [s.label]));
  }
  wireTabStrip(tabStrip, content, (k) => selectTab(k as SettingsTab));

  modal.append(
    el('div', { class: 'pve-head' }, [el('h2', {}, ['Settings']), el('button', { type: 'button', class: 'pve-close', title: 'Close', 'aria-label': 'Close settings', onclick: close }, ['✕'])]),
    tabStrip, content,
  );
  selectTab(tab);
}
