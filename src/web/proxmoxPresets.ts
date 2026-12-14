// The Proxmox hub's Presets tab: the master list (one row per preset, tagged CT or VM)
// and the preset form, which creates and edits both kinds. A new preset picks its kind
// with the Type radios; a saved preset's kind is fixed. The container form is the one
// this tab always had; the VM form clones a template VM, shows the template's
// migration notes under it, and saves only once that template's facts are in and no
// note refuses it. Both share the Network group (createNetworkGroup) and the
// Save/Delete keys (formActions). What decides anything from data lives in the pure
// proxmoxPresetView.ts; this file only paints it, and every string from the server
// lands as text, never as HTML.
import {
  pve, type PveHost, type PveLxcPreset, type PveMount, type PvePreset, type PvePresetNet,
  type PveQemuPreset, type PveVmTemplate, type PveVmTemplateFacts, type StorageGroups,
} from './proxmox';
import { el, err, field, group, input, makeRadio, openModal } from './dom';
import { registerModal } from './modalRegistry';
import { nbx } from './netbox';
import {
  buildVmPresetSpec, presetKindTag, storageSharedOf, templateDiskHint, vmFactsMismatch,
  vmPresetNotes, vmSaveBlocked, vmScopeNode, vmTemplateOf, vmTemplateOptions, type SavedTemplate,
} from './proxmoxPresetView';

export type PresetsDeps = { openSettingsModal: (tab: 'proxmox') => void };

type Kind = PvePreset['kind'];

// The auto-static option stays when NetBox is configured or when it is
// already the current value (removing a selected option would silently
// rewrite the preset's saved mode on the next save).
export function allowAutoStatic(netboxConfigured: boolean, currentMode: string) {
  return netboxConfigured || currentMode === 'auto-static';
}

type Option = { value: string; label?: string };

function replaceSelectOptions(
  select: HTMLSelectElement,
  options: Option[],
  savedValue: string | null = null,
) {
  const rows = [...options];
  if (savedValue && !rows.some((option) => option.value === savedValue)) {
    rows.unshift({ value: savedValue, label: `${savedValue} (saved)` });
  }
  select.replaceChildren(...rows.map((option) =>
    el('option', { value: option.value }, [option.label ?? option.value])));
  if (savedValue) select.value = savedValue;
}

// After a reload of a select's options, keep what the operator had chosen when the
// new list still offers it.
function keepChoice(select: HTMLSelectElement, previous: string) {
  if ([...select.options].some((option) => option.value === previous)) select.value = previous;
}

// A one-line hint that takes no room in its group while it has nothing to say.
function setLine(line: HTMLElement, text: string) {
  line.textContent = text;
  line.hidden = !text;
}

const EMPTY_STORAGE: StorageGroups = { rootdir: [], vztmpl: [], images: [] };

function templateStorage(template: string) {
  const separator = template.indexOf(':');
  return separator > 0 ? template.slice(0, separator) : '';
}

function openAddDiskModal(opts: { id: string; storages: string[]; onAdd: (mount: PveMount) => void }) {
  const modal = el('div', { class: 'modal pve-disk-modal' });
  // openModal also gives this dialog Escape-to-close, which its hand-rolled
  // scaffold had drifted away from.
  const { close } = openModal({ modal, onClose: () => unregister() });
  const unregister = registerModal(close);

  const storage = el('select', {}, opts.storages.map((name) =>
    el('option', { value: name }, [name]))) as HTMLSelectElement;
  const size = input('8', { type: 'number', min: '1' });
  const path = input('', { placeholder: '/data' });
  const backup = el('input', { type: 'checkbox' }) as HTMLInputElement;
  const box = el('div', {});
  const add = el('button', {
    type: 'submit', class: 'pve-primary', onclick: (event: Event) => {
      event.preventDefault();
      box.querySelector('.pve-err')?.remove();
      const mountPath = path.value.trim();
      if (!storage.value) { box.append(err('Pick a storage for the disk.')); return; }
      if (!mountPath.startsWith('/')) { box.append(err('Path must be absolute, e.g. /data.')); return; }
      opts.onAdd({
        id: opts.id, storage: storage.value, sizeGiB: Number(size.value) || 1,
        path: mountPath, backup: backup.checked,
      });
      close();
    },
  }, ['Add disk']);
  const cancel = el('button', { type: 'button', class: 'pve-btn', onclick: close }, ['Cancel']);

  box.append(
    el('h3', {}, ['Add disk']),
    field('Storage', storage), field('Disk size (GiB)', size), field('Path', path),
    el('label', { class: 'check-field' }, [backup, el('span', {}, ['Include in backups'])]),
    el('div', { class: 'modal-actions' }, [cancel, add]),
  );
  modal.append(box);
}

