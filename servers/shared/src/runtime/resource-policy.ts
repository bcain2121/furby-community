import { DefaultResourceLoader, type ExtensionFactory } from '@earendil-works/pi-coding-agent';

export type FurbyResourcePurpose =
  'interactive' | 'scheduled' | 'a2a' | 'research' | 'briefing' | 'fieldy';

export const FURBY_EXCLUDED_GLOBAL_EXTENSIONS = Object.freeze(['scheduler', 'a2a-protocol']);

export const FURBY_RESOURCE_POLICY = Object.freeze({
  loadGlobalSkills: true,
  loadGlobalExtensions: false,
  reason: 'Furby is headless and owns its scheduler and A2A process lifecycles.',
});

export function createFurbyResourceLoader(options: {
  cwd: string;
  agentDir: string;
  purpose: FurbyResourcePurpose;
  deepResearchExtensionPath?: string;
  systemPrompt?: string;
  extensionFactories?: ExtensionFactory[];
  appExtensionPaths?: string[];
}) {
  const additionalExtensionPaths =
    options.purpose === 'research' && options.deepResearchExtensionPath
      ? [options.deepResearchExtensionPath]
      : [];
  return new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    noExtensions: true,
    additionalExtensionPaths: [...additionalExtensionPaths, ...(options.appExtensionPaths ?? [])],
    extensionFactories: options.extensionFactories,
    noSkills: options.purpose === 'fieldy' || options.purpose === 'briefing',
    noThemes: true,
    noPromptTemplates: options.purpose === 'fieldy' || options.purpose === 'briefing',
    systemPromptOverride: options.systemPrompt ? () => options.systemPrompt : undefined,
  });
}

export function loadedExtensionPaths(loader: DefaultResourceLoader) {
  return loader.getExtensions().extensions.map((extension) => extension.path);
}
