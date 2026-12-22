import { googleCliCatalog, reuseDriveClientForGmail } from '../integrations/google-cli.js';

const args = process.argv.slice(2);
if (args.length && !(args.length === 1 && args[0] === '--reuse-drive-client'))
  throw Error(
    'Use no arguments for read-only status, or --reuse-drive-client to configure the existing Google client for Gmail.',
  );
if (args[0] === '--reuse-drive-client') console.log(JSON.stringify(reuseDriveClientForGmail()));
console.log(
  JSON.stringify(
    {
      services: googleCliCatalog(),
      notice:
        'Configured accounts are local CLI slots, not proof of current API scopes or network access. No Google API request or email send was made.',
    },
    null,
    2,
  ),
);