// The Network group, one implementation for both kinds. The bridge select's options
// belong to a node, so the form that owns the group fills them.
function createNetworkGroup(saved: PvePresetNet | null) {
  const bridge = el('select', {}) as HTMLSelectElement;
  const ipMode = el('select', {}, [
    el('option', { value: 'dhcp' }, ['dhcp']), el('option', { value: 'static' }, ['static']),
    el('option', { value: 'auto-static' }, ['auto-static (NetBox)']),
  ]) as HTMLSelectElement;
  ipMode.value = saved?.ipMode ?? 'dhcp';
  const cidr = input(saved?.cidr ?? '', { placeholder: '192.168.1.50/24' });
  const gateway = input(saved?.gateway ?? '', { placeholder: '192.168.1.1' });
  const vlan = input(saved?.vlan == null ? '' : String(saved.vlan), {
    placeholder: 'vlan (optional)', type: 'number',
  });
  const cidrField = field('CIDR', cidr);
  const gatewayField = field('Gateway', gateway);
  const cidrGateway = el('div', { class: 'pve-grid' }, [cidrField, gatewayField]);
  const autoHint = el('div', { class: 'pve-sub' });
  let netboxConfigured = true;
  const syncNetwork = () => {
    const mode = ipMode.value;
    // auto-static needs neither field: the IP is allocated from NetBox and
    // the gateway is inferred (the prefix's first usable IP).
    cidrGateway.style.display = mode === 'static' ? '' : 'none';
    vlan.placeholder = mode === 'auto-static' ? 'vlan (required)' : 'vlan (optional)';
    autoHint.textContent = mode === 'auto-static'
      ? `IP + gateway auto-derived from the NetBox prefix for VLAN ${vlan.value || 'N'}.${netboxConfigured ? '' : ' — configure NetBox in Settings first'}`
      : '';
  };
  ipMode.addEventListener('change', syncNetwork);
  vlan.addEventListener('input', syncNetwork);
  void nbx.get().then(({ settings }) => {
    netboxConfigured = !!settings;
    // Gate fails open on fetch errors (option kept): the server guard in
    // createProvision is the real gate; hiding on a blip would mask a
    // configured capability.
    if (!allowAutoStatic(netboxConfigured, ipMode.value)) {
      ipMode.querySelector('option[value="auto-static"]')?.remove();
    }
    syncNetwork();
  }).catch(() => {});
  syncNetwork();

  return {
    element: group('Network', field('Bridge', bridge), field('IP mode', ipMode),
      cidrGateway, autoHint, field('VLAN', vlan)),
    bridge,
    ipMode,
    values: (): PvePresetNet => ({
      bridge: bridge.value, vlan: vlan.value ? Number(vlan.value) : null,
      ipMode: ipMode.value as PvePresetNet['ipMode'], cidr: cidr.value.trim() || null,
      gateway: gateway.value.trim() || null,
    }),
  };
}

// The form's Delete and Create/Save keys. `setBlocked` is how a form refuses Save
// while one of its notes blocks it; a save in flight keeps the key disabled as well.
type FormActions = { element: HTMLElement; setBlocked: (blocked: boolean) => void };
type ActionsFor = (buildSpec: () => unknown) => FormActions;

type BodyOpts<P> = { editing: P | null; name: HTMLInputElement; hosts: PveHost[]; actions: ActionsFor };
type Body = { nodes: HTMLElement[]; load: () => Promise<void> };

