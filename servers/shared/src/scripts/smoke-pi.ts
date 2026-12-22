import { config } from '../config/env.js';
import { FurbyPiRuntime } from '../runtime/pi-session.js';

const runtime = new FurbyPiRuntime();
try {
  const userId = config.telegramUserId || 1;
  const model = process.argv.slice(2).join(' ').trim() || config.defaultModel;
  console.log(`[smoke] model=${model}`);
  const response = await runtime.prompt(
    userId,
    'Smoke test only. Reply with one concise sentence that says Furby v3 Pi runtime is working, and mention whether you can see Pi skills in your environment if available.',
    model,
  );
  console.log('\n[smoke] response:');
  console.log(response.text);
} finally {
  runtime.dispose();
  process.exit(0);
}
