import { test, expect } from 'vitest';
import { actionsForGuest, actionsForState, guestMatches, kindLabel } from '../src/web/proxmoxGuests.ts';

test('container actions are state-gated', () => {
  expect(actionsForState('running')).toEqual(['shutdown', 'stop', 'reboot', 'deprovision']);
  expect(actionsForState('stopped')).toEqual(['start', 'deprovision']);
  expect(actionsForState('missing')).toEqual(['deprovision']);
  expect(actionsForState('unknown')).toEqual([]);
});

const C = { boxId: 'B1', boxLabel: 'client01', hostId: 'H1', hostName: 'lab', node: 'pve-n02', vmid: 160, state: 'running' };

test('guestMatches: empty or blank term matches everything', () => {
  expect(guestMatches(C, '')).toBe(true);
  expect(guestMatches(C, '   ')).toBe(true);
});

test('guestMatches: label, host name, node, vmid, and state — case-insensitive substrings', () => {
  expect(guestMatches(C, 'CLIENT')).toBe(true);
  expect(guestMatches(C, 'lab')).toBe(true);
  expect(guestMatches(C, 'pve-n02')).toBe(true);
  expect(guestMatches(C, '160')).toBe(true);
  expect(guestMatches(C, 'RUN')).toBe(true);
  expect(guestMatches(C, 'nomatch')).toBe(false);
});

test('guestMatches: falls back to hostId when hostName is null', () => {
  expect(guestMatches({ ...C, hostName: null }, 'h1')).toBe(true);
});

const guest = (over = {}) => ({
  boxId: 'b1', boxLabel: 'vm-01', hostId: 'H1', hostName: 'lab', node: 'pve',
  vmid: 200, kind: 'qemu', containerName: 'vm-01', state: 'running',
  fetchedAt: 0, error: null, activeJob: null, ...over,
});

test('a kind mismatch offers no lifecycle action at all', () => {
  expect(actionsForState('mismatch')).toEqual([]);
});

// F1: a template must offer no lifecycle action regardless of its reported
// state — linking to one and then hitting Deprovision would destroy the
// template every future clone depends on, and Start is meaningless for one.
test('actionsForGuest: a template offers nothing, in any state', () => {
  expect(actionsForGuest({ state: 'stopped', template: true })).toEqual([]);
  expect(actionsForGuest({ state: 'running', template: true })).toEqual([]);
  expect(actionsForGuest({ state: 'missing', template: true })).toEqual([]);
});

test('actionsForGuest: a non-template guest takes the actions of its state, plus readdress when PVE can see it running or stopped', () => {
  expect(actionsForGuest({ state: 'stopped', template: false })).toEqual(['start', 'readdress', 'deprovision']);
  expect(actionsForGuest({ state: 'running', template: false })).toEqual(['shutdown', 'stop', 'reboot', 'readdress', 'deprovision']);
  expect(actionsForGuest({ state: 'missing', template: false })).toEqual(actionsForState('missing'));
  expect(actionsForGuest({ state: 'unknown', template: false })).toEqual([]);
  expect(actionsForGuest({ state: 'mismatch', template: false })).toEqual([]);
});

test('kindLabel uses PVE shorthand', () => {
  expect(kindLabel('lxc')).toBe('CT');
  expect(kindLabel('qemu')).toBe('VM');
});

test('the filter matches the kind label the row displays', () => {
  expect(guestMatches(guest(), 'vm')).toBe(true);
  expect(guestMatches(guest({ kind: 'lxc', boxLabel: 'ct-01' }), 'ct')).toBe(true);
  expect(guestMatches(guest({ kind: 'lxc', boxLabel: 'ct-01' }), 'vm')).toBe(false);
  expect(guestMatches(guest(), '')).toBe(true);
});

test('readdress is offered to a running or stopped guest of either kind, before deprovision, and never to a template, missing or unknown guest', () => {
  expect(actionsForGuest({ state: 'running', template: false, kind: 'lxc' })).toEqual(['shutdown', 'stop', 'reboot', 'readdress', 'deprovision']);
  expect(actionsForGuest({ state: 'stopped', template: false, kind: 'lxc' })).toEqual(['start', 'readdress', 'deprovision']);
  expect(actionsForGuest({ state: 'missing', template: false, kind: 'lxc' })).toEqual(['deprovision']);
  expect(actionsForGuest({ state: 'unknown', template: false, kind: 'lxc' })).toEqual([]);
  expect(actionsForGuest({ state: 'running', template: false, kind: 'qemu' })).toEqual(['shutdown', 'stop', 'reboot', 'readdress', 'deprovision']);
  expect(actionsForGuest({ state: 'stopped', template: false, kind: 'qemu' })).toEqual(['start', 'readdress', 'deprovision']);
  expect(actionsForGuest({ state: 'missing', template: false, kind: 'qemu' })).toEqual(['deprovision']);
  expect(actionsForGuest({ state: 'running', template: true, kind: 'qemu' })).toEqual([]);
  expect(actionsForGuest({ state: 'stopped', template: true, kind: 'lxc' })).toEqual([]);
});
