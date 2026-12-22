import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { config } from '../config/env.js';
import { mediaJobQueue } from '../media/job-queue.js';
import { resolveVaultPath, vaultRelativePath } from './vault-tools.js';

const MAX_PROCESS_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_MODEL = 'veo-3.1-generate-preview';
const DEFAULT_ASPECT = '16:9';
const DEFAULT_RESOLUTION = '720p';
const DEFAULT_DURATION = 8;
const VALID_ASPECTS = new Set(['16:9', '9:16']);
const VALID_RESOLUTIONS = new Set(['720p', '1080p', '4k']);
const VALID_DURATIONS = new Set([4, 6, 8]);
const VALID_PERSON_GENERATION = new Set(['allow_all', 'allow_adult', 'dont_allow']);

function textResult(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: 'text' as const, text }], details };
}

function slugify(text: string) {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-|-$/gu, '')
      .slice(0, 48) || 'gemini-video'
  );
}

function defaultOutputPath(prompt: string) {
  return path.join(
    'videos',
    'gemini',
    `${new Date().toISOString().replace(/[:.]/gu, '-')}-${slugify(prompt)}.mp4`,
  );
}

function ensureMp4Path(outputPath: string) {
  return path.extname(outputPath) ? outputPath : `${outputPath}.mp4`;
}

function runGeminiVideo(args: string[], timeoutSeconds: number) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const skillDir = path.join(config.piAgentDir, 'skills', 'gemini-video');
    const scriptPath = path.join(skillDir, 'video.js');
    if (!fs.existsSync(scriptPath)) {
      reject(new Error(`gemini-video skill script not found at ${scriptPath}`));
      return;
    }

    const child = spawn('node', [scriptPath, ...args], {
      cwd: skillDir,
      env: {
        ...process.env,
        GOOGLE_GENERATIVE_AI_API_KEY:
          config.googleApiKey || process.env.GOOGLE_GENERATIVE_AI_API_KEY || '',
        GEMINI_API_KEY: config.googleApiKey || process.env.GEMINI_API_KEY || '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        child.kill('SIGTERM');
      },
      Math.max(timeoutSeconds, 30) * 1000,
    );

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout = `${stdout}${chunk}`.slice(-MAX_PROCESS_OUTPUT_BYTES);
    });
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-MAX_PROCESS_OUTPUT_BYTES);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const output = `${stdout}\n${stderr}`.trim();
      reject(
        new Error(
          timedOut
            ? `Gemini video timed out after ${timeoutSeconds}s. Partial output: ${output}`
            : `Gemini video failed with code ${code}: ${output}`,
        ),
      );
    });
  });
}

function isRetryableVideoError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /raiMediaFiltered|safety policies|audio for your prompt|internal server issue|Video generation failed|No videos returned/iu.test(
    message,
  );
}

