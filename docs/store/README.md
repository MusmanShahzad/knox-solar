# Publishing Knox Solar on Google Play

Everything the Play Console asks for, in the order it asks. Files named here are in this folder.

## Before you start

1. A Google Play developer account (a one-time US$25 fee, paid to Google).
2. The signing key: `knox-solar.keystore` and its password. Keep both somewhere safe and private. **Never put them in this repository.** Every future update must be signed with the same key.
3. A contact email address that you are happy to show publicly on the store page.

### About the name

"Knox" is the inverter maker's brand. An app that uses another company's name can be refused by Google as impersonation, or taken down later if the brand owner complains. The listing below says clearly that the app is independent. If Google refuses it, rename the listing (for example "Solar Ghar for Knox inverters") or get written permission from Knox.

## 1. Create the app

| Field | Value |
|---|---|
| App name | Knox Solar |
| Default language | English (United Kingdom) |
| App or game | App |
| Free or paid | Free |
| Category | House & Home |
| Tags | Solar, Energy, Smart home |

## 2. Store listing

**Short description** (80 characters at most)

> See what runs your house: sun, battery or WAPDA. For Knox hybrid inverters.

**Full description**

> Knox Solar shows, at a glance, whether your house is running on the sun, the battery or WAPDA, and what to expect in the next 24 hours.
>
> It is made for homes with a Knox hybrid inverter and its Wi-Fi plug. Sign in with the same account you use in the Knox app.
>
> WHAT YOU SEE
> • Right now: where the power is coming from and where it is going, in one picture.
> • Ahead: the next 24 hours, hour by hour. When the sun will carry the house, when the battery takes over, and when WAPDA will be needed.
> • Days: each day and week, how much the panels made, how much came from WAPDA and what it cost.
> • Load-shedding: every WAPDA outage, how long it lasted and how the battery coped.
> • Weather: cloud and rain are marked on the chart, so a poor day explains itself.
>
> WHAT IT TELLS YOU
> • Alerts when WAPDA takes over, the battery runs low, the inverter reports a fault, or the panels give less than they used to.
> • Plain advice: the best hours to run the washing machine, iron or water pump on free solar power.
> • How much WAPDA cost you this week, and how much solar saved.
>
> WHAT YOU CAN CHANGE
> • Switch what runs the house (battery first, solar first or WAPDA first) from the phone.
> • See the inverter's battery and charging settings in plain words.
>
> ALSO
> • A home-screen widget.
> • Works with more than one inverter on an account.
> • A demo house, so you can try the app without an inverter.
>
> PRIVATE BY DESIGN
> Your sign-in is stored encrypted. There are no advertisements and nothing is sold. You can delete everything from inside the app.
>
> Knox Solar is an independent app. It is not made or endorsed by Knox. "Knox" is a trademark of its owner.

**Graphics**

| Asset | File | Size |
|---|---|---|
| App icon | `icon-512.png` | 512 × 512 |
| Feature graphic | `feature-1024x500.png` | 1024 × 500 |
| Phone screenshots | `phone-1.png` to `phone-6.png` | 1080 × 1920 |
| Preview video | `knox-solar-intro.mp4` (in the repository: `docs/video/`) | 1920 × 1080, 38 s |

**Adding the video:** Google Play takes a YouTube link, not a file.

1. Upload `knox-solar-intro.mp4` to YouTube. Set it to **Public** or **Unlisted**, turn **monetisation off**, and do not mark it age-restricted.
2. Paste its full address (`https://www.youtube.com/watch?v=...`) in **Store listing, Preview video**.

`knox-solar-intro-vertical.mp4` is the same video for Reels, TikTok, Shorts and WhatsApp status.

YouTube title:

> Knox Solar: is your house on sun, battery or WAPDA?

YouTube description:

> See what runs your house, the next 24 hours, and what WAPDA cost you. For homes with a Knox hybrid inverter. Independent app, not made or endorsed by Knox. https://knox-solar.vercel.app

## 3. App content (the questionnaires)

**Privacy policy:** `https://knox-solar.vercel.app/privacy.html`

**App access:** "All or some functionality is restricted". Tell the reviewer:

> No account is needed to review the app. On the sign-in screen tap "Try the demo": this opens a simulated house with every screen working. A real sign-in needs a Knox inverter and its Wi-Fi plug.

**Ads:** No, the app contains no ads.

**Content rating:** Utility app, no violence, no user-to-user communication, no purchases. Expected rating: Everyone.

**Target audience:** 18 and over. Not designed for children.

**News app:** No. **COVID-19 app:** No. **Government app:** No. **Financial features:** None. **Health:** None.

**Data safety**

| Question | Answer |
|---|---|
| Does the app collect or share user data? | Yes |
| Is all data encrypted in transit? | Yes |
| Can users ask for their data to be deleted? | Yes: in the app under Settings, Account, "Delete my data" |
| Deletion web address | `https://knox-solar.vercel.app/privacy.html` |

Data types to declare:

| Type | Collected | Shared | Required | Why |
|---|---|---|---|---|
| Approximate location | Yes, only if the user chooses | No | Optional | App functionality (weather forecast) |
| User IDs (Knox username) | Yes | No | Required | App functionality, account management |
| Other user-generated content (questions on the Ask page) | Yes, processed and not kept | No | Optional | App functionality |
| Device or other IDs (notification token) | Yes | No | Optional | App functionality (alerts) |

The app asks for Bluetooth and nearby Wi-Fi permission to set up the inverter's Wi-Fi plug. The Wi-Fi name and password go straight to the plug and are never collected, so there is nothing to declare for them. `BLUETOOTH_SCAN` is marked `neverForLocation`. The QR code is read by Google's code scanner, which needs no camera permission; Google's page on ML Kit data disclosure says what that library itself reports.

Precise location, contacts, photos, files, payment details and advertising IDs are not collected. No data is used for advertising or analytics.

**Account deletion:** the app lets people create an account, so Google asks where an account can be deleted. Give the in-app path above and the privacy page address.

## 4. Upload the release

1. In the Play Console go to **Testing, Internal testing** and create a release.
2. Choose **Play App Signing** when asked, and upload `knox-solar-<version>.aab`.
3. Release notes:

   > First release. See what runs your house (sun, battery or WAPDA), the next 24 hours, your days and weeks, load-shedding and alerts.

4. Add your own email as a tester, install from the link Google gives you, and check it on your phone.
5. A new personal developer account must run a **closed test with at least 12 testers for 14 days** before Google allows production. Add family and friends as testers under **Closed testing**.
6. When that is done, **Promote release** to Production.

## 5. Every later update

Raise `versionCode` and `versionName` in `scripts/android-customize.mjs`, build the bundle with the same key, and upload it as a new release.

```bash
cd android && ./gradlew bundleRelease
```

## iPhone

Not prepared here: an iPhone build needs a Mac with Xcode and an Apple developer account (US$99 a year).