function containerBody({ editing, name, hosts, actions }: BodyOpts<PveLxcPreset>): Body {
  name.placeholder = 'debian-dev';
  const host = el('select', {}) as HTMLSelectElement;
  replaceSelectOptions(host, hosts.map((item) => ({ value: item.id, label: item.name })), editing?.hostId ?? null);
  const node = el('select', {}) as HTMLSelectElement;
  const template = el('select', {}) as HTMLSelectElement;
  const templateStore = el('select', {}) as HTMLSelectElement;
  const storage = el('select', {}) as HTMLSelectElement;
  const disk = input(String(editing?.diskGiB ?? 8), { type: 'number', min: '1' });
  const cores = input(String(editing?.cores ?? 2), { type: 'number', min: '1' });
  const memory = input(String(editing?.memoryMiB ?? 2048), { type: 'number', min: '16' });
  const swap = input(String(editing?.swapMiB ?? 512), { type: 'number', min: '0' });
  const net = createNetworkGroup(editing?.net ?? null);

  const mounts = (editing?.mounts ?? []).map((mount) => ({ ...mount }));
  const mountsList = el('div', { class: 'pve-list' });
  let rootdirStorages: string[] = [];

  function renderMounts() {
    mountsList.replaceChildren(...mounts.map((mount, index) =>
      el('div', { class: 'pve-row' }, [
        el('div', {}, [
          el('strong', {}, [mount.id]),
          el('span', { class: 'pve-sub' }, [
            ` ${mount.storage}:${mount.sizeGiB} → ${mount.path}${mount.backup ? ' · backup' : ''}`,
          ]),
        ]),
        el('button', {
          type: 'button', class: 'danger', onclick: () => {
            mounts.splice(index, 1);
            renderMounts();
          },
        }, ['Remove']),
      ])));
  }

  const addDisk = el('button', {
    type: 'button', class: 'pve-btn', onclick: () => {
      const used = new Set(mounts.map((mount) => mount.id));
      let number = 0;
      while (used.has(`mp${number}`)) number += 1;
      openAddDiskModal({
        id: `mp${number}`, storages: rootdirStorages,
        onAdd: (mount) => { mounts.push(mount); renderMounts(); },
      });
    },
  }, ['+ Add disk']);

  async function loadTemplates(saved: PveLxcPreset | null) {
    const storageName = templateStore.value;
    if (!node.value || !storageName) {
      replaceSelectOptions(template, [], saved?.template ?? null);
      return;
    }
    const templates = await pve.templates(host.value, node.value, storageName).catch(() => []);
    replaceSelectOptions(
      template,
      templates.map((item) => ({
        value: item.volid, label: item.volid.split('/').pop() || item.volid,
      })),
      saved?.template ?? null,
    );
  }

  async function loadNodeScoped(saved: PveLxcPreset | null) {
    if (!node.value) {
      rootdirStorages = [];
      replaceSelectOptions(storage, [], saved?.storage ?? null);
      replaceSelectOptions(net.bridge, [], saved?.net.bridge ?? null);
      replaceSelectOptions(templateStore, [], saved ? templateStorage(saved.template) : null);
      await loadTemplates(saved);
      return;
    }
    const [groups, bridges] = await Promise.all([
      pve.storage(host.value, node.value).catch(() => EMPTY_STORAGE),
      pve.bridges(host.value, node.value).catch(() => []),
    ]);
    rootdirStorages = groups.rootdir.map((item) => item.storage);
    replaceSelectOptions(
      storage, groups.rootdir.map((item) => ({ value: item.storage })), saved?.storage ?? null,
    );
    replaceSelectOptions(
      net.bridge, bridges.map((item) => ({ value: item.iface })), saved?.net.bridge ?? null,
    );
    replaceSelectOptions(
      templateStore,
      groups.vztmpl.map((item) => ({ value: item.storage })),
      saved ? templateStorage(saved.template) : null,
    );
    await loadTemplates(saved);
  }

  async function loadNodes(saved: PveLxcPreset | null) {
    node.replaceChildren(el('option', {}, ['Loading...']));
    const nodes = await pve.nodes(host.value).catch(() => []);
    replaceSelectOptions(
      node, nodes.map((item) => ({ value: item.node })), saved?.node ?? null,
    );
    await loadNodeScoped(saved);
  }

  host.addEventListener('change', () => void loadNodes(null));
  node.addEventListener('change', () => void loadNodeScoped(null));
  templateStore.addEventListener('change', () => void loadTemplates(null));

  // A container spec sends no `kind`: the server reads its absence as a container.
  const buildSpec = () => ({
    name: name.value.trim(), hostId: host.value, node: node.value || null,
    template: template.value, storage: storage.value, diskGiB: Number(disk.value),
    cores: Number(cores.value), memoryMiB: Number(memory.value), swapMiB: Number(swap.value),
    unprivileged: editing?.unprivileged ?? true,
    features: editing?.features ?? { nesting: true },
    net: net.values(),
    dns: editing?.dns ?? { nameserver: null, searchdomain: null },
    onboot: editing?.onboot ?? false,
    startAfterCreate: editing?.startAfterCreate ?? true,
    mounts,
    boxDefaults: editing?.boxDefaults ?? { user: 'root', sessionName: 'web', tags: [] },
  });

  renderMounts();
  return {
    nodes: [
      group('Identity', field('Preset Name', name), field('Host', host), field('Node', node)),
      group('Template', field('Template storage', templateStore), field('Template', template)),
      group('Disk', el('div', { class: 'pve-grid' }, [
        field('Storage (rootfs)', storage), field('Disk GiB', disk),
      ])),
      group('Additional disks', mountsList, addDisk),
      group('Resources', el('div', { class: 'pve-grid-3' }, [
        field('Cores', cores), field('Memory MiB', memory), field('Swap MiB', swap),
      ])),
      net.element,
      actions(buildSpec).element,
    ],
    load: () => loadNodes(editing),
  };
}

