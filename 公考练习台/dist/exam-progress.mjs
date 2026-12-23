export function chooseDraft(local, saved) {
  if (!saved) return local ?? null;
  const disk = { ...saved, baseRevision: saved.revision };
  // A newer disk revision wins over stale browser state from another tab.
  if (!local || saved.revision > (local.baseRevision ?? 0)) return disk;
  return (local.updatedAt ?? local.startedAt ?? 0) > saved.updatedAt ? local : disk;
}

export function reflectionEnterAction(event) {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return null;
  if (event.repeat || event.ctrlKey || event.altKey || event.metaKey) return 'ignore';
  return event.shiftKey ? 'newline' : 'save';
}
