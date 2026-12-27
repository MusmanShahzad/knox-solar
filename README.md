# Knox Solar

**See whether your house is running on solar, battery or WAPDA, and how long the battery will last.**

An Android app and website for homes with a Knox hybrid inverter.

[![Knox Solar in 38 seconds: click to watch with sound](docs/video/knox-solar-intro.gif)](docs/video/knox-solar-intro.mp4)

**[Watch the intro with sound](docs/video/knox-solar-intro.mp4)** (38 seconds), or the [vertical version](docs/video/knox-solar-intro-vertical.mp4) for phones and social media.

<p>
  <img src="docs/now.png" width="240" alt="Now: the battery lasts until 10 pm tonight">
  <img src="docs/flow.png" width="240" alt="Where the power comes from and goes: sun and battery running the house">
  <img src="docs/inverter.png" width="240" alt="Inverter: choose Battery first, Solar first or WAPDA first">
  <img src="docs/days.png" width="240" alt="Days: what WAPDA cost in 7 days">
</p>

> **This is an independent app. It is not made or endorsed by Knox.** It uses the same online service as the Knox inverter app, unofficially, and could stop working if that service changes.

## What it does

- **Tells you what matters first.** "Battery lasts until 10 pm tonight. Use about 350 W less and you can stay off WAPDA."
- **Draws where your electricity comes from and goes:** sun, WAPDA, battery and house joined by moving pipes, live and for any past day.
- **Switches the power source:** Battery first, Solar first or WAPDA first, if your inverter allows it.
- **Shows your battery like a water tank.** The sun fills it, the house drains it, and red stripes mark when WAPDA takes over.
- **Tells you when to run heavy things,** like the AC, iron or water pump, using the weather forecast for your city.
- **Shows what WAPDA costs you** and what used the most electricity.
- **Sends alerts** when WAPDA takes over, the battery is running low, or the inverter is overloaded.
- **Shows the inverter's faults, settings and every reading,** with volts and watts for sun, house, battery and WAPDA.
- **Lists every Wi-Fi plug and inverter on your account.** Choose which one to follow, rename a plug, or restart it when readings are stuck.
- **Sets up the Wi-Fi plug, step by step** (Android app). It finds the plug by Bluetooth or by the QR code on its label, lists the Wi-Fi networks the plug can see, and connects it. Use the same steps after changing your router. Older plugs without Bluetooth are set up over their own hotspot. This part is new, and it hasn't been tried on every plug model yet.
- **Explains faults:** how serious each one is, what it means, how often it happened, and a button that copies the details for an installer or an AI assistant.
- **Shows new users around** with a short walk-through, and can use the phone's rough location for a better weather forecast.
- **Keeps a load-shedding log** and tells you when WAPDA goes off, how long the battery will last, and when it is back.
- **Reviews your week:** what is going well and what needs attention, in plain sentences.
- **Watches the inverter for you:** new faults, a setting somebody changed, a charged battery being held back, the inverter flipping between battery and WAPDA, and battery voltage outside its limits.
- **Sets itself up:** reads the inverter's size, and estimates panel and battery size from your readings until you enter the real ones.
- **Works with many kinds of inverter:** battery hybrids, off-grid units, two or three strings of panels, three-phase units, inverters with no battery, and systems that sell spare power to the grid. Each sees only what applies to it.
- **Learns your panels:** the sun forecast is built from what your own panels gave in past sunshine, hour by hour, and each day is shown with its weather.
- **One chart for the day:** the sun as a hill, the house as a line, the area under them coloured by what ran the house, and while the sun is up the hours with cloud or rain are shaded above the curves, and the line you drag carries that hour's weather and temperature, with the watts beside the sun's and the house's point. A handle on the bar underneath picks any hour, and its numbers show in a small card.
- **Goes back in time:** any past day, week by week, and the months on record.
- **Uses the inverter's own counters:** where the inverter counts what the panels made today, this month, this year and in all, the app shows those figures rather than its own sums.
- **Notices dirty panels:** when they give less than they used to in the same sunshine, three days running, it says so.
- **Understands hybrids that mix sources,** where sun, battery and WAPDA run the house at the same moment.
- **Has a home-screen widget** with big pictures: a sun, a battery or an electricity tower, plus the battery percentage.

<img src="docs/widget.png" width="420" alt="The widget on solar, on battery and on WAPDA">

## Get started

You need a Knox hybrid inverter with its Wi-Fi plug online.

