// Presets can end on their own: "endsAfterMinutes": 60 or "endsAt": "09:00" (the next time it's
// 9 AM, local time), then switch to "then": a preset name, or "previous" (the default).
export function computeAutoEnd(preset, from = Date.now()) {
  if (!preset) return null;
  let at = null;
  if (preset.endsAfterMinutes) at = from + preset.endsAfterMinutes * 60_000;
  else if (/^\d{1,2}:\d{2}$/.test(preset.endsAt || '')) {
    const [h, m] = preset.endsAt.split(':').map(Number);
    const d = new Date(from); d.setHours(h, m, 0, 0);
    if (d.getTime() <= from) d.setDate(d.getDate() + 1);
    at = d.getTime();
  }
  return at ? { at, then: preset.then || 'previous' } : null;
}
