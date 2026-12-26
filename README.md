# Knox Solar

**See whether your house is running on solar, battery or WAPDA, and how long the battery will last.**

An Android app and website for homes with a Knox hybrid inverter.

<p>
  <img src="docs/now.png" width="240" alt="Now: the battery lasts until 10 pm tonight">
  <img src="docs/wapda.png" width="240" alt="On WAPDA since 9:55 pm, with a red header">
  <img src="docs/days.png" width="240" alt="Days: what WAPDA cost in 7 days">
</p>

> **This is an independent app. It is not made or endorsed by Knox.** It uses the same online service as the Knox inverter app, unofficially, and could stop working if that service changes.

## What it does

- **Tells you what matters first.** "Battery lasts until 10 pm tonight. Use about 350 W less and you can stay off WAPDA."
- **Shows your battery like a water tank.** The sun fills it, the house drains it, and red stripes mark when WAPDA takes over.
- **Tells you when to run heavy things,** like the AC, iron or water pump, using the weather forecast for your city.
- **Shows what WAPDA costs you** and what used the most electricity.
- **Sends alerts** when WAPDA takes over, the battery is running low, or the inverter is overloaded.
- **Has a home-screen widget** with big pictures: a sun, a battery or an electricity tower, plus the battery percentage.

<img src="docs/widget.png" width="420" alt="The widget on solar, on battery and on WAPDA">

## Get started

You need a Knox hybrid inverter that already shows up in the Knox app.

1. **Get the app.** On your Android phone, open [Releases](../../releases) and download the `.apk` file. Open it and allow the install when Android asks. No Android phone? Use the website: **[knox-solar.vercel.app](https://knox-solar.vercel.app)**
2. **Sign in** with your Knox username and password. Or tap **Try the demo** to look around first.
3. **Tap the settings button** at the top right and enter your panel size, battery size and city. Forecasts start working once these are filled in.
4. **Turn on alerts:** open **Alerts**, then **Turn on phone alerts**.
5. **Add the widget:** press and hold your home screen, tap **Widgets**, and choose **Knox Solar**.

## Questions

**Is my Knox password safe?** Your login goes to the server that runs this app, which needs it to watch your inverter while your phone is asleep. It is stored encrypted, but the person running the server could use it. If you would rather not trust someone else's server, [run your own](#run-your-own-server). More in [SECURITY.md](SECURITY.md).

**How do I leave?** In settings, **Delete my data** removes everything the server has about you. Unused accounts are removed after 90 days.

**How fresh is it?** The inverter reports about every 5 minutes. The server checks every 15 minutes, so an alert can come up to half an hour late. The widget updates about every 15 minutes, when Android allows it.

**Alerts or the widget stopped?** On Xiaomi, Oppo, Vivo, Infinix and Tecno phones, allow Knox Solar to run in the background in the battery settings.

**Can it switch things on or off?** No. It only reads your inverter.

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
| `src/planner.ts`, `appliances.ts`, `voice.ts` | Forecast, load detection, wording |
| `src/app.ts` | HTTP API |
| `public/` | The app's screens |
| `native/` | Android widget and notifications |

## Credits

How to talk to the Knox service was learned from [knoxhybrid-monitor](https://github.com/BrAtUkA/knoxhybrid-monitor) (MIT). Weather by [Open-Meteo](https://open-meteo.com). Typeface: Anek Latin by Ek Type (SIL Open Font License).

[MIT License](LICENSE)
