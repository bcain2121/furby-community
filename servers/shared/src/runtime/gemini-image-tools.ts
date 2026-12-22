import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { config } from '../config/env.js';
import { mediaJobQueue } from '../media/job-queue.js';
import { resolveVaultPath, vaultRelativePath } from './vault-tools.js';

const execFileAsync = promisify(execFile);
const MAX_INPUT_IMAGES = 8;
const MAX_INPUT_IMAGE_BYTES = 20 * 1024 * 1024;

const DEFAULT_MODEL = 'gemini-3.1-flash-image';
const DEFAULT_ASPECT = '1:1';
const DEFAULT_SIZE = '1K';
const VALID_ASPECTS = new Set([
  '1:1',
  '1:4',
  '1:8',
  '2:3',
  '3:2',
  '3:4',
  '4:1',
  '4:3',
  '4:5',
  '5:4',
  '8:1',
  '9:16',
  '16:9',
  '21:9',
]);

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

function aspectForDimensions(width: number, height: number) {
  const divisor = gcd(width, height);
  const ratio = `${width / divisor}:${height / divisor}`;
  if (!VALID_ASPECTS.has(ratio))
    throw new Error(`No native Gemini aspect for ${width}x${height} (${ratio}).`);
  return ratio;
}

function textResult(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: 'text' as const, text }], details };
}

function slugify(text: string) {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-|-$/gu, '')
      .slice(0, 48) || 'gemini-image'
  );
}

function extensionForMime(mimeType: string) {
  if (mimeType.includes('jpeg') || mimeType.includes('jpg')) return '.jpg';
  if (mimeType.includes('webp')) return '.webp';
  return '.png';
}

async function resizeExact(filePath: string, width?: number, height?: number) {
  if (!width || !height) return;
  const code = `from PIL import Image\nimport sys\npath,w,h=sys.argv[1],int(sys.argv[2]),int(sys.argv[3])\nimg=Image.open(path)\nimg=img.resize((w,h), Image.Resampling.LANCZOS)\nimg.save(path)`;
  await execFileAsync('python3', ['-c', code, filePath, String(width), String(height)], {
    timeout: 120_000,
    maxBuffer: 1024 * 1024,
  });
}

function mimeTypeForPath(filePath: string) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.heic') return 'image/heic';
  if (ext === '.heif') return 'image/heif';
  return 'image/png';
}

async function generateGeminiImage(params: {
  prompt: string;
  aspectRatio: string;
  imageSize: string;
  model: string;
  inputImagePaths?: string[];
}) {
  if (!config.googleApiKey)
    throw new Error('GOOGLE_GENERATIVE_AI_API_KEY is not configured in Apps/furby-assistant/.env.');
  if (!VALID_ASPECTS.has(params.aspectRatio))
    throw new Error(`Invalid aspectRatio: ${params.aspectRatio}`);

  const inputImagePaths = params.inputImagePaths ?? [];
  if (inputImagePaths.length > MAX_INPUT_IMAGES)
    throw new Error(`Gemini image accepts at most ${MAX_INPUT_IMAGES} input images.`);
  const parts: any[] = [{ text: params.prompt }];
  for (const inputPath of inputImagePaths) {
    const absoluteInputPath = resolveVaultPath(inputPath);
    const stat = await fs.promises.stat(absoluteInputPath);
    if (stat.size > MAX_INPUT_IMAGE_BYTES)
      throw new Error(`Input image exceeds ${MAX_INPUT_IMAGE_BYTES} bytes: ${inputPath}`);
    parts.push({
      inline_data: {
        mime_type: mimeTypeForPath(absoluteInputPath),
        data: (await fs.promises.readFile(absoluteInputPath)).toString('base64'),
      },
    });
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(params.model)}:generateContent?key=${encodeURIComponent(config.googleApiKey)}`;
  const payload = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { aspectRatio: params.aspectRatio, imageSize: params.imageSize },
    },
  };

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Gemini API error ${response.status}: ${JSON.stringify(data)}`);

  const responseParts =
    data.candidates?.flatMap((candidate: any) => candidate.content?.parts ?? []) ?? [];
  const image = responseParts.find((part: any) => part.inlineData || part.inline_data);
  const responseText = responseParts
    .filter((part: any) => typeof part.text === 'string')
    .map((part: any) => part.text)
    .join('\n')
    .trim();
  if (!image)
    throw new Error(
      `Gemini returned no image. Text: ${responseText || JSON.stringify(data).slice(0, 1000)}`,
    );

  const inline = image.inlineData || image.inline_data;
  return {
    buffer: Buffer.from(inline.data, 'base64'),
    mimeType: inline.mimeType || inline.mime_type || 'image/png',
    responseText,
  };
}

