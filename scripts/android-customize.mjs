// Applies Knox Solar's Android customisations on top of the generated `android/` project.
// Safe to run repeatedly (after `npx cap add android`, or any time).
import { cpSync, readFileSync, writeFileSync, existsSync } from 'node:fs';

const MAIN = 'android/app/src/main';
if (!existsSync(MAIN)) { console.error('android/ not found: run `npx cap add android` first'); process.exit(1); }

// Native code: Firebase push that is configured at run time.
cpSync('native/java', `${MAIN}/java`, { recursive: true });
cpSync('native/test', 'android/app/src/test/java', { recursive: true });
const gradlePath = 'android/app/build.gradle';
let gradle = readFileSync(gradlePath, 'utf8');
if (!gradle.includes('firebase-messaging')) {
  gradle = gradle.replace("    implementation project(':capacitor-android')\n", "    implementation project(':capacitor-android')\n    implementation 'com.google.firebase:firebase-messaging:25.0.1'\n    implementation 'androidx.work:work-runtime:2.10.5'\n    testImplementation 'org.robolectric:robolectric:4.16'\n    testImplementation 'androidx.test:core:1.7.0'\n");
}
gradle = gradle.replace(/versionCode \d+/, 'versionCode 31').replace(/versionName "[^"]*"/, 'versionName "4.26"');
if (!gradle.includes('includeAndroidResources')) gradle = gradle.replace('    buildTypes {', '    testOptions { unitTests { includeAndroidResources = true } }\n    buildTypes {');
// Release signing comes from the environment, never from the repository.
if (!gradle.includes('KEYSTORE_FILE')) gradle = gradle.replace('    buildTypes {\n        release {', `    signingConfigs {
        release {
            if (System.getenv('KEYSTORE_FILE')) {
                storeFile file(System.getenv('KEYSTORE_FILE'))
                storePassword System.getenv('KEYSTORE_PASSWORD')
                keyAlias 'knox-solar'
                keyPassword System.getenv('KEYSTORE_PASSWORD')
            }
        }
    }
    buildTypes {
        release {
            if (System.getenv('KEYSTORE_FILE')) signingConfig signingConfigs.release`);
// Google's QR scanner, for the label on the Wi-Fi plug. It needs no camera permission.
if (!gradle.includes('play-services-code-scanner')) gradle = gradle.replace("    implementation project(':capacitor-android')\n", "    implementation project(':capacitor-android')\n    implementation 'com.google.android.gms:play-services-code-scanner:16.1.0'\n");
writeFileSync(gradlePath, gradle);

// Icons, splash icon, notification icon, adaptive icon colour.
cpSync('native/res', `${MAIN}/res`, { recursive: true });

// Dark splash screen with the app icon (Android 12+ splash API).
const stylesPath = `${MAIN}/res/values/styles.xml`;
let styles = readFileSync(stylesPath, 'utf8');
const i = styles.indexOf('<style name="AppTheme.NoActionBarLaunch"');
if (i >= 0) {
  styles = styles.slice(0, i) + `<style name="AppTheme.NoActionBarLaunch" parent="Theme.SplashScreen">
        <item name="windowSplashScreenBackground">#1B3A8C</item>
        <item name="windowSplashScreenAnimatedIcon">@drawable/ic_launcher_foreground_solar</item>
        <item name="postSplashScreenTheme">@style/AppTheme.NoActionBar</item>
    </style>
</resources>
`;
  writeFileSync(stylesPath, styles);
}

// Manifest: no cloud backup of app data (it stores the PC address/key), plain-HTTP to the PC on the home network,
// and the Android 13+ notification permission.
const manPath = `${MAIN}/AndroidManifest.xml`;
let man = readFileSync(manPath, 'utf8');
man = man.replace('android:allowBackup="true"', 'android:allowBackup="false"');
if (!man.includes('usesCleartextTraffic')) man = man.replace('android:allowBackup="false"', 'android:allowBackup="false"\n        android:usesCleartextTraffic="true"');
// Rough location, only when the person taps "Use this phone's location" for the weather forecast.
if (!man.includes('ACCESS_COARSE_LOCATION')) man = man.replace('<uses-permission android:name="android.permission.INTERNET" />', '<uses-permission android:name="android.permission.INTERNET" />\n    <uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" />\n    <uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />');
if (!man.includes('POST_NOTIFICATIONS')) man = man.replace('<uses-permission android:name="android.permission.INTERNET" />', '<uses-permission android:name="android.permission.INTERNET" />\n    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />');
// Reaching the inverter's Wi-Fi plug from close by, by Bluetooth or over its own hotspot. Not used to work out where the phone is.
if (!man.includes('BLUETOOTH_SCAN')) man = man.replace('<uses-permission android:name="android.permission.INTERNET" />', `<uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.BLUETOOTH" android:maxSdkVersion="30" />
    <uses-permission android:name="android.permission.BLUETOOTH_ADMIN" android:maxSdkVersion="30" />
    <uses-permission android:name="android.permission.BLUETOOTH_SCAN" android:usesPermissionFlags="neverForLocation" tools:targetApi="s" />
    <uses-permission android:name="android.permission.BLUETOOTH_CONNECT" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />
    <uses-permission android:name="android.permission.ACCESS_WIFI_STATE" />
    <uses-permission android:name="android.permission.CHANGE_WIFI_STATE" />
    <uses-permission android:name="android.permission.CHANGE_NETWORK_STATE" />
    <uses-feature android:name="android.hardware.bluetooth_le" android:required="false" />
    <uses-feature android:name="android.hardware.wifi" android:required="false" />`);
if (!man.includes('xmlns:tools')) man = man.replace('<manifest ', '<manifest xmlns:tools="http://schemas.android.com/tools" ');
if (!man.includes('.KnoxApplication')) man = man.replace('<application\n', '<application\n        android:name=".KnoxApplication"\n');
if (!man.includes('mlkit.vision.DEPENDENCIES')) man = man.replace('    </application>', '        <meta-data android:name="com.google.mlkit.vision.DEPENDENCIES" android:value="barcode_ui" />\n    </application>');
if (!man.includes('.StatusWidget')) man = man.replace('    </application>', `
        <receiver android:name=".StatusWidget" android:exported="false" android:label="@string/widget_name">
            <intent-filter><action android:name="android.appwidget.action.APPWIDGET_UPDATE" /></intent-filter>
            <meta-data android:name="android.appwidget.provider" android:resource="@xml/status_widget" />
        </receiver>
    </application>`);
if (!man.includes('.PushService')) {
  man = man.replace('    </application>', `
        <!-- Firebase starts from settings the PC supplies (see Push.java), not from compiled-in resources. -->
        <provider android:name="com.google.firebase.provider.FirebaseInitProvider" android:authorities="\${applicationId}.firebaseinitprovider" tools:node="remove" />
        <service android:name=".PushService" android:exported="false">
            <intent-filter><action android:name="com.google.firebase.MESSAGING_EVENT" /></intent-filter>
        </service>
        <meta-data android:name="com.google.firebase.messaging.default_notification_icon" android:resource="@drawable/ic_stat_solar" />
        <meta-data android:name="com.google.firebase.messaging.default_notification_color" android:resource="@color/ic_launcher_background" />
        <meta-data android:name="com.google.firebase.messaging.default_notification_channel_id" android:value="solar-alerts" />
        <meta-data android:name="firebase_messaging_auto_init_enabled" android:value="false" />
        <meta-data android:name="firebase_analytics_collection_enabled" android:value="false" />
    </application>`);
}
writeFileSync(manPath, man);
console.log('android/ customised');
