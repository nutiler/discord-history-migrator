export function countLabel(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

export function phaseLabel(job, hasPlan) {
  if (job.phase === 'idle') return hasPlan ? 'Preview ready' : 'Ready when you are';
  if (job.phase === 'complete') {
    if (job.result?.plan) return 'Preview ready';
    if (job.result?.diagnostic) return 'Inspection complete';
    return 'Transfer verified';
  }
  if (job.phase === 'error') {
    if (/Import finished but verification found/.test(job.error || ''))
      return 'Copied — review needed';
    if (/Stopped between messages/.test(job.error || '')) return 'Paused — progress saved';
    return 'Needs attention';
  }
  return (
    {
      preparing: 'Preparing your preview',
      diagnosing: 'Inspecting existing posts',
      importing: 'Copying and verifying',
    }[job.phase] || job.phase
  );
}

export function progressState(job) {
  if (!['preparing', 'importing'].includes(job.phase)) return null;
  const pattern =
    job.phase === 'preparing'
      ? /Checking message (\d+)\/(\d+)/
      : /(?:^|: )Copied (\d+)\/(\d+) source messages/;
  for (const entry of [...job.logs].reverse()) {
    const match = pattern.exec(entry.message);
    if (!match) continue;
    const current = Number(match[1]),
      total = Number(match[2]);
    return {
      current,
      total,
      label:
        job.phase === 'preparing'
          ? `Checking files · ${current} of ${total} messages`
          : current === total
            ? 'Messages sent · checking copied posts and files'
            : `Copying messages · ${current} of ${total}`,
    };
  }
  return {
    current: null,
    total: 1,
    label:
      job.phase === 'preparing'
        ? 'Reading the export and checking media…'
        : 'Checking destinations and saved progress…',
  };
}

export function verificationSummary(report) {
  return `${report.messages} conversation posts checked · ${report.filesVerified || 0} files verified`;
}
