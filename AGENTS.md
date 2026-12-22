# Agent-assisted installation — Furby source preview

This guide is for a new tester, not an existing production deployment. Read the root README first. The task is to help the user operate **their own independent server**, not to connect to someone else's. Do not publish, push, register services or configure remote access.

## 1. Discover before changing anything

- Inspect OS, architecture, Node/npm, Python (`/usr/bin/python3 --version`), free space, Git status and only the required platform tools. Don't dump environment variables, credential stores or private files. Check for an existing client or data directory by existence only. If found, stop before risking a conflicting install. Use a new checkout on local disk in a private directory, not cloud sync. Use a standard non-admin user; prefer a dedicated test account. A separate HOME is **not** an OS sandbox. Do not grant shell, extensions, external accounts or filesystem access simply to get a first reply.
- Explain the supported route. On Apple silicon use the Mac app unless the user prefers Android. Linux x64/ARM64 or Intel Mac can host a server, but need a compatible client. Ask about an Android phone only if needed. If there is no supported combination, report that limitation and stop. Don't install a VM, change firewall rules or offer an unverified port as a working app.
- Ask before downloads/installs, license acceptance, device operations and system changes. No sudo or OS upgrades. Prefer Node 24 LTS with npm; Node 22.22.3+ within 22.x is an alternative. Node ABI must match native dependencies. A working Python 3 and C++ build tools may be needed if prebuilt modules are unavailable. Do not change dependency pins, skip native scripts or run automatic audit fixes.

## 2. Start and check

Run the README commands in order. `preflight` checks basic host eligibility and the local bind, not a complete install. If port 3210 is occupied, never stop that service. Agree on an unused high port and export `FURBY_DEV_PORT` in both terminals, then substitute it throughout. Keep the server in a user-controlled foreground terminal. Require both the server's startup line and `npm run health`; a green health check alone is not a model test. Do not run a second server, migration, fixture, Telegram bot, or any service installer. Don't use npm from a parent project or copy another Pi agent's settings. Never ask for keys in chat.

## 3. Build one client

**Apple silicon Mac:** Xcode command-line tools including Swift, and a full JDK (Temurin 25 recommended). Set JAVA_HOME just for this shell. Use `./apps/macos/gradlew -p apps/macos --no-daemon --max-workers=1 run` in a separate terminal. This is a development run, not a signed distributable. Never overwrite an existing app, change Keychain access or disable system protections. If blocked, report the exact stage.

**Android USB with supported server host:** use a compatible JDK, Android SDK platform 37, platform tools and ANDROID_HOME. From the root run `./apps/android/gradlew -p apps/android --no-daemon --max-workers=1 :app:assembleDebug`. Have the user enable USB debugging and approve their own host only if they agree. Verify a single selected device and absence of an existing `app.furby.android.dev` and conflicting reverse mapping. Do not include its serial in reports. With their explicit permission, replace SERIAL locally:

```sh
adb -s SERIAL install apps/android/app/build/outputs/apk/debug/app-debug.apk
adb -s SERIAL reverse --no-rebind tcp:3210 tcp:3210
```

Use the debug app over USB, never public HTTP. Stop on a conflict or install failure; no uninstall, reset, unscoped adb or TLS bypass. After testing remove **only the mapping you created** with `adb -s SERIAL reverse --remove tcp:3210`. Remind the user they can revoke USB debugging. Reconnecting by USB requires re-establishing the mapping.

## 4. Human handoff and proof

Follow README pairing steps. Open the five-minute pairing window only when the user is ready. The user must run approval outside the agent in a private terminal, comparing the displayed code. Never capture the code or approve on their behalf. Close the window on success, failure or cancellation. The user signs in directly in the paired app. If a provider is unavailable, don't borrow credentials or silently switch providers. Have them send one harmless message if they approve any charges. Ask only whether a reply appeared, not for screenshots or content.

Report these separately: server healthy, client launched, pairing confirmed, actual model reply, restart/reconnect (if tested), unsupported features. Give the user the checkout path, start and stop steps and any pending cleanup. A compiled build is not proof of successful sign-in or chat.
