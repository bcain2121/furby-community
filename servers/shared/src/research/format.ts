import type { ResearchJobRow } from './jobs.js';

export function formatResearchNotification(job: ResearchJobRow) {
  const identity = [`Topic: ${job.query}`, `Job: ${job.id.slice(0, 8)}`];
  if (job.status === 'succeeded') {
    return [
      '🔎 **By the way—your deep research is finished.**',
      '',
      ...identity,
      '',
      job.summary_text || 'The research workflow completed successfully.',
      '',
      job.dossier_path || job.report_path || job.bibliography_path
        ? 'The full report, source bibliography, and working dossier are saved privately. Ask me if you want the complete report sent to you.'
        : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
  if (job.status === 'timed_out') {
    return [
      '⏱️ **Your deep research timed out at its safety deadline.**',
      '',
      ...identity,
      '',
      job.error_text || 'The bounded research deadline expired.',
      'Any partial dossier files created before the deadline were retained.',
    ].join('\n');
  }
  if (job.status === 'cancelled') {
    return [
      '🛑 **Deep research cancelled.**',
      '',
      ...identity,
      '',
      job.error_text || 'The research job was cancelled.',
    ].join('\n');
  }
  return [
    '❌ **Deep research failed.**',
    '',
    ...identity,
    '',
    job.error_text || 'The research job failed without an error message.',
  ].join('\n');
}
