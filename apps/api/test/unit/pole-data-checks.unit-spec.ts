import { checkPoleData, isCableCountItem, isCatatanItem } from '@ascure/shared-utils';

/**
 * Soft pole data checks (owner ask 2026-11-24), shared by the phone's
 * pre-submit warning and the office Linked Assets table: "no cable data" and
 * "Catatan written but no defect".
 */
describe('pole data checks', () => {
  const SAVR_ITEMS = [
    { key: 'cable_185_nmp', label: 'Cable 185 Nmp' },
    { key: 'cable_95_nmp', label: 'Cable 95 Nmp' },
    { key: 'cable_pvc_9064_4_cable', label: 'Cable Pvc (9064) / 4 Cable' },
    { key: 'bare_7173', label: 'Bare 7173' },
    { key: 'catatan_cable', label: 'CATATAN CABLE' },
    { key: 'catitan', label: 'CATITAN' },
    { key: 'saiz_tiang', label: 'SAIZ TIANG' },
  ];
  const check = (values: Record<string, unknown>, hasDefect = false) =>
    checkPoleData({
      items: SAVR_ITEMS,
      valueOf: (item) => values[item.key ?? ''],
      hasDefect,
    }).map((warning) => warning.code);

  it('recognises cable-count items by key or label, and Catatan exactly', () => {
    expect(isCableCountItem({ label: 'Cable 185 Nmp' })).toBe(true);
    expect(isCableCountItem({ key: 'bare_7122' })).toBe(true);
    expect(isCableCountItem({ label: 'ABC 3x16' })).toBe(true);
    expect(isCableCountItem({ label: 'CATATAN CABLE' })).toBe(false);
    expect(isCableCountItem({ label: 'SAIZ TIANG' })).toBe(false);
    expect(isCatatanItem({ label: 'Catitan' })).toBe(true);
    expect(isCatatanItem({ label: 'CATATAN / REMARK' })).toBe(true);
    expect(isCatatanItem({ label: 'CATATAN CABLE' })).toBe(false);
  });

  it('flags a pole with every cable count blank or zero', () => {
    expect(check({})).toEqual(['NO_CABLE_DATA']);
    expect(check({ cable_185_nmp: '0', cable_95_nmp: 0, bare_7173: '' })).toEqual([
      'NO_CABLE_DATA',
    ]);
  });

  it('passes a pole with any cable count above zero', () => {
    expect(check({ cable_95_nmp: '2' })).toEqual([]);
    expect(check({ cable_pvc_9064_4_cable: 1 })).toEqual([]);
  });

  it('flags Catatan without a defect, not with one', () => {
    const values = { cable_185_nmp: 1, catitan: 'Pokok sentuh pengalir' };
    expect(check(values)).toEqual(['CATATAN_NO_DEFECT']);
    expect(check(values, true)).toEqual([]);
  });

  it('ignores blank, dash and span-marker (P2P / UG) Catatan', () => {
    for (const catitan of ['', '  ', '-', 'P2P', 'p2p', 'UG']) {
      expect(check({ cable_185_nmp: 1, catitan })).toEqual([]);
    }
  });

  it('runs a check only when the template has its items', () => {
    const noCableTemplate = [{ key: 'catitan', label: 'CATITAN' }];
    expect(
      checkPoleData({ items: noCableTemplate, valueOf: () => undefined, hasDefect: false }),
    ).toEqual([]);
    expect(
      checkPoleData({ items: [], valueOf: () => 'x', hasDefect: false }),
    ).toEqual([]);
  });
});
