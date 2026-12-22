import fs from 'node:fs';
import path from 'node:path';

export interface ResearchBriefingMaterialInput {
  rawSummaryText?: string | null;
  dossierPath?: string | null;
  summaryPath?: string | null;
  reportPath?: string | null;
}
function inside(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}
function bounded(text: string, limit: number) {
  const suffix = '\n[Section truncated.]';
  if (text.length <= limit) return text;
  if (limit <= suffix.length) return text.slice(0, Math.max(0, limit));
  return `${text.slice(0, limit - suffix.length)}${suffix}`;
}
function readPrivate(root: string, candidate: string | undefined | null, limit: number) {
  if (!candidate || !inside(root, path.resolve(candidate))) return '';
  let fd: number | undefined;
  try {
    if (!inside(fs.realpathSync(root), fs.realpathSync(candidate))) return '';
    fd = fs.openSync(candidate, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return '';
    const bytes = Buffer.alloc(Math.min(stat.size, limit * 4));
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    return bounded(bytes.subarray(0, count).toString('utf8'), limit);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
/** Every evidence class receives a budget, so a verbose report cannot hide the artifacts. */
export function loadResearchBriefingMaterial(
  input: ResearchBriefingMaterialInput,
  maxChars = 120_000,
) {
  const limit = Math.max(1_000, Math.min(500_000, maxChars));
  const root = input.dossierPath ? path.resolve(input.dossierPath) : undefined;
  const sections: string[] = [];
  const add = (title: string, text: string, budget: number) => {
    if (text.trim()) sections.push(bounded(`## ${title}\n${text.trim()}`, budget));
  };
  add('Raw worker completion', input.rawSummaryText ?? '', Math.floor(limit * 0.05));
  if (!root) return sections.join('\n\n');
  const files: [string, string | undefined | null, number][] = [
    ['Research summary', input.summaryPath ?? path.join(root, 'reports', '90-summary.md'), 0.1],
    ['Final report', input.reportPath ?? path.join(root, 'reports', '99-final-report.md'), 0.2],
    ['Strict verified findings', path.join(root, 'findings', 'verified-findings.md'), 0.1],
    [
      'Provisional findings — NOT independently verified',
      path.join(root, 'findings', 'provisional-findings.md'),
      0.1,
    ],
    ['Gaps and limitations', path.join(root, 'findings', 'gaps.md'), 0.05],
    ['Source bibliography', path.join(root, 'reports', 'bibliography.md'), 0.1],
  ];
  for (const [title, file, share] of files) {
    const budget = Math.floor(limit * share) - 4;
    add(title, readPrivate(root, file, budget), budget);
  }
  try {
    const directory = path.join(root, 'artifacts');
    if (!inside(fs.realpathSync(root), fs.realpathSync(directory))) return sections.join('\n\n');
    const names = fs
      .readdirSync(directory)
      .filter((name) => name.endsWith('.md'))
      .sort()
      .slice(0, 64);
    const perFile = Math.floor((limit * 0.3 - 100) / Math.max(1, names.length));
    const artifacts = names
      .map((name) =>
        bounded(`### ${name}\n${readPrivate(root, path.join(directory, name), perFile)}`, perFile),
      )
      .join('\n\n');
    add(
      'Task artifacts — retain attribution and verification limitations',
      artifacts,
      Math.floor(limit * 0.3) - 4,
    );
  } catch {
    /* report-only dossiers are supported */
  }
  return bounded(sections.join('\n\n'), limit);
}

export function researchCitationIssues(answer: string, material: string) {
  const urls = (text: string) =>
    new Set(
      (text.match(/https?:\/\/[^\s<>\])"']+/gu) ?? []).map((url) => url.replace(/[.,;]+$/u, '')),
    );
  const sources = urls(material);
  const citations = urls(answer);
  const issues: string[] = [];
  if (sources.size > 0 && citations.size === 0)
    issues.push('No source citations survived into the briefing.');
  if ([...citations].some((url) => !sources.has(url)))
    issues.push('The briefing contains a URL absent from the supplied evidence.');
  return issues;
}
