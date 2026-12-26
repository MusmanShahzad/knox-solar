// Prepares the iPhone project in `ios/` (generated, not kept in git): web files, icon, launch image, version.
// Building it needs a Mac with Xcode: `npm run ios:sync`, then `npx cap open ios`.
import { execSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

if (!existsSync('ios')) execSync('npx cap add ios', { stdio: 'inherit' });
execSync('npx cap sync ios', { stdio: 'inherit' });

const ASSETS = 'ios/App/App/Assets.xcassets';
cpSync('native/ios/AppIcon.png', `${ASSETS}/AppIcon.appiconset/AppIcon-512@2x.png`);
for (const f of ['splash-2732x2732.png', 'splash-2732x2732-1.png', 'splash-2732x2732-2.png']) cpSync('native/ios/Splash.png', `${ASSETS}/Splash.imageset/${f}`);

// Same version as the Android app. iOS 16 is the first with everything the page uses.
const android = readFileSync('scripts/android-customize.mjs', 'utf8');
const name = /versionName "(\d[\d.]*)"'\)/.exec(android)?.[1] ?? '1.0', code = /'versionCode (\d+)'/.exec(android)?.[1] ?? '1';
const proj = 'ios/App/App.xcodeproj/project.pbxproj';
writeFileSync(proj, readFileSync(proj, 'utf8')
  .replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${name};`)
  .replace(/CURRENT_PROJECT_VERSION = [^;]+;/g, `CURRENT_PROJECT_VERSION = ${code};`)
  .replace(/IPHONEOS_DEPLOYMENT_TARGET = [^;]+;/g, 'IPHONEOS_DEPLOYMENT_TARGET = 16.0;'));

// The launch screen sits on the app's own blue instead of white.
const story = 'ios/App/App/Base.lproj/LaunchScreen.storyboard';
if (existsSync(story)) writeFileSync(story, readFileSync(story, 'utf8').replace(/<color key="backgroundColor" systemColor="systemBackgroundColor"\/>/g, '<color key="backgroundColor" red="0.106" green="0.227" blue="0.549" alpha="1" colorSpace="custom" customColorSpace="sRGB"/>'));
console.log(`ios/ ready: version ${name} (${code})`);
