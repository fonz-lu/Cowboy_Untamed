# Untamed – Android app

An APK wrapper around the web app in [`../app`](../app). Android's WebView has no Web Bluetooth, so the app adds a small native Bluetooth layer (`BleBridge.java`) that `app/bridge.js` presents as `navigator.bluetooth`. The UI, safety checks and Modbus code are shared with the web version.

## Build
Needs JDK 17+ and the Android SDK (platform 34).

```sh
cd android
echo "sdk.dir=/path/to/android-sdk" > local.properties   # or set ANDROID_HOME
gradle assembleRelease
# -> app/build/outputs/apk/release/app-release.apk
```
It also opens in Android Studio. The release build is signed with the debug key so it installs directly. Use your own key if you distribute it.

## Install
Copy the APK to the phone, open it and allow "Install unknown apps" for your file manager or browser when asked. On first connect, allow the *Nearby devices* (Android 12+) or *Location* (Android 11 and older) permission. Bluetooth scanning needs it.