function retryPromptFor(prompt: string) {
  let cleaned = prompt
    .replace(
      /\b(says?|speaks?|tells?|whispers?|mouths?)\b\s+["“'‘][^"”'’]+["”'’]/giu,
      'faces the camera',
    )
    .replace(
      /\b(saying|speaking|telling|whispering|mouthing)\b\s+["“'‘][^"”'’]+["”'’]/giu,
      'facing the camera',
    )
    .replace(/["“'‘]it['’]s you["”'’]/giu, 'a direct-to-camera moment')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) cleaned = prompt;
  return `${cleaned}. No spoken dialogue, no generated speech, no voice audio. Use visual acting, direct eye contact, gesture, and cinematic framing instead. If text is needed, leave space for subtitles to be added later.`;
}

function retryOutputPath(absolutePath: string) {
  const ext = path.extname(absolutePath) || '.mp4';
  return `${absolutePath.slice(0, -ext.length)}-retry${ext}`;
}

export function createGeminiVideoTools() {
  return [
    defineTool({
      name: 'furby_generate_gemini_video',
      label: 'Generate Gemini/Veo Video',
      description:
        'Generate a video with Google Veo/Gemini Video and save it to the Furby mobile vault. Use for Veo, Gemini video, text-to-video, image-to-video, talking character, animation, generated clip, or video generation requests. Call this before claiming Veo cannot generate a neutral prompt.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string' },
          outputPath: {
            type: 'string',
            description: 'Optional vault-relative output path, e.g. videos/example.mp4.',
          },
          model: { type: 'string', default: DEFAULT_MODEL },
          aspectRatio: { type: 'string', default: DEFAULT_ASPECT, enum: [...VALID_ASPECTS] },
          resolution: { type: 'string', default: DEFAULT_RESOLUTION, enum: [...VALID_RESOLUTIONS] },
          duration: { type: 'number', default: DEFAULT_DURATION, enum: [...VALID_DURATIONS] },
          generateAudio: {
            type: 'boolean',
            description: 'Optional Veo audio flag. If omitted, use script/model default.',
          },
          personGeneration: {
            type: 'string',
            enum: [...VALID_PERSON_GENERATION],
            description: 'Optional Veo person-generation policy if supported by the model/region.',
          },
          negativePrompt: { type: 'string', description: 'Optional negative prompt.' },
          enhancePrompt: { type: 'boolean', description: 'Optional prompt enhancement flag.' },
          timeoutSeconds: { type: 'number', default: 900 },
          retryOnFilter: {
            type: 'boolean',
            default: true,
            description:
              'Retry once with a cleaner/no-audio prompt when Veo returns a filter/audio/internal error.',
          },
          retryPrompt: {
            type: 'string',
            description: 'Optional explicit prompt for the one retry.',
          },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      execute: async (_toolCallId: string, params: any) =>
        mediaJobQueue.run(async () => {
          if (!config.googleApiKey)
            throw new Error(
              'GOOGLE_GENERATIVE_AI_API_KEY or GEMINI_API_KEY is not configured in Apps/furby-assistant/.env.',
            );

          const prompt = String(params.prompt);
          const model = String(params.model ?? DEFAULT_MODEL);
          const aspectRatio = String(params.aspectRatio ?? DEFAULT_ASPECT);
          const resolution = String(params.resolution ?? DEFAULT_RESOLUTION);
          const duration = Number(params.duration ?? DEFAULT_DURATION);
          const timeoutSeconds = Number(params.timeoutSeconds ?? 900);

          if (!VALID_ASPECTS.has(aspectRatio))
            throw new Error(`Invalid aspectRatio: ${aspectRatio}`);
          if (!VALID_RESOLUTIONS.has(resolution))
            throw new Error(`Invalid resolution: ${resolution}`);
          if (!VALID_DURATIONS.has(duration)) throw new Error(`Invalid duration: ${duration}`);

          const requestedPath = ensureMp4Path(
            String(params.outputPath || defaultOutputPath(prompt)),
          );
          const absolutePath = resolveVaultPath(requestedPath);
          fs.mkdirSync(path.dirname(absolutePath), { recursive: true });

          const buildArgs = (runPrompt: string, runPath: string, forceNoAudio = false) => {
            const args = [
              runPrompt,
              runPath,
              `--model=${model}`,
              `--aspect=${aspectRatio}`,
              `--resolution=${resolution}`,
              `--duration=${duration}`,
              `--timeout=${timeoutSeconds}`,
            ];
            const audioFlag = forceNoAudio ? false : params.generateAudio;
            if (typeof audioFlag === 'boolean') args.push(`--generate-audio=${audioFlag}`);
            if (typeof params.enhancePrompt === 'boolean')
              args.push(`--enhance-prompt=${params.enhancePrompt}`);
            if (params.personGeneration)
              args.push(`--person-generation=${String(params.personGeneration)}`);
            if (params.negativePrompt)
              args.push(`--negative-prompt=${String(params.negativePrompt)}`);
            return args;
          };

          let retryUsed = false;
          let firstError = '';
          let finalPath = absolutePath;
          let stdout = '';
          let stderr = '';
          try {
            const result = await runGeminiVideo(
              buildArgs(prompt, absolutePath),
              timeoutSeconds + 30,
            );
            stdout = result.stdout;
            stderr = result.stderr;
          } catch (error) {
            fs.rmSync(absolutePath, { force: true });
            firstError = error instanceof Error ? error.message : String(error);
            const shouldRetry = params.retryOnFilter !== false && isRetryableVideoError(error);
            if (!shouldRetry) throw error;
            retryUsed = true;
            finalPath = retryOutputPath(absolutePath);
            const retryPrompt = String(params.retryPrompt || retryPromptFor(prompt));
            try {
              const result = await runGeminiVideo(
                buildArgs(retryPrompt, finalPath, true),
                timeoutSeconds + 30,
              );
              stdout = result.stdout;
              stderr = result.stderr;
            } catch (retryError) {
              fs.rmSync(finalPath, { force: true });
              const retryMessage =
                retryError instanceof Error ? retryError.message : String(retryError);
              throw new Error(
                `First Veo attempt failed: ${firstError}\nRetry with cleaned no-audio prompt also failed: ${retryMessage}`,
              );
            }
          }

          if (!fs.existsSync(finalPath)) {
            throw new Error(
              `Gemini video completed but output file was not found. Output: ${`${stdout}\n${stderr}`.trim()}`,
            );
          }
          const relativePath = vaultRelativePath(finalPath);
          const metadataPath = `${finalPath}.json`;
          return textResult(
            retryUsed
              ? `First Veo attempt failed and one cleaned no-audio retry succeeded. Generated Gemini/Veo video: ${relativePath}`
              : `Generated Gemini/Veo video: ${relativePath}`,
            {
              path: relativePath,
              metadataPath: fs.existsSync(metadataPath)
                ? vaultRelativePath(metadataPath)
                : undefined,
              model,
              aspectRatio,
              resolution,
              duration,
              retryUsed,
              firstError: firstError.slice(0, 2000) || undefined,
              output: stdout.trim().slice(-4000),
              stderr: stderr.trim().slice(-1000),
            },
          );
        }),
    }),
  ];
}