const NO_TEMPLATES = 'No template VMs on this host. See "Preparing a VM template" in the Proxmox guide.';

function vmBody({ editing, name, hosts, actions }: BodyOpts<PveQemuPreset>): Body {
  name.placeholder = 'ubuntu-vm';
  const host = el('select', {}) as HTMLSelectElement;
  replaceSelectOptions(host, hosts.map((item) => ({ value: item.id, label: item.name })), editing?.hostId ?? null);
  // '' = "same as template": the clone stays on whichever node holds the template.
  const node = el('select', {}) as HTMLSelectElement;
  const template = el('select', {}) as HTMLSelectElement;
  const templateLine = el('div', { class: 'pve-sub' });
  const factsLine = el('div', { class: 'pve-sub warn' });
  const notesList = el('ul', { class: 'pve-notes', 'aria-live': 'polite' });
  // '' = the template's own storage.
  const storage = el('select', {}) as HTMLSelectElement;
  const disk = input(String(editing?.diskGiB ?? 20), { type: 'number', min: '1' });
  const diskLine = el('div', { class: 'pve-sub' });
  const cores = input(String(editing?.cores ?? 2), { type: 'number', min: '1' });
  const memory = input(String(editing?.memoryMiB ?? 2048), { type: 'number', min: '16' });
  const net = createNetworkGroup(editing?.net ?? null);
  // Add to HA: off for a new preset and for one saved before the field existed.
  const ha = el('input', { type: 'checkbox' }) as HTMLInputElement;
  ha.checked = editing?.ha === true;
  setLine(templateLine, '');
  setLine(factsLine, '');
  setLine(diskLine, '');

  // The saved template counts only on the host it was saved for.
  let saved: SavedTemplate | null = editing ? { vmid: editing.templateVmid, name: editing.templateName } : null;
  let templates: PveVmTemplate[] = [];
  let facts: PveVmTemplateFacts | null = null;
  // True while the chosen template's facts are being read; Save waits for them.
  let factsPending = false;
  let images: StorageGroups['images'] = [];
  const current = () => vmTemplateOf(templates, saved, template.value);

  const buildSpec = () => {
    const chosen = current();
    return buildVmPresetSpec({
      name: name.value, hostId: host.value, node: node.value,
      templateVmid: chosen?.vmid ?? 0, templateName: chosen?.name ?? '',
      storage: storage.value, diskGiB: Number(disk.value),
      cores: Number(cores.value), memoryMiB: Number(memory.value),
      net: net.values(), ha: ha.checked, editing,
    });
  };
  const formActions = actions(buildSpec);

  function syncNotes() {
    const notes = vmPresetNotes({
      facts, targetNode: node.value || null, storageShared: storageSharedOf(images, storage.value),
      ipMode: net.ipMode.value, diskGiB: Number(disk.value), ha: ha.checked,
    });
    notesList.replaceChildren(...notes.map((note) =>
      el('li', note.blocks ? { class: 'blocks' } : {}, [note.text])));
    setLine(diskLine, templateDiskHint(facts));
    formActions.setBlocked(vmSaveBlocked({ selected: !!current(), factsPending, facts, notes }));
  }

  // Facts are read per template, generation-guarded: an answer for a template that is
  // no longer selected (or a host no longer chosen) never paints.
  let factsGen = 0;
  async function loadFacts() {
    const gen = ++factsGen;
    facts = null;
    const chosen = current();
    factsPending = !!chosen;
    setLine(factsLine, '');
    syncNotes();
    if (!chosen) return;
    try {
      const read = await pve.vmTemplateFacts(host.value, chosen.vmid);
      if (gen !== factsGen) return;
      const mismatch = vmFactsMismatch(chosen, read);
      if (mismatch) setLine(factsLine, mismatch);
      else facts = read;
    } catch (error) {
      if (gen !== factsGen) return;
      setLine(factsLine, `Could not read this template: ${(error as Error).message}`);
    }
    factsPending = false;
    syncNotes();
    // A saved template the list no longer names learns its node only from its facts.
    await syncScope();
  }

  // Storages and bridges come from the target node, or from the template's node when the
  // target is "same as template". Reloaded only when that node (or the host) changes,
  // or when the last read for it failed (a failure is not kept as an empty answer).
  let scopeKey: string | null = null;
  let scopeGen = 0;
  let restoreSaved = !!editing;
  async function syncScope() {
    const scope = vmScopeNode(node.value, current()?.node ?? facts?.node ?? null);
    const key = `${host.value}\n${scope ?? ''}`;
    if (key === scopeKey) return;
    scopeKey = key;
    const gen = ++scopeGen;
    let failed = false;
    const [groups, bridges]: [StorageGroups, { iface: string }[]] = scope
      ? await Promise.all([
        pve.storage(host.value, scope).catch(() => { failed = true; return EMPTY_STORAGE; }),
        pve.bridges(host.value, scope).catch(() => { failed = true; return []; }),
      ])
      : [EMPTY_STORAGE, []];
    if (gen !== scopeGen) return;
    if (failed) scopeKey = null;
    images = groups.images;
    const keep = restoreSaved ? editing : null;
    restoreSaved = false;
    const previousStorage = storage.value;
    const previousBridge = net.bridge.value;
    replaceSelectOptions(
      storage,
      [{ value: '', label: 'same as template' }, ...images.map((item) => ({ value: item.storage }))],
      keep?.storage ?? null,
    );
    replaceSelectOptions(net.bridge, bridges.map((item) => ({ value: item.iface })), keep?.net.bridge ?? null);
    if (!keep) {
      keepChoice(storage, previousStorage);
      keepChoice(net.bridge, previousBridge);
    }
    syncNotes();
  }

  let hostGen = 0;
  async function loadHost(keep: PveQemuPreset | null) {
    const gen = ++hostGen;
    // A preset's saved template, storage and bridge count only on its own host.
    if (!keep) { saved = null; restoreSaved = false; }
    // Whatever is still in flight for the previous host must not paint over this one.
    factsGen += 1;
    facts = null;
    factsPending = false;
    scopeGen += 1;
    scopeKey = null;
    node.replaceChildren(el('option', { value: '' }, ['Loading...']));
    template.replaceChildren(el('option', { value: '' }, ['Loading...']));
    syncNotes(); // no template is chosen while the lists load: Save waits
    const [nodes, listed] = await Promise.all([
      pve.nodes(host.value).catch(() => []),
      pve.vmTemplates(host.value).then(
        (list) => ({ list, error: null }),
        (error: Error) => ({ list: [] as PveVmTemplate[], error: error.message }),
      ),
    ]);
    if (gen !== hostGen) return;
    replaceSelectOptions(
      node,
      [{ value: '', label: 'same as template' }, ...nodes.map((item) => ({ value: item.node }))],
      keep?.node ?? null,
    );
    templates = listed.list;
    const choice = vmTemplateOptions(templates, saved);
    replaceSelectOptions(template, choice.options, choice.selected);
    setLine(templateLine, listed.error
      ? `Could not list template VMs: ${listed.error}`
      : templates.length ? '' : NO_TEMPLATES);
    templateLine.classList.toggle('warn', !!listed.error);
    await Promise.all([loadFacts(), syncScope()]);
  }

  host.addEventListener('change', () => void loadHost(null));
  node.addEventListener('change', () => { syncNotes(); void syncScope(); });
  template.addEventListener('change', () => { void loadFacts(); void syncScope(); });
  storage.addEventListener('change', syncNotes);
  net.ipMode.addEventListener('change', syncNotes);
  disk.addEventListener('input', syncNotes);
  ha.addEventListener('change', syncNotes);

  return {
    nodes: [
      group('Identity', field('Preset Name', name), field('Host', host), field('Target node', node)),
      group('Template', field('Template VM', template), templateLine, factsLine, notesList),
      group('Disk', el('div', { class: 'pve-grid' }, [
        field('Storage', storage), field('Disk GiB', disk),
      ]), diskLine),
      group('Resources', el('div', { class: 'pve-grid' }, [
        field('Cores', cores), field('Memory MiB', memory),
      ])),
      group('High availability',
        el('label', { class: 'check-field' }, [ha, el('span', {}, ['Add to HA'])]),
        el('div', { class: 'pve-sub' }, ["Restarted on another node if its node fails. Live-migrated off a node that is shut down, when the cluster's HA shutdown policy is migrate."])),
      net.element,
      formActions.element,
    ],
    load: () => loadHost(editing),
  };
}

