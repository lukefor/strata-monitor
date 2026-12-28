# Strata Monitor

Live Strata server stats in [OpenChamber](https://github.com/openchamber/openchamber)’s **Work Status** sidebar. No runtime dependencies.

![Strata Monitor Work Status sidebar](docs/screenshots/sidebar.png)

## Features

- GPU Core, VRAM, GPU Power, CPU, NVMe, PCIe and RAM rows.
- Sparklines use the history arrays Strata actually returns; RAM falls back to a usage bar when no history is available.
- Combined NVMe and PCIe bandwidth rates, current prompt tok/s with ETA, and coloured server state.
- A 2-second sidebar refresh with a short service cache.

## Setup

1. In OpenChamber, open **Settings → Extensions** and add this folder.
2. Set **Server URL** to your Strata server, such as `http://127.0.0.1:8080`, and add a full inference API key.
3. Approve the local service, then open **Strata** in the Work Status sidebar.

The service prefers Strata’s full `/metrics` response and falls back to `/v1/telemetry` for read-only telemetry keys.