1. **Get the app.** On your Android phone, download **[knox-solar.apk](download/knox-solar.apk)** (tap the link, then the download button). Open the file and allow the install when Android asks. No Android phone? Use the website: **[knox-solar.vercel.app](https://knox-solar.vercel.app)**
2. **Sign in** with your Knox username and password. New inverter without an account? Tap **Create an account** and enter the number printed on its Wi-Fi plug. Or tap **Try the demo** to look around first.
3. **Tap the settings button** at the top right and enter your panel size, battery size and city. Forecasts start working once these are filled in.
4. **Turn on alerts:** open **Alerts**, then **Turn on phone alerts**.
5. **Add the widget:** press and hold your home screen, tap **Widgets**, and choose **Knox Solar**.

## Questions

**Is my Knox password safe?** Your login goes to the server that runs this app, which needs it to watch your inverter while your phone is asleep. It is stored encrypted, but the person running the server could use it. If you would rather not trust someone else's server, [run your own](#run-your-own-server). More in [SECURITY.md](SECURITY.md).

**How do I leave?** In settings, **Delete my data** removes everything the server has about you. Unused accounts are removed after 90 days.

**How fresh is it?** The inverter reports about every 5 minutes. The server checks every 15 minutes, so an alert can come up to half an hour late. The widget updates about every 15 minutes, when Android allows it.

**Alerts or the widget stopped?** On Xiaomi, Oppo, Vivo, Infinix and Tecno phones, allow Knox Solar to run in the background in the battery settings.

**What can it change on my inverter?** Only what runs the house, what charges the battery, and the buzzer and screen light. It always asks first, checks that the inverter took the change, and tells every phone on the account. Under **Advanced settings** you can also change the inverter's other list-based settings, such as the voltages at which it moves between battery and WAPDA, each after a plain warning. Battery type, output voltage and frequency, feeding the grid, typed-in voltages and resets are shown but can't be changed here. It never changes anything by itself.

**It says my inverter does not allow changes?** Some models and accounts are locked by Knox or the installer. Use the buttons on the inverter.

**Can I create an account if my inverter is already in the Knox app?** No, each Wi-Fi plug belongs to one Knox account. Sign in with that one. If your installer made it, ask them for the login.

**How exact are the numbers?** Forecasts are estimates that get better over a few days. WAPDA use doesn't include WAPDA charging the battery. Appliance names are guesses.

**iPhone?** Use the website.

---

## Run your own server

Your login then stays on your own computer. You need [Node.js](https://nodejs.org) 22 or newer.

```bash
npm install
npm run build
npm start
```

Open http://localhost:8787. Data is kept encrypted in the `data` folder. In the Android app, choose **Use my own server** on the sign-in screen. Phones on your Wi-Fi can connect if you start it with `HOST=0.0.0.0`, but that connection is not encrypted.

<details>
<summary>Put it on Vercel (free plan)</summary>

1. `npm install && npm run build && node scripts/make-cloud.mjs`, then `cd cloud && vercel link`.
2. Add an **Upstash for Redis** database to the project from the Vercel Marketplace. It sets `KV_REST_API_URL` and `KV_REST_API_TOKEN`.
3. Add `APP_SECRET`: the output of `openssl rand -hex 32`. If you lose or change it, everyone has to sign in again.
4. `npm run cloud`

Each user makes a request to Knox and the database every 15 minutes. `MAX_USERS` (100 by default) keeps a server inside free limits. Vercel's free plan is for personal, non-commercial use.
</details>

<details>
<summary>Phone alerts (Firebase, free)</summary>

Create a project at [console.firebase.google.com](https://console.firebase.google.com), add an Android app named `com.knoxsolar.app`, and download `google-services.json`. Then create a private key under **Project settings > Service accounts**.

- Own computer: put both files in the `firebase` folder.
- Vercel: save their contents as `FIREBASE_GOOGLE_SERVICES` and `FIREBASE_SERVICE_ACCOUNT`.

The app gets the public settings from your server, so it doesn't need rebuilding. Never publish the private key.
</details>

<details>
<summary>Build the Android app</summary>

With JDK 21 and the Android SDK installed: `npm run app:apk`. For a release build, set `KEYSTORE_FILE` and `KEYSTORE_PASSWORD` and run `./gradlew assembleRelease` in `android`.
</details>

## For developers

TypeScript with no framework. `npm test` runs the tests.

| Where | What |
|---|---|
| `src/accounts.ts`, `vault.ts`, `store.ts` | Sign-in, encryption, storage, background checks |
| `src/transport.ts`, `inverter.ts` | Talking to the Knox/ShineMonitor service |
| `scripts/ios-customize.mjs` | Prepares the iPhone project (needs a Mac with Xcode to build) |
| `src/controls.ts` | Which inverter settings may be changed, and what they mean |
| `src/flow.ts` | Where power comes from and goes |
| `src/inverter.ts` | Reads the inverter: live values, history, devices on the account |
| `src/planner.ts`, `appliances.ts`, `voice.ts` | Forecast, load detection, wording |
| `src/app.ts` | HTTP API |
| `public/` | The app's screens |
| `native/` | Android widget and notifications |

### iPhone

The same app runs on iPhone. Building it needs a Mac with Xcode, and installing it on a phone needs an Apple developer account.

```bash
npm install
```

```bash
npm run ios:sync
```

```bash
npx cap open ios
```

In Xcode, choose your team under Signing, pick a phone or simulator, and press Run. The home-screen widget and alerts while the app is closed are Android-only for now; everything else is the same.

## Credits

How to talk to the Knox service was learned from [knoxhybrid-monitor](https://github.com/BrAtUkA/knoxhybrid-monitor) (MIT), the [ShineMonitor API documentation](https://api.shinemonitor.com/en/chapter1/quickstart.html) and [ha-dessmonitor](https://github.com/andreas-glaser/ha-dessmonitor) (MIT), whose recorded readings of about thirty inverter models are used to test the reader (`src/models.test-data.ts`). Weather by [Open-Meteo](https://open-meteo.com). Typeface: Anek Latin by Ek Type (SIL Open Font License).

[MIT License](LICENSE)

## Publishing

[docs/store](docs/store/README.md) has the Google Play listing text, the answers to Google's questionnaires, screenshots and graphics. The privacy policy the store needs is served at `/privacy.html`.
