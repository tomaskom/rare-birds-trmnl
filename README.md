# Rare Birds · TRMNL OG

A self-hosted Node.js server and web configurator that ports [esp32-ebird-epd](https://github.com/tomaskom/esp32-ebird-epd) to the **TRMNL OG** 7.5" e-paper display (`800×480`, native 2-bit / 4-shade grayscale).

## Features

- **Dynamic 4-Shade E-Ink Base Map (Global, No Map API Key)** — Renders OpenFreeMap vector tiles into the exact minimalist 4-shade aesthetic of the original ESP32 map:
  - **White (`#FFFFFF`)**: Land, title boxes, and species legend background
  - **Light Grey (`#AAAAAA`)**: Ocean, bays, lakes, rivers, parks, forests, and open spaces
  - **Dark Grey (`#555555`)**: Seamless coastline / water edge + major roads only (configurable detail; zero street labels)
  - **Black (`#000000`)**: Live eBird rare bird markers, collision-avoided `A/B/C` labels, title, species key, scale bar, and refresh strip
- **Native TRMNL OG 2-Bit PNG Output** — Pure-JS undithered 2-bit grayscale PNG encoder (`colorType=0, bitDepth=2`), typically **15–30 KB** (well under TRMNL OG's 90 KB limit) with zero headless browser or ImageMagick dependencies.
- **Interactive Web Configurator & Live Preview** — Pan/zoom or search any city in the world, adjust zoom and eBird options, preview the exact 2-bit e-ink PNG before putting it on hardware, and manage multiple profiles.
- **Both TRMNL Integration Paths Built In**:
  - **TRMNL Cloud** — Ready-to-paste URLs for TRMNL's **Redirect** plugin (`/api/trmnl/redirect/:profileId`) and **Alias** plugin (`/api/render/:profileId.png`).
  - **Self-Hosted BYOS + Stock Wi-Fi Captive Portal** — Implements `/api/setup`, `/api/display`, and `/api/log` with overnight bedtime sleep scheduling and a connected devices panel.
  - **Stateless URLs** — `/api/render.png?lat=...&lng=...` and `/api/trmnl/redirect?lat=...&lng=...` work with zero database or volume attached.

## Quick Start (Local)

```bash
cp .env.example .env
# Add your free eBird API key from https://ebird.org/api/keygen to .env
npm install
npm start
```

Open `http://localhost:3000` to configure your map and preview the 2-bit output.

## Deploying to Railway

1. Create a new Railway project from this GitHub repository.
2. Set environment variables in Railway:
   - `EBIRD_API_KEY`: Your eBird v2 API key (required for live sightings; profiles can also override per-display)
   - `DATA_DIR`: `/data` *(optional — attach a Railway Volume mounted at `/data` to persist saved profiles, BYOS devices, and tile cache across deploys; stateless URLs work even without a volume)*
3. Railway detects `railway.toml`, runs `npm start`, and health-checks `/health`.
4. Open your Railway domain in a browser to configure maps and copy your TRMNL URLs.

## Connecting Your TRMNL OG (Including Wi-Fi Setup)

### Option 1: TRMNL Cloud (Playlists + Standard Wi-Fi Setup)
1. Set up your TRMNL OG's Wi-Fi via TRMNL's standard captive portal and pair it on `usetrmnl.com` (ensure firmware **v1.6.0+** for 2-bit grayscale).
2. In your web configurator, copy the **TRMNL Redirect Plugin URL** (`https://<your-railway-domain>/api/trmnl/redirect/<profileId>`).
3. Add TRMNL's built-in **Redirect** plugin (or **Alias** plugin with `/api/render/<profileId>.png`) to your playlist.

### Option 2: Self-Hosted BYOS (Dedicated Display + Stock Wi-Fi Captive Portal)
1. Hold the button on the back of the TRMNL OG for ~5 seconds to launch its built-in Wi-Fi captive portal.
2. Connect to the `TRMNL` Wi-Fi network from your phone or laptop.
3. Enter your Wi-Fi SSID & password, expand **Custom Server**, and paste your Railway base URL (`https://<your-railway-domain>`).
4. Save and reboot. Your TRMNL OG will auto-register under **BYOS + Wi-Fi Setup → Registered BYOS Devices**, where you can assign it any saved map profile and view battery/RSSI telemetry.

## Running Tests

```bash
npm test
```
