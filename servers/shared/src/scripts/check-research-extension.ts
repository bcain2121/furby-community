import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
import { complete } from '@earendil-works/pi-ai/compat';

const extension = process.argv[2];
if (!extension || !path.isAbsolute(extension))
  throw new Error(
    'Supply the absolute managed extension path. This check does not invoke research.',
  );
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'furby-extension-check-'));
try {
  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir: root,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    additionalExtensionPaths: [extension],
  });
  await loader.reload();
  const result = loader.getExtensions();
  if (result.errors.length) throw new Error(result.errors.map((item) => item.error).join('; '));
  if (!result.extensions.some((item) => path.resolve(item.path) === path.resolve(extension)))
    throw Error('Expected managed extension was not loaded');
  if (!result.extensions.some((item) => item.tools.has('deep_research_run')))
    throw Error('Managed research tool was not registered');
  if (typeof complete !== 'function')
    throw Error('SDK research compatibility completion adapter missing');
  console.log(
    JSON.stringify({
      loadedExtensions: result.extensions.length,
      completionCompatibility: 'available',
      toolExecution: 'not invoked',
      providerCalls: 0,
    }),
  );
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
