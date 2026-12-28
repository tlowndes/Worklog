# Worklog apps

Thin shells around your Worklog server. The apps ask for the server address on first launch, save it, and can change it from the menu. Data stays on the server, so the apps sync with the website automatically.

- `shared/`: the address page used by all three apps.
- `desktop/`: Mac and Windows (Electron).
- `android/`: Android (Capacitor).

## Desktop

```bash
cd apps/desktop
npm install
npm start            # run locally
npm run dist:mac     # build a Mac app (run on a Mac)
npm run dist:win     # build a Windows installer
```

## Android

Needs Android Studio on your computer.

```bash
cd apps/android
npm install
npx cap add android  # first time only
npm run sync
npm run open         # build the APK in Android Studio
```

Using a plain `http://` address (for example on your home Wi-Fi) is allowed on Android. Use HTTPS for anything reached over the internet.
