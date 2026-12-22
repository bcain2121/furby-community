# Furby · source preview

Run your own assistant. You need a computer for the server, a supported client, and your own model access. An agent can help you build it; **you** approve device pairing and sign in. No access to another person's Furby is needed.

### Give this to your coding agent

> Read README.md and AGENTS.md first. Check what this computer supports, explain the best working route, and help me install a fresh, private Furby. Ask before installing dependencies, changing system settings or connecting devices. Stop for me to pair my device and sign in myself. Verify the local server, client and first chat separately. Don't import existing credentials or expose any network ports.

### Pick a route

| What you have | Preview route |
| --- | --- |
| Apple silicon Mac | Local server + Mac client. Easiest first test. |
| Linux x64/ARM64 or Intel Mac | Server; use a supported client. An Android phone over USB is an option. No native Linux desktop client. |
| Android | Debug client, not a server. Needs a compatible host with Android SDK and USB debugging. |
| Windows or iPhone only | No native end-to-end preview. Do not assume WSL or a browser is a client. |

This is a development build, not an installer or a production deployment. Remote desktop and browser automation aren't set up by this guide. The server API is **not** a web chat. Do not expose it to the internet.

### Quick start

Follow [AGENTS.md](AGENTS.md) for prerequisites, permissions and client builds. Run from a **fresh private checkout** as a regular user. Use Node 24 LTS and npm. The install downloads dependencies and may run native build scripts.

```sh
npm run preflight
npm run setup:server
npm run build
npm run contracts
npm start
```

Leave the server in the foreground. In another terminal at the same checkout, run `npm run health`. Once your client is ready, run `npm run pair:open`, connect to `http://127.0.0.1:3210` in that client, and run `npm run pair:approve` **yourself in a private terminal**. Enter only the code displayed on your device when prompted. Finish with `npm run pair:close` even if cancelled. Use the paired app to select a provider, sign in and choose an available model. Model requests can incur charges.

Stop the server with Ctrl+C. Restart with `npm start` in this same checkout. **Keep the folder**: `servers/shared/.data/` contains private settings, accounts, messages, sessions and files. Don't sync, zip or share your working checkout, run `git clean`, or remove this directory. Each new clone is a different installation. No updater, migration, autostart or managed backup is included.

### Feedback

Share OS, CPU, Node version, step and a short redacted error. Never send API keys, pairing codes, chat content, full logs or your data directory. Third-party notices are under `apps/shared/src/main/assets/`. This preview does not grant an open-source license.
