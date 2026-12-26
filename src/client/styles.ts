export const S = {
  row: { display: 'flex', alignItems: 'center', flexWrap: 'wrap' as const, gap: 8 },
  muted: { fontSize: 11.5, opacity: 0.68 },
  truncate: { minWidth: 0, whiteSpace: 'nowrap' as const, overflow: 'hidden', textOverflow: 'ellipsis' },
  alert: { padding: '8px 12px', border: '1px solid rgba(248,81,73,0.35)', borderRadius: 8, fontSize: 12, color: '#e5484d', overflowWrap: 'anywhere' as const },
  // Margins are tuned against the page container's 8px flex gap: the gap alone
  // sits below each heading, the margin only adds separation above it.
  section: { margin: '8px 0 -2px', fontSize: 13, fontWeight: 600 as const, opacity: 0.9 },
  // Small muted group label, matching the host's Agent-preset page (内置 / 自定义).
  group: { margin: '4px 0 -3px', fontSize: 12, opacity: 0.55 },
  // Card with a title + description header above its fields.
  block: { border: '1px solid rgba(128,128,128,0.22)', borderRadius: 10, padding: '11px 14px 13px', display: 'flex', flexDirection: 'column' as const, gap: 10 },
  blockGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: '12px 14px', alignItems: 'end' as const },
  settingTitle: { fontWeight: 600 as const, fontSize: 13 },
  settingDesc: { fontSize: 11.5, opacity: 0.6, marginTop: 2, lineHeight: 1.5 },
  card: { border: '1px solid rgba(128,128,128,0.22)', borderRadius: 8, padding: '10px 14px', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' as const },
  grid: {
    border: '1px solid rgba(128,128,128,0.22)', borderRadius: 8, padding: '12px 14px',
    display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '12px 14px', alignItems: 'end' as const,
  },
  btn: { padding: '4px 12px', borderRadius: 6, border: '1px solid rgba(128,128,128,0.35)', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 12.5 },
  chip: (on: boolean) => ({ fontSize: 11.5, padding: '1px 8px', borderRadius: 99, border: '1px solid', borderColor: on ? 'rgba(63,185,80,0.5)' : 'rgba(128,128,128,0.35)', color: on ? '#3fb950' : 'inherit', opacity: on ? 1 : 0.55 }),
  field: { display: 'flex', flexDirection: 'column' as const, gap: 3 },
  fieldLabel: { fontSize: 11, opacity: 0.6 },
  input: { padding: '3px 8px', borderRadius: 5, border: '1px solid rgba(128,128,128,0.35)', background: 'transparent', color: 'inherit', fontSize: 12.5 },
  cell: { padding: '5px 10px 5px 0', borderBottom: '1px solid rgba(128,128,128,0.16)', textAlign: 'left' as const, verticalAlign: 'top' as const },
  tight: {
    padding: '5px 8px 5px 0', borderBottom: '1px solid rgba(128,128,128,0.16)', textAlign: 'left' as const,
    verticalAlign: 'top' as const, whiteSpace: 'nowrap' as const, overflow: 'hidden', textOverflow: 'ellipsis',
  },
  mono: { fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12, fontVariantNumeric: 'tabular-nums' as const },
  // History summary: four compact tiles on one row; auto-fit is avoided on
  // purpose because two rows of oversized cards pushed the table off-screen.
  statGrid: { display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 118px))', gap: 6, padding: 0, minWidth: 0 },
  stat: { display: 'flex', flexDirection: 'column' as const, gap: 1, border: '1px solid rgba(128,128,128,0.20)', borderRadius: 8, padding: '5px 9px', minWidth: 0, overflow: 'hidden' },
  statLabel: { fontSize: 10.5, opacity: 0.55, whiteSpace: 'nowrap' as const, overflow: 'hidden', textOverflow: 'ellipsis' },
  statValue: { fontSize: 15, fontWeight: 600 as const, fontVariantNumeric: 'tabular-nums' as const, whiteSpace: 'nowrap' as const },
  emptyBox: { border: '1px dashed rgba(128,128,128,0.35)', borderRadius: 10, padding: '20px 14px', textAlign: 'center' as const, fontSize: 12, minWidth: 0 },
  emptyTitle: { fontSize: 12.5, fontWeight: 500 as const, opacity: 0.95, marginBottom: 3 },
  emptyHint: { opacity: 0.65 },
};
