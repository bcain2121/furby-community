import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config } from '../config/env.js';
import { VOICE_LIMITS } from '../app/voice-contracts.js';

export interface PcmTranscriber {
  status(): { ready: boolean; provider: string; model: string; language: 'en' };
  transcribe(
    input: string,
    directory: string,
    signal: AbortSignal,
  ): Promise<{ text: string; provider: string; model: string }>;
}
export class LocalPcmTranscriber implements PcmTranscriber {
  constructor(
    private readonly binary = config.whisperCppBin,
    private readonly model = config.whisperCppModel,
  ) {}
  status() {
    let ready = false;
    try {
      fs.accessSync(this.binary, fs.constants.X_OK);
      ready =
        path.isAbsolute(this.binary) &&
        path.isAbsolute(this.model) &&
        fs.statSync(this.model).isFile();
    } catch {}
    return {
      ready,
      provider: 'local-whisper.cpp',
      model: path.basename(this.model),
      language: 'en' as const,
    };
  }
  async transcribe(input: string, directory: string, signal: AbortSignal) {
    if (!this.status().ready) throw Error('Local speech transcription is not configured');
    if (signal.aborted) throw Error('Transcription cancelled');
    const output = path.join(directory, crypto.randomUUID());
    const filename = output + '.txt';
    try {
      await new Promise<void>((resolve, reject) => {
        const child = fork(
          fileURLToPath(new URL('./whisper-worker.mjs', import.meta.url)),
          [this.binary, this.model, input, output],
          { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] },
        );
        let ok = false;
        let escalation: NodeJS.Timeout | undefined;
        const stop = () => {
          if (child.connected) child.send('cancel');
          else child.kill('SIGTERM');
          escalation ??= setTimeout(() => child.kill('SIGTERM'), 1500);
        };
        signal.addEventListener('abort', stop, { once: true });
        if (signal.aborted) stop();
        child.on('message', (message: any) => {
          ok = message?.ok === true;
        });
        child.once('error', (error) => {
          signal.removeEventListener('abort', stop);
          if (escalation) clearTimeout(escalation);
          reject(error);
        });
        child.once('close', (code) => {
          signal.removeEventListener('abort', stop);
          if (escalation) clearTimeout(escalation);
          if (code === 0 && ok && !signal.aborted) resolve();
          else
            reject(
              Error(
                signal.aborted
                  ? 'Transcription cancelled'
                  : 'Local speech transcription did not finish',
              ),
            );
        });
      });
      const handle = await fs.promises.open(
        filename,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
      );
      let bytes: Buffer;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > VOICE_LIMITS.transcriptCharacters * 4)
          throw Error('Transcript exceeds its limit');
        bytes = await handle.readFile();
      } finally {
        await handle.close();
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
      if (!text || /^\[?(BLANK_AUDIO|silence|music)\]?\.?$/iu.test(text))
        throw Error('No speech was recognized. Record again and review the transcript');
      if (text.length > VOICE_LIMITS.transcriptCharacters)
        throw Error('Transcript exceeds its limit');
      return { text, provider: 'local-whisper.cpp', model: path.basename(this.model) };
    } finally {
      await fs.promises.rm(filename, { force: true });
    }
  }
}