export async function renderPresetsTab(content: HTMLElement, deps: PresetsDeps): Promise<void> {
  const [initialPresets, hosts] = await Promise.all([
    pve.presets().catch(() => [] as PvePreset[]),
    pve.hosts().catch(() => [] as PveHost[]),
  ]);
  let presets = initialPresets;
  let selected: PvePreset | null = null;
  // The Type radios' choice for a new preset; "+ New preset" starts on Container.
  let newKind: Kind = 'lxc';

  const master = el('div', { class: 'pve-preset-master' });
  const detail = el('div', { class: 'pve-preset-detail' });
  const layout = el('div', { class: 'pve-presets-layout' }, [master, detail]);
  content.replaceChildren(layout);

  function selectPreset(preset: PvePreset | null) {
    selected = preset;
    newKind = 'lxc';
    renderMaster();
    void renderDetail();
  }

  function renderMaster() {
    const list = el('div', { class: 'pve-preset-master-list' }, presets.map((preset) =>
      el('button', {
        type: 'button',
        class: `pve-preset-master-row${selected?.id === preset.id ? ' active' : ''}`,
        onclick: () => selectPreset(preset),
      }, [
        el('span', { class: 'pve-preset-master-name' }, [preset.name]),
        el('span', { class: 'pve-kind-tag' }, [presetKindTag(preset)]),
      ])));
    const create = el('button', {
      type: 'button',
      class: `pve-btn pve-preset-new${selected === null ? ' active' : ''}`,
      onclick: () => selectPreset(null),
    }, ['+ New preset']);
    master.replaceChildren(create, list);
  }

  function formActions(box: HTMLElement, editing: PvePreset | null, buildSpec: () => unknown): FormActions {
    let busy = false;
    let blocked = false;
    const submit = el('button', { type: 'submit', class: 'pve-primary' }, [editing ? 'Save' : 'Create']);
    const sync = () => { submit.disabled = busy || blocked; };
    submit.addEventListener('click', async (event) => {
      event.preventDefault();
      box.querySelector('.pve-err')?.remove();
      busy = true;
      sync();
      try {
        const preset = editing
          ? await pve.updatePreset(editing.id, buildSpec())
          : await pve.addPreset(buildSpec());
        presets = editing
          ? presets.map((item) => item.id === preset.id ? preset : item)
          : [...presets, preset];
        selected = preset;
        renderMaster();
        await renderDetail();
      } catch (error) {
        box.append(err((error as Error).message));
        busy = false;
        sync();
      }
    });

    const actions: HTMLElement[] = [];
    if (editing) {
      const remove = el('button', { type: 'button', class: 'pve-btn danger' }, ['Delete']);
      remove.addEventListener('click', async () => {
        if (!confirm(`Remove preset ${editing.name}?`)) return;
        box.querySelector('.pve-err')?.remove();
        remove.disabled = true;
        try {
          await pve.removePreset(editing.id);
          presets = presets.filter((preset) => preset.id !== editing.id);
          selected = null;
          renderMaster();
          await renderDetail();
        } catch (error) {
          box.append(err((error as Error).message));
          remove.disabled = false;
        }
      });
      actions.push(remove);
    }
    actions.push(submit);
    return {
      element: el('div', { class: 'modal-actions pve-preset-actions' }, actions),
      setBlocked: (value) => { blocked = value; sync(); },
    };
  }

  async function renderDetail() {
    if (!hosts.length) {
      detail.replaceChildren(
        el('div', { class: 'pve-sub' }, [
          'Add a Proxmox host in Settings → Proxmox before creating a preset.',
        ]),
        el('div', {}, [el('button', {
          type: 'button', class: 'pve-btn',
          onclick: () => deps.openSettingsModal('proxmox'),
        }, ['Open Settings'])]),
      );
      return;
    }

    const editing = selected;
    const box = el('div', { class: 'pve-preset-form' });
    const body = el('div', { class: 'pve-preset-body' });
    // One name input for the form: it survives a Type switch, the rest is rebuilt.
    const name = input(editing?.name ?? '');
    const actions: ActionsFor = (buildSpec) => formActions(box, editing, buildSpec);

    async function renderBody(kind: Kind) {
      box.querySelector('.pve-err')?.remove();
      const built = kind === 'qemu'
        ? vmBody({ editing: editing?.kind === 'qemu' ? editing : null, name, hosts, actions })
        : containerBody({ editing: editing && editing.kind !== 'qemu' ? editing : null, name, hosts, actions });
      body.replaceChildren(...built.nodes);
      await built.load();
    }

    const head = el('div', { class: 'pve-preset-head' }, [el('h3', {}, [
      !editing ? 'Create a preset' : editing.kind === 'qemu' ? 'Edit VM preset' : 'Edit container preset',
    ])]);
    if (!editing) {
      const radios = [
        makeRadio('pve-preset-kind', 'lxc', 'Container', newKind === 'lxc'),
        makeRadio('pve-preset-kind', 'qemu', 'VM', newKind === 'qemu'),
      ];
      for (const radio of radios) {
        radio.input.addEventListener('change', () => {
          if (!radio.input.checked) return;
          newKind = radio.input.value === 'qemu' ? 'qemu' : 'lxc';
          void renderBody(newKind);
        });
      }
      head.append(el('div', { class: 'pve-kind-choice', role: 'radiogroup', 'aria-label': 'Type' }, [
        el('span', { class: 'pve-eyebrow' }, ['Type']), ...radios.map((radio) => radio.wrap),
      ]));
    }

    box.append(head, body);
    detail.replaceChildren(box);
    await renderBody(editing ? (editing.kind === 'qemu' ? 'qemu' : 'lxc') : newKind);
  }

  renderMaster();
  await renderDetail();
}