export function createGeminiImageTools() {
  return [
    defineTool({
      name: 'furby_generate_gemini_image',
      label: 'Generate Gemini Image',
      description:
        'Generate or edit an image with Google Gemini Image and save it to the Furby mobile vault. Use for Gemini image generation, image editing, multi-turn image iteration, Nano Banana, Google image generation, exact social-media image sizes, or comparing Gemini with MiniMax.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string' },
          aspectRatio: { type: 'string', default: DEFAULT_ASPECT, enum: [...VALID_ASPECTS] },
          outputPath: {
            type: 'string',
            description: 'Optional vault-relative output path, e.g. generated-images/robot.png',
          },
          imageSize: { type: 'string', default: DEFAULT_SIZE },
          model: { type: 'string', default: DEFAULT_MODEL },
          width: {
            type: 'number',
            description: 'Optional exact output width in pixels, e.g. 1920.',
          },
          height: {
            type: 'number',
            description: 'Optional exact output height in pixels, e.g. 1080.',
          },
          inputImagePaths: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Optional vault-relative image paths to edit/use as references. Absolute paths are accepted only when they remain inside the Furby mobile vault.',
          },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      execute: async (_toolCallId: string, params: any) =>
        mediaJobQueue.run(async () => {
          const prompt = String(params.prompt);
          const width = params.width ? Number(params.width) : undefined;
          const height = params.height ? Number(params.height) : undefined;
          if ((width && !height) || (!width && height))
            throw new Error('Use width and height together.');
          const aspectRatio =
            width && height
              ? aspectForDimensions(width, height)
              : String(params.aspectRatio ?? DEFAULT_ASPECT);
          const imageSize = String(params.imageSize ?? DEFAULT_SIZE);
          const model = String(params.model ?? DEFAULT_MODEL);
          const inputImagePaths = Array.isArray(params.inputImagePaths)
            ? params.inputImagePaths.map(String)
            : [];
          const result = await generateGeminiImage({
            prompt,
            aspectRatio,
            imageSize,
            model,
            inputImagePaths,
          });
          const ext = extensionForMime(result.mimeType);
          const defaultPath = path.join(
            'generated-images',
            'gemini',
            `${new Date().toISOString().replace(/[:.]/gu, '-')}-${slugify(prompt)}${ext}`,
          );
          const outputPath = String(params.outputPath || defaultPath);
          const absolutePath = resolveVaultPath(
            outputPath.endsWith(ext) || path.extname(outputPath)
              ? outputPath
              : `${outputPath}${ext}`,
          );
          await fs.promises.mkdir(path.dirname(absolutePath), { recursive: true });
          await fs.promises.writeFile(absolutePath, result.buffer);
          await resizeExact(absolutePath, width, height);
          const relativePath = vaultRelativePath(absolutePath);
          return textResult(`Generated Gemini image: ${relativePath}`, {
            path: relativePath,
            mimeType: result.mimeType,
            aspectRatio,
            imageSize,
            model,
            width,
            height,
            inputImagePaths,
            responseText: result.responseText,
          });
        }),
    }),
  ];
}
