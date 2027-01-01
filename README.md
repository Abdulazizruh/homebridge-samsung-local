<p align="center"><img src="assets/icon.png" width="120" alt="Samsung Local"></p>

# homebridge-samsung-local

<p align="center">
<a href="https://github.com/homebridge/homebridge/wiki/Verified-Plugins"><img alt="verified by homebridge" src="https://badgen.net/badge/homebridge/verified/purple"></a>
<a href="https://www.npmjs.com/package/homebridge-samsung-local"><img alt="npm version" src="https://badgen.net/npm/v/homebridge-samsung-local"></a>
<a href="https://github.com/Abdulazizruh/homebridge-samsung-local/actions/workflows/ci.yml"><img alt="tests" src="https://github.com/Abdulazizruh/homebridge-samsung-local/actions/workflows/ci.yml/badge.svg"></a>
<br>
<a href="https://www.npmjs.com/package/homebridge-samsung-local"><img alt="downloads a month" src="https://badgen.net/npm/dm/homebridge-samsung-local"></a>
<a href="https://www.npmjs.com/package/homebridge-samsung-local"><img alt="total downloads" src="https://badgen.net/npm/dt/homebridge-samsung-local"></a>
<br>
<a href="https://github.com/Abdulazizruh/homebridge-samsung-local/stargazers"><img alt="stars" src="https://badgen.net/github/stars/Abdulazizruh/homebridge-samsung-local"></a>
<a href="https://github.com/Abdulazizruh/homebridge-samsung-local/issues"><img alt="open issues" src="https://badgen.net/github/open-issues/Abdulazizruh/homebridge-samsung-local"></a>
<a href="LICENSE"><img alt="license" src="https://badgen.net/npm/license/homebridge-samsung-local"></a>
<br>
<a href="https://github.com/Abdulazizruh/homebridge-samsung-local/commits/main"><img alt="last commit" src="https://badgen.net/github/last-commit/Abdulazizruh/homebridge-samsung-local"></a>
<br>
<a href="https://nodejs.org"><img alt="node" src="https://badgen.net/npm/node/homebridge-samsung-local"></a>
<br>
<a href="#matter-optional"><img alt="Matter: supported, alone or beside HomeKit" src="https://badgen.net/badge/Matter/supported%2C%20alone%20or%20beside%20HomeKit/blue"></a>
<a href="https://github.com/homebridge/homebridge/wiki/Verified-Plugins"><img alt="HomeKit" src="https://badgen.net/badge/HomeKit/supported/blue"></a>
</p>

Local, cloud-free control of Samsung appliances from Apple Home: air conditioners, washers with their status, a cycle-finished notice and control of course and settings, and TVs with the Control Centre remote.

| | |
|---|---|
| **No SmartThings API** | **No SmartThings account sign-in, token, API or subscription.** Not built on SmartThings OAuth: the plugin never signs in to Samsung, so it works even where the SmartThings API is not offered. No Home Assistant, no HACS, no MQTT |
| **At home** | **Works from the first minute** on your home network: Apple Home → Homebridge → the appliance, directly |
| **Optional: names from SmartThings** | **Not needed, and the plugin never depends on it.** If you have many appliances, a SmartThings token you create yourself can be used **once** to bring their names and rooms over automatically, instead of typing them. Nothing is controlled through it. See [Names from SmartThings](#names-from-smartthings-optional) |
| **Matter (optional)** | Beside HomeKit, for **Google Home, Alexa, SmartThings and Home Assistant** too, through Homebridge 2's Matter. HomeKit stays exactly as it is until you choose otherwise. See [Matter](#matter-optional) |
| **Away from home** | **From the first day** with an Apple home hub at home: **Apple TV, HomePod or HomeView**. Control and notifications, like any Apple Home accessory |

<sub>Air conditioners and washers only need to be on your Wi-Fi, which Samsung sets up once with its SmartThings app when the appliance is installed. TVs need nothing: choose "Allow" on the TV once.</sub>

[العربية](README.ar.md)

> **Status: 2.0.35.** Running daily in one home on five air conditioners from two model families (`ARTIK051_PRAC_20K` and `TP1X_DA-AC-RAC-01001`), one washer (`WA80F16B9CYL`) and four TVs (`UA55KU7000`, `QA50Q60D`, `QA65QN70F`, `QA75QN85D`), with Homebridge in Docker on a Raspberry Pi. The plugin shows the features your own appliance reports, so the result depends on the target appliance. See [What has been tested](#what-has-been-tested).
> Unofficial project. Not affiliated with, endorsed by or supported by Samsung.

## What it does

| | |
|---|---|
| Account | **None.** No SmartThings account, token, API or subscription: the plugin talks to each appliance on your home network only. The appliance just has to be on your Wi-Fi, which is usually done once with the SmartThings app when it is installed, and stay registered there. TVs need no SmartThings at all: you choose "Allow" on the TV once |
| Away from home | **Yes, with an Apple home hub** (an Apple TV, a HomePod or a HomeView) at home, as for any Apple Home accessory: control and notifications work from anywhere, from the first day. The remote like Apple TV in Control Centre works on the home network only |
| Connection | Air conditioners and washers: CoAP over DTLS on the LAN. TVs: the TV's own local remote-control channel |
| Engine | You choose one in the settings. **JavaScript**: nothing to prepare. **Python**: the [`smartthings-local`](https://github.com/QuiteYellow/SmartThings-Local) library in a private environment. Both do the same job; each appliance shows its measured command response time with the engine in use, so you can compare them on your own appliances |
| Setup | Press **Scan the network** in the plugin settings and tick what to add, or enter one IP or MAC address and press **Test & discover** |
| Identity | Each appliance is keyed on its own stable device ID, so a new IP address never creates a duplicate. An air conditioner or washer whose address changes is found again by itself |
| Names | Each appliance found gets a name to start from, with where it comes from: its earlier name in this plugin, its name and room in SmartThings (with the [optional import](#names-from-smartthings-optional)), its name in `homebridge-smartthings-oauth` (same ID, read only), its own name (TVs), or a numbered suggestion such as "Air conditioner 1". The scan shows what each one is doing now (on, mode, set temperature) to tell which is which. Only a name you type is remembered (in the scan, when adding by hand, or with the pencil): it is kept after the appliance is removed, so it comes back with it. A suggestion left as it is ("Air conditioner 1", or a TV's own name) is used but not remembered. Numbered suggestions take the smallest number not in use among the names you have now, so after renaming they start again from 1. "Delete this plugin's data" clears the remembered names too |
| Updates | Push (CoAP Observe) where the appliance supports it, reading every 5 s by default as fallback (4 s at least) |
| Works offline | Yes, after the one-time setup below |
| Runs beside | `homebridge-smartthings-oauth` and any other plugin, without touching their files |

### Supported appliances

| Appliance | Level | Notes |
|---|---|---|
| Air conditioners (incl. WindFree; `ARTIK051_PRAC_20K`, `TP1X_DA-AC-RAC-01001`) | **Tested on real units** | Full HomeKit accessory, mapped from LocalThings' data |
| Washers | **Tested on one washer**, control included | A tile that shows the cycle running and the time remaining, a sensor that turns on when the cycle ends (for notifications), power and energy in Eve. Trial, on by default: a sensor for each stage (washing, rinsing, spinning) and a drum clean sensor. Optional: progress, child lock status, fault alert, and an unload reminder every half hour while the washing stays inside. The cycle is started at the appliance; nothing is sent to it unless you tick a [control](#washer-control), which is off by default and was tried on one top loader |
| Samsung TVs (Tizen, 2016 and later) | **Tested on four TVs** | Paired once from the settings page while you stand in front of the TV (choose "Allow" on its screen). Appears either as a TV tile with the Control Centre remote, or as switches inside the bridge: power, mute, volume |
| Samsung soundbars (IP control) | **Trial since 2.0.32; power, volume, mute and inputs confirmed by one owner on `HW-QS750F`** | Added over the soundbar's IP control, switched on in the SmartThings app. Power as a switch, the volume as a light (off is muted), and a switch for each input you tick. See [Soundbar](#soundbar-trial) |
| Dryers, dishwashers | **Same follow-up, not yet tried on a real one** | Built on the same readings as the washer |
| Second compartment (FlexWash, FlexDry) | **Since 2.0.25. Confirmed by an owner on a FlexWash washer; the dryer (FlexDry) not yet on a released version** | An accessory of its own named after the appliance with "Top": its cycle tile and sensors, read only. It appears only on an appliance that reports one |
| Air purifiers, dehumidifiers | **Trial, not yet tried on a real one** | Air quality and humidity as sensors; the filter in the Eve app. Power, fan speed, automatic mode and a dehumidifier's target humidity as trial controls |
| Refrigerators | **Readings confirmed by an owner; the controls are trials** | The temperature of each zone and a contact sensor per door. Setting each zone's temperature, Power Cool and Power Freeze as trial controls. Asked for in the settings (2.0.27): a switch for each ice maker and for Auto Fill, and a group of switches for the Flex Zone and a pantry drawer, one for each setting it offers |
| Robot vacuums | **Trial, not yet tried on a real one** | Battery; the filters in the Eve app. One trial switch: on starts a run, off sends the robot back to its station |
| Ovens, ranges, microwaves, cooktops | **Trial, shown only** | Door, temperature and a "running" sensor; on a cooktop, a sensor for each burner in use and for its timer (2.0.27). Never commanded |
| Any other Samsung appliance | **Whatever it reports that the plugin knows** | Shown the same way; otherwise listed for diagnostics |
| Older air conditioners with only TCP 8888 | **Experimental, not yet tried on a real one** | Paired in the settings with the remote; the same thermostat and fan tiles. See [Older air conditioners](#older-air-conditioners-tcp-8888-experimental) |
| Appliances that refuse the automatic certificate | **Not supported** | Detected and reported with the reason |

Readings are sensors from the first day. Controls of these new types carry the word **trial** in the settings: they are built from recorded appliances of the same families, and none has been confirmed on a real one by this project yet. Each can be removed from Apple Home by unticking it, and each has a **Not working?** button that opens a ready report.

<p><img src="assets/screenshots/options-air-purifier.png" alt="Air purifier options in the plugin settings: the Operation card with power and fan speed, the Sensors card, and the In the Eve app only card with the filter and power and energy" width="320"></p>

An IP address alone is **not** enough for every appliance. Discovery only reports success after it has read the appliance's identity and resources over an authenticated session.

## Before you start

What your Homebridge needs, what the plugin contacts, what has been tried, and what to know if another Samsung plugin is already running.

### Requirements

| Requirement | Detail |
|---|---|
| Homebridge | 2.x (tested on 2.5). 1.8+ is expected to work but is untested |
| Node.js | 22.12 or newer, 24 or 26 (all three are tested on every change) |
| Connection engine | Chosen in the plugin settings. **JavaScript** works as installed and needs nothing else. **Python** needs Python **3.11 or newer** with `venv` and `pip` |
| CPU | 64-bit ARM (Raspberry Pi 4/5 with a 64-bit OS) or x86-64. **32-bit systems are not supported** (no prebuilt packages) |
| Network | The Homebridge host must reach the appliances directly. In Docker use `network_mode: host` |

Preparing the Python engine is described under [First start with the Python engine](#first-start-with-the-python-engine).

### Outbound connections

| When | Where | Why |
|---|---|---|
| Python engine only: first start, and after a plugin update that changes the pins | `pypi.org`, `files.pythonhosted.org` | Download the pinned Python packages. The JavaScript engine downloads nothing |
| Normal operation | none | Only the appliances on your LAN are contacted |
| You press **Scan the network** in the settings | every address of your home network (its /24) and the OCF group address `224.0.1.187`: UDP 5683 for appliances, TCP 8001 for TVs; then one read of each new appliance found | Only when you press the button, never in the background. Nothing is added or stored before you confirm, and nothing leaves your network. |
| An appliance stopped answering (optional, on by default) | every address of the home network it was on (its /24), UDP 5683 | One small question to find the appliance at its new address, at most once every five minutes. Nothing leaves your network. Switch it off under General → "Find an appliance again when its address changes" |
| Samsung TVs | the TV itself, TCP 8001 and 8002; one wake-on-network packet to switch it on, or, when a wake address is set for the TV, one request to that address instead | Local remote-control channel of the TV |
| Samsung soundbars | the soundbar itself, HTTPS on TCP 1516 (its IP control) | Reading and setting power, volume and input |
| Optional: you press **Import and scan** under "Names from SmartThings" | `api.smartthings.com`, HTTPS, read only | Your appliance names and rooms, once, with the token you pasted. Only when you press the button; the token is not stored |

The client certificate is generated on your machine. Its private key never leaves it and is stored with `0600` permissions in `samsung-local/credentials`.

### What has been tested

| Kind of test | Status |
|---|---|
| Unit and simulation tests (159 JavaScript, 25 Python): discovery, state and command translation, units, Auto/Turbo, comfort-mode exclusivity, external changes, reconnect, restart while offline, IP change, independence from the existing plugin, wipe and reinstall | **Pass** |
| Real Homebridge 2.5 run as a child bridge on x86-64: runtime preparation, helper start and stop, retry with backoff, own pairing and cache files, other plugins' files untouched | **Pass** |
| Samsung TVs as a TV tile, on four different TVs, newer and older, one of which does not work with SmartThings: pairing on the TV screen, adding to the Home app, the Control Centre remote (arrows, back, mute, volume with the device's side buttons, inputs) | **Pass** (four TVs: `UA55KU7000`, `QA50Q60D`, `QA65QN70F`, `QA75QN85D`) |
| The remote like Apple TV, on four TVs with an iPhone, an iPad and an Apple Watch: pairing with the four-digit code, buttons, the touch area, typing, deleting and accepting suggestions in the TV's own text fields | **Works, with a known limit**: about one opening in three is delayed by one to five seconds, and the phone may show "Can't Connect" for a moment first. The stability report now counts each opening (see below) |
| Adding an appliance by its MAC address instead of its IP address, on a real home network: the plugin found the address itself | **Pass** |
| ARM64 package availability for the pinned Python packages (Python 3.11 and 3.12) | **Checked** |
| Install from the Homebridge plugin search inside the Docker container on a Raspberry Pi (ARM64, Python 3.12) | **Pass** |
| Discovery, live readings and push updates on real air conditioners | **Pass** on five units across two model families (`ARTIK051_PRAC_20K`, `TP1X_DA-AC-RAC-01001`) |
| Control from Apple Home (power, temperature, fan, modes) | **Confirmed on all five units** |
| Reconnect on real hardware | **Pass**: short drops recover within seconds |
| A washer (`WA80F16B9CYL`, type `DA_WM_TP1_21_COMMON`) | **Confirmed on the real washer**: running state, wash stage, time remaining and the cycle-finished notice. Control tried on it: course, spin, rinse, water temperature, water level, wash time, Super Speed, Eco Bubble, start, pause and cancel |
| Both engines on the same six appliances (five air conditioners and the washer) | **Pass**: both connect to all six and receive push updates. In a start-up comparison Python connected about one second sooner |
| A command refused with 4.00 and asked once more | **Confirmed on a real air conditioner**: accepted on the second ask |

**It depends on your appliance.** Each model reports its own set of features. Use "Test & discover" in the settings: the table it shows is what your own appliance reports, and that is what appears in Apple Home.

### Appliances known to work

| Kind | Model | What is confirmed | Reported by |
|---|---|---|---|
| Air conditioner | `ARTIK051_PRAC_20K` | Power, modes, temperature, fan speeds with Auto and Turbo, swing up and down and left and right, WindFree, Fast, display light, power use | the maintainer (two units) |
| Air conditioner | `TP1X_DA-AC-RAC-01001` | Power, modes, temperature, fan speeds with Auto and Turbo, Eco (the unit's Smart mode), power use | the maintainer (three units) |
| Washer | `WA80F16B9CYL` (`DA_WM_TP1_21_COMMON`) | Running state, stage, time remaining, cycle finished, water and energy used; control of course and settings | the maintainer |
| TV | `UA55KU7000`, `QA50Q60D`, `QA65QN70F`, `QA75QN85D` | Power, inputs, volume, the Control Centre remote of the TV tile | the maintainer |

**TVs: what was tried, part by part.** Each part is its own row, so a TV that has one is not taken to have the others.

| Part | Tried on | Result |
|---|---|---|
| TV tile: power, inputs, volume, the Control Centre remote | Four TVs: `UA55KU7000`, `QA50Q60D`, `QA65QN70F`, `QA75QN85D` | Works |
| The remote like Apple TV: buttons and the touch area as swipes | All four TVs | Works |
| The touch area as a pointer | The three newer TVs: `QA50Q60D`, `QA65QN70F`, `QA75QN85D` | Works; the 2016 `UA55KU7000` shows no pointer, so the choice is greyed out on older models |
| Typing from the iPhone in the TV's own text fields | All four TVs | Works |
| The remote opens at the first choice | All four TVs, by hand | About two openings in three. From 1.16.0 the stability report counts it for every TV |


**Add yours.** If your appliance works, open [My appliance works](https://github.com/Abdulazizruh/homebridge-samsung-local/issues/new?template=appliance-works.yml); if something does not, [Something does not work](https://github.com/Abdulazizruh/homebridge-samsung-local/issues/new?template=something-wrong.yml). The **stability report** in the settings ("Stability, last 7 days" → Download the report) gives a week of figures for each appliance (connection losses, short pauses, commands and how long they took to answer) and, for each TV with the remote like Apple TV, how each opening went: at the first choice, after a short wait, or after choosing the TV again, how long it took to be ready on the phone, and how fast the first press reached the TV. It names each one by kind, number and model only.

### Moving from the existing plugin

See [docs/MIGRATION.md](docs/MIGRATION.md). Apple Home automations do **not** move automatically.

### Testing beside LocalThings

An appliance may accept only one local connection at a time. If LocalThings (or another local integration) is connected to the same appliance, discovery can time out or both sides can keep dropping. For a clean test, disable that appliance's entry in LocalThings first, then discover it here. This plugin never stops another integration and never changes anything in SmartThings.

Keep appliances registered in the SmartThings app: an appliance removed from SmartThings resets its Wi-Fi settings.

## Install and first start

Install the plugin, choose the connection engine, and bring the bridge into Apple Home. The steps below follow that order.

### Install

Search for **Samsung Local** in the Homebridge **Plugins** tab and install.

Or, in the Homebridge terminal:

```sh
cd /var/lib/homebridge
npm install --save homebridge-samsung-local
```

Then restart Homebridge.

### First start with the Python engine

This applies to the Python engine only; the JavaScript engine needs nothing more. The **official Homebridge Docker image (Ubuntu 24.04 based) already contains Python 3.12, pip and venv**, so nothing extra is needed there. The older Ubuntu 22.04 variant of the image ships Python 3.10, which is too old.

On first start the plugin creates a private Python environment in `<homebridge storage>/samsung-local/venv` and downloads pinned packages into it (about 32 MB). It runs as the Homebridge user, needs no root, and installs nothing system-wide. Nothing is installed during `npm install`.

Press **Prepare now** in the plugin settings if the Python runtime is not ready yet. When it is, the settings page shows the runtime as ready, and the log says `Engine: Python` at every start.

### Set up

1. Open the plugin settings and choose the connection engine. JavaScript works straight away. With Python, press **Prepare now** if its runtime is not ready yet.
2. Add your appliances, in either of two ways:
   - **Automatic scan:** press **Scan the network**. The plugin looks once across your home network, reads what each appliance it finds is, and lists them. Tick the ones you want and press **Add selected**. A TV asks for one approval on its screen first. Appliances already in your list are shown as added and left alone.
   - **By hand:** enter the appliance IP address, or its MAC address, and press **Test & discover**.
3. Added by hand: right under the address field, give it a name (optional) and tick what should appear in HomeKit. The table of functions the appliance reports is under that.
4. Press **Add to configuration**.
   A TV asks for one more step before that: press **Pair with the TV** and choose "Allow" on the TV screen.
5. On the plugin card open **⋮ → Bridge Settings** and enable the **child bridge**. Restart, then scan the child bridge's own QR code in the Home app.

The settings page shows these steps with a tick beside each one that is done, the version, the engine in use and how many appliances are connected.

Once everything is set up, the page opens on your appliances: each row says what it is doing now (on, mode and set temperature, or off), and adding, general settings, the engine and delete fold to one line each, opened with a tap.

<p><img src="assets/screenshots/settled-page.png" alt="The plugin settings page on a real setup of five air conditioners, a washer and three TVs: each row says what the appliance is doing now, and the stability report, adding, general settings, Matter and the engine are each folded to one line" width="360"></p>

**Changing the tiles of an air conditioner or a washer needs no restart.** Open its options, tick or untick, and press **Update configuration**: the page says which tiles will be added and which removed, and applies them once you confirm. A tile removed leaves its room and the automations that use it. Names, appliances added or removed, the look of a group's switches, TV options and the engine still apply at the next restart of the child bridge.

<p><img src="assets/screenshots/setup-page.png" alt="The plugin settings page: the version and connection badges, the setup steps with what is done, the connection engine, and the Python runtime" width="360"></p>

## General settings

Set once, before adding appliances; they apply to every appliance.

Under the list of appliances, for the whole plugin:

| Setting | What it does |
|---|---|
| **Polling interval (s)** | How often each appliance is read. A change made with the remote appears within this time when the appliance sends no push update. Minimum 4 seconds, 5 recommended: one reading takes one to two seconds, and a command waits behind a reading in progress. |
| **Use push updates** | The appliance tells the plugin about a change itself, so it shows at once. On by default. |
| **Find an appliance again when its address changes** | When an appliance stops answering for a while, the plugin sends one small question to every address of your home network (the /24 it is on) to see where it went, at most once every five minutes. Nothing leaves your network. Switch it off to keep to the address you entered. |
| **Air conditioners in Apple Home** | One choice for every air conditioner; only the look changes, the commands stay the same. **Air conditioner** (a new setup): fan speed (0 % is Auto), filter and humidity appear inside its page, each where the unit has it, and up-and-down swing on the fan tile beside the speed. **Thermostat**: the page shows the mode and the temperature only. The separate tiles chosen for each air conditioner stay either way. Air conditioners from an earlier version stay thermostats until you choose Air conditioner: changing it replaces the main tile, and automations and scenes that use it then need picking again. See [An air conditioner in Apple Home](#an-air-conditioner-in-apple-home). |
| **Delete this plugin's data** | Deletes only the `samsung-local` folder: certificate, cached readings, remembered names, the list imported from SmartThings and the Python runtime. Switch the plugin's child bridge off first; the settings refuse while it runs. Your saved settings, other plugins, the appliances and SmartThings are not touched. See [Remove](#remove). |

<p><img src="assets/screenshots/general-settings.png" alt="General settings in the plugin settings: polling interval, push updates, finding an appliance again when its address changes, and deleting this plugin's data" width="360"></p>

## Adding appliances

Each appliance is added once, by a scan of your home network or by its address.

### Automatic scan

Tested on a real home network: five air conditioners, a washer and a TV answered in one scan.

**Start.** The "Add an appliance" card offers both ways. **Scan the network** looks once, for about 15 seconds.

<p><img src="assets/screenshots/scan-start.png" alt="The Add an appliance card: automatic scan with its button, and adding by hand with an address" width="360"></p>

**Result.** Each appliance that answered is listed with its address. The ones already in your list are marked "Already added" and left alone. The line above the list says how many addresses are alive on the network and how many answered as appliances and TVs.

<p><img src="assets/screenshots/scan-result.png" alt="Scan result: one TV, five air conditioners and a washer, all marked Already added" width="360"></p>

**A new appliance.** A new one is read, shown with its kind and model, and ticked as "Ready to add". Press **Add selected**; its name and options are then under its row in the list. (Example row added to the picture above.)

<p><img src="assets/screenshots/scan-found.png" alt="Scan result with one new air conditioner ticked as Ready to add and the Add selected button" width="360"></p>

Running as a child bridge gives this plugin its own HomeKit pairing, its own QR code and its own cache files. Accessories are named exactly as you type them, so pick names that differ from the ones your existing plugin uses. Seeing the same appliance twice (once per bridge) during a trial is expected.

### Names from SmartThings (optional)

Only to name your appliances and match them with what the scan finds, once. If you already named many appliances in SmartThings, their names and rooms come over and you need not type them again. Nothing is controlled through SmartThings, and the plugin does not connect to it again after the import. You do not need it to use the plugin.

It is a separate bar in "Add an appliance", closed until you open it:

<p><img src="assets/screenshots/smartthings-closed.png" alt="The closed bar: Your appliance names from SmartThings, optional" width="360"></p>

1. Press the button under step 1. On an iPhone or iPad it is **Open the tokens page in Safari**: the address is handed to the system, which opens `account.smartthings.com/tokens` in Safari as if typed. On other devices, or when the system does not take it, it is **Open the SmartThings guide**: SmartThings' own guide to personal access tokens opens, and you press its link `account.smartthings.com/tokens` there. Sign in with your Samsung account if it asks, and press **Generate new token**.
2. In the form, give the token any name and tick the read permissions only: **List all devices** and **See all devices**, and for room and place names **See all locations** (optional).
3. Create the token, copy it, paste it in the settings and press **Import and scan**.

Reached by a link, the tokens page can end in Samsung's error page (403) when the browser is already signed in to Samsung; the same address opens when pasted in a new tab. This is Samsung's side and the plugin cannot change it, so the help under the button keeps the direct address, as a link and with a copy button.

The token is used once for these reads and then forgotten: it is not saved in a file and does not appear in the log. It ends by itself after 24 hours, and you can delete it on the same page after the import.

<p><img src="assets/screenshots/smartthings-import.png" alt="Names from SmartThings, optional: its goal, three steps, the token field and how the token is handled" width="360"></p>

What is kept is the list itself (names, rooms, models, IDs), in the plugin's folder on your own Homebridge and sent nowhere: any later scan matches against it, so an appliance that was off shows up later without connecting to SmartThings again. A later import is joined with the kept list. "Forget the import" deletes it, and so does deleting the plugin's data.

**A bar shows where the work is**, in four stages: connect to SmartThings, import, scan the network, match. A later scan runs on the network only.

<p><img src="assets/screenshots/smartthings-progress.png" alt="The progress bar in four stages: Connect and Import done, Scan running with the appliance being read, Match next" width="360"></p>

**The result stays on the page.** A new scan adds to it and never clears it: what was found stays with its match, even when it does not answer the next time, and what is found now is marked "found now". The lines are grouped by what you decide:

- **New: added with their names.** Ticked, with the name and room from SmartThings and how it was matched: by the appliance's own ID (tested in a real home on five air conditioners and a washer), by model, or by your own pick from the names left over.
- **Already in your list, named differently in SmartThings.** Tick "Use the SmartThings name" for the ones you want; untouched, your name stays.
- **Already in your list: nothing to do.** Folded.
- **In SmartThings only: did not answer.** **Search for it** looks for that one appliance only, up to three times, and stops when it is found. **Watch for them** keeps looking for a few minutes: switch the appliance on and it shows up by itself. With what to check (power, the same home Wi-Fi, a TV in standby). **Ignore it** sets aside an appliance that is not in this home, such as a screen at the office: it is remembered, and if it answers on this network one day it shows up like any other. An ignored appliance, or one in another SmartThings place, is matched by its own ID only: a second appliance of the same model at home never takes its name.
- Appliances in another SmartThings place, such as an office, and cloud-only ones (sensors, hubs) are folded into one line each.

One bar under the list decides: **Apply selected**, **Select all**, **Clear all**.

<p><img src="assets/screenshots/smartthings-result.png" alt="The result after the scan: a new appliance ticked with its SmartThings name, an appliance named differently with its tick, the folded group with nothing to do, one appliance that did not answer with Watch for them and Search for it, and the decision bar" width="360"></p>

**Searching for one appliance.** Press **Search for it** on its line: a small bar shows the attempts on that line only, with Stop, and everything else stays where it is.

<p><img src="assets/screenshots/smartthings-match.png" alt="A search running for one appliance that did not answer: its own small progress bar with Stop, the rest of the result unchanged" width="360"></p>

A name from SmartThings is a name you gave, so it is remembered like one you type.

**Subject to Samsung's policies.** This import uses Samsung's SmartThings service, so it is subject to Samsung's terms and policies. Samsung may change or limit access with these tokens at any time; it has announced that from 15 December 2026 they need a paid SmartThings API plan. The rest of the plugin does not depend on it.

A static DHCP lease for each appliance is recommended. An air conditioner or washer whose address changes is found again by the plugin. To set an address yourself, press **Change IP** beside the appliance, enter the new one and press **Test & discover**: the existing entry is updated.

### Your appliances in the settings

The settings list your appliances by kind: air conditioners, laundry, TVs, and the newer kinds. Each appliance is one line with its name and state. Only the arrow at the line's edge opens it, so a finger scrolling down the page cannot press anything by mistake. A group can be folded from its title.

<p><img src="assets/screenshots/devices-list.png" alt="The appliance list grouped by kind: air conditioners with their power and connection, the washer, and TVs marked linked to Homebridge" width="320"></p>

The open card holds everything for that appliance: its name with a pencil to rename it in place, address, energy, Options, Change IP, Diagnostics, On, and Remove, which asks twice. A change inside the options is not saved until you press Save or Update; until then a bar at the bottom says so, with Undo.

<p><img src="assets/screenshots/device-card.png" alt="An opened appliance card with its buttons, and below it the bar for changes not saved yet, with Undo and Save" width="320"></p>

### Older air conditioners (TCP 8888, experimental)

Samsung air conditioners from about 2016 to 2018 may offer only an older interface on TCP 8888. The settings say so when you check one, and offer to pair it:

1. Switch the air conditioner off with its remote, then press **Ask for the token**.
2. Switch it on with its remote within 60 seconds: it hands its token to the plugin.
3. Add it as usual. It appears with the same thermostat and fan tiles as any air conditioner, and is marked **Experimental support**.

The automatic scan lists such a unit too, as a possible older air conditioner with a **Pair** button. This first version works the basics: power, mode, temperature and fan speed. What else the unit reports is listed in the settings and added once the basics are confirmed.

What to know:

- **Experimental, in the official release:** built from the protocol several independent projects describe the same way, tested here against a stand-in unit, and not yet on a real one. We improve it together: **Report a problem** opens a ready report, and the Diagnostics file helps most.
- **It never affects your other appliances:** it runs on its own, in the plugin's process, for these units only (they speak an old TLS version, allowed for them alone). It works the same with either engine.
- **Pairing needs TCP 8889 on the Homebridge machine** (host networking), where the unit sends its token. The token is kept with the plugin's credentials, never in the settings or the log.
- **The certificate:** the plugin first offers a certificate of its own. Older projects ship a client certificate issued by Samsung; this plugin does not, since nothing allows passing it on. If a unit refuses the plugin's certificate, the settings take the path to a certificate file of your own, under **Certificate file of your own**.
- **Coming from an earlier plugin:** if another plugin on the same Homebridge already works the unit, the pairing card offers **Take over from the earlier plugin**: its token and a copy of its certificate file, read only. The copy stays in this plugin's folder, so the unit keeps working here after the earlier plugin is removed. Run the unit from one of the two plugins, not both.
- **What your air conditioner supports:** many of these units do not say which modes and fan speeds they have. When yours does not, the pairing card asks two things you can read off its remote: **Cooling only** (the default, so Heat is not offered) or **Cooling and heating**, and how many fan speeds (2, 3 or 4, plus Auto). Or press **Find out what my air conditioner supports** (experimental): with the unit on, the plugin sets each mode and fan speed for a moment, keeps what the unit accepts, then puts it back as it was; it beeps a few times over about half a minute. A unit that states its own modes and speeds is shown as it states them, with no question.
- **The official way:** Samsung's way to control an air conditioner from a phone is the SmartThings app. Some of these older units are not supported there, which is why this option exists.

## Each appliance

Every appliance has its own options. Press **Options** under it in the plugin settings: they open right there, under the appliance. Tick what you want to see in Apple Home, then press **Update configuration**. The options sit in up to three cards, always in this order: **Operation** (power, modes and settings), **Sensors** (readings), and **In the Eve app only**. Only the functions your own appliance reports are offered. A part you switch off is removed from Apple Home; the rest stays as it is.

A name is changed in place with the pencil beside it. **Remove** asks to be pressed twice.

Under the options, **What the appliance reports** lists every function and reading the plugin knows: whether your appliance has it, whether the plugin uses it, where it shows, and its value now. Below that, **Reported but not used yet** lists the parts your appliance reports that the plugin does not use. If you need one of them, [open an issue](https://github.com/Abdulazizruh/homebridge-samsung-local/issues) with the **Diagnostics** file of that appliance (addresses, IDs and keys are removed from it), and it can be added, as the outdoor temperature and the filter alert were.

### Air conditioner

#### Air conditioner options

Fan tile, mode switches, WindFree, Fast, Quiet, Light Display, left-right swing switch (optional), humidity, filter alert, outdoor temperature, filter, power and energy.

The filter, and power and energy, show in the free **Eve** app and other HomeKit apps, not in Apple Home: Apple Home has no tile for them. The settings keep them in their own card, "In the Eve app only", each marked Eve, so a part that does not show in Apple Home is not mistaken for a fault. With the Air conditioner look the filter and its life also show inside the air conditioner's page in Apple Home, whatever that box says; the box adds only the separate filter for Eve. The left-right swing switch sits right under the fan tile.

**Temperature step in Apple Home**: how far the dial moves. The dial moves a whole degree, in HomeKit and over Matter. A unit in Celsius that takes half degrees offers a choice: a whole degree (the default) or half a degree, as the device; it applies at once, with no restart. A unit that takes whole degrees only, or works in Fahrenheit, shows one line saying why there is nothing to choose. The value sent is always one the unit takes.

<p><img src="assets/screenshots/options-air-conditioner.png" alt="Air conditioner options in the plugin settings: the Operation card, the Sensors card, and the In the Eve app only card" width="320"></p>

#### An air conditioner in Apple Home

Its main tile is chosen once for every air conditioner, under General settings → **Air conditioners in Apple Home**:

- **Air conditioner** (the default for a new setup): power, Cool / Heat / Auto and the target temperature, with fan speed, the filter (whether it needs cleaning, and its life left) and humidity inside the same page, each where the unit has it. Tapping the tile switches the unit on or off; holding it opens the page. Up-and-down swing is on the fan tile, beside the speed (a switch of its own when the fan tile is off): Apple Home's tap on a tile repeats the last on/off control used in its page, seen on real units and on Sensibo's, so a swing inside the page would turn a tap meant for power into a swing.
- **Thermostat**: the mode and the temperature, as in the picture below. Tapping the tile opens it.

The same commands go to the unit either way: fan speed 0 % is Auto and never switches it off, the temperature moves in the unit's own step (one degree on the units on record), and left-and-right swing has its own switch, ticked per air conditioner. A tap that reaches a switched-off unit as swing switches it on, with one beep. The separate tiles below stay as chosen for each air conditioner.

The thermostat: target temperature, current temperature, humidity and the mode.

<p><img src="assets/screenshots/ac-thermostat.png" alt="Air conditioner in Apple Home: target temperature, current temperature, humidity and mode" width="280"></p>

The parts of the same air conditioner. Each one can be switched off in the plugin settings.

<p><img src="assets/screenshots/ac-parts.png" alt="The parts of one air conditioner in Apple Home: thermostat, fan, Fast, filter alert, humidity, outdoor temperature, Purify, WindFree and Light Display" width="420"></p>

In the free **Eve** app the same air conditioner also shows what Apple Home has no tile for: power now and energy total on the thermostat, and the filter (whether it needs cleaning, and how much of its life is left).

<p><img src="assets/screenshots/eve-ac.png" alt="An air conditioner in the Eve app: consumption 714 W, total consumption 8,102.22 kWh, filter change not needed, filter life 82 percent" width="420"></p>

One accessory per air conditioner, holding these services (each only if the appliance reports the function, and each can be switched off per appliance):

| Function | HomeKit service | Shown in | Notes |
|---|---|---|---|
| Power, Cool / Heat / Auto, target and current temperature | Air conditioner (heater-cooler) or Thermostat, as chosen in General settings | Apple Home | Celsius. Range and step come from the appliance. The air conditioner page also holds fan speed, filter and humidity |
| Dry, Purify (fan only) | Two switches | Apple Home | HomeKit thermostats have no state for these modes. Purify is the unit's fan only mode, named as SmartThings names it |
| Fan speed Low / Medium / High / Turbo | Fan slider (4 steps) | Apple Home | |
| Fan **Auto** | A dedicated switch, the fan "Auto" control, and 0 % on the slider | Apple Home | The slider shows Auto as 0 % |
| Fan **Turbo** | Dedicated switch (and the top slider step) | Apple Home | |
| Swing | Fan oscillation; and a left-right swing switch (optional, off by default) | Apple Home | With the Thermostat look, the fan tile's oscillation is on/off. With the Air conditioner look it is up and down only (a "Swing U-D" switch when the fan tile is off), and the left-right switch moves left and right only; each leaves the other axis as it is |
| WindFree, Fast, Quiet (optional: Sleep, Eco, Comfort, 2-Step, wind follows / avoids people) | Switches | Apple Home | One comfort mode at a time, as on the appliance. Eco is the unit's Smart mode, named as SmartThings names it (seen on a real unit) |
| Light Display | Light | Apple Home | On/off only. Brightness is not available locally |
| Humidity | Humidity sensor | Apple Home | Hidden while the appliance reports 0 |
| Filter | Filter maintenance; and inside the air conditioner page | Eve and other HomeKit apps; Apple Home inside the air conditioner page | Change indication and remaining life. Apple Home does not show the separate service type |
| Outdoor temperature (optional, off by default) | Temperature sensor | Apple Home | From the outdoor unit's own sensor. It is updated only while the unit runs, and then reads warmer than the weather (the unit's own heat: 28 °C off, 37 °C running, seen on a real unit). Switched off, it keeps the last reading. A sign of how the outdoor unit works, not the weather |
| Filter alert (optional, off by default) | Occupancy sensor | Apple Home | On while the filter needs cleaning: a notification and an automation trigger. Off again once the filter is cleaned and its counter reset. Apple Home calls its state "detected" and may count it in the room's occupancy; it has nothing to do with people, so leave it out of automations that are meant to follow people |
| Beep, Auto Clean | Switches (off by default) | Apple Home | |
| Power now (W), energy total (kWh) | Eve characteristics on the main tile (thermostat or air conditioner) | Eve-compatible apps and the plugin settings page | Apple Home has no power or energy type. No misleading sensor type is used |
| Alarms / error codes | — | Plugin settings page and log | |
| Voltage, current | — | — | Not reported by the air conditioners on record |
| Motion / occupancy | — | — | No known local resource carries the detection result |
| Everything else the appliance reports | — | "Reported but not used yet" in the settings, and the Diagnostics download | Redacted. Ask for a part you need in an issue, with the Diagnostics file |

Behaviour rules:

- Turning **off** WindFree, Fast or Quiet never powers the air conditioner off, and turning off a mode that is not active does nothing.
- The fan tile cannot power the air conditioner off (HomeKit sends "off" when the slider is dragged to zero).
- A command is reported as successful only after the appliance acknowledged it. A refused command shows as failed. If the appliance acknowledges but does not apply a change, HomeKit returns to the real state within seconds.
- Some air conditioners now and then answer a correct command with a refusal (4.00). The plugin asks once more; the log says when this happened and how it ended.
- Switching off from Apple Home shows on every tile of the air conditioner at once.
- One command, one beep: only a real change is sent. Switching on in the mode the unit was left in sends the power command alone, the same request arriving through several tiles is sent once, and a value the appliance already has is not sent again.
- Changes made with the remote or the Samsung app appear in HomeKit.

Differences from `homebridge-smartthings-oauth`: the layout (thermostat + fan + optional-mode switches + light + humidity) is the same idea. The display light has no brightness here.

### Washer

#### Washer options

In three cards, like every appliance: **Sensors** and **In the Eve app only** are explained just below, with a picture of both, and **Control** under [Washer control](#washer-control), with its own picture.

##### Washer sensors

What each tick in the **Sensors** card puts in Apple Home, for notifications and automations:

| Sensor | In Apple Home |
|---|---|
| **Cycle tile with time remaining** | On while a cycle runs, with the time remaining inside it |
| **Cycle finished sensor** | Detected when the cycle has finished. On a washer that announces the end itself, only that announcement turns it on, so a cancelled cycle gives no notice |
| **Stage sensors: washing, rinsing, spinning** | One sensor per stage the washer names, detected only during that stage, for a notice such as "the spin has started" |
| **Drum clean sensor** | Detected while the drum clean runs |
| **Progress tile** | The cycle's progress in percent, shown with a humidity icon, the only Apple Home tile that shows a percentage |
| **Child lock status** | Locked or unlocked, as at the panel |
| **Alert sensor** | Detected when the washer reports a fault |
| **Unload reminder** | Detected every half hour while the washing stays inside after a cycle |
| **Smart Control sensor** | Detected while "Smart Control" is on at the panel, which some washers need before they take a start command |
| **How the cycle tile behaves** | **Tile with countdown**: Apple Home sends an on/off command when the tile is tapped, and the plugin undoes it at once. **Running sensor**: no countdown, and a tap does nothing at all |
| **Power and energy** (Eve app only) | Watts and kWh, in the free Eve app; Apple Home has no tile for them |

<p><img src="assets/screenshots/washer-sensors.png" alt="The washer's Sensors card in the plugin settings, all ticked, with the cycle tile choice and the In the Eve app only card" width="320"></p>

##### Washer control

**Tried on one washer, a WA80F16B9CYL top loader.** There, with "Smart Control" off at its panel: power, cancel, child lock, sound, course, spin level, rinse count, water temperature, water level, wash time, Super Speed and Eco Bubble were set from Apple Home. Start and pause worked only with "Smart Control" on at the panel. Other models may differ, which is why it stays a trial. Every control is off until you tick it.

| Control | In Apple Home | What is sent |
|---|---|---|
| Power | a switch | on or off |
| Start Pause | a switch | on: start or resume; off: pause. A washer may take these only while "Smart Control" is on at its panel; the switch shows the cycle's state either way |
| Cancel Cycle | a press | end the cycle and clear it; unlike a pause, it cannot be resumed |
| Child lock | the lock becomes settable | lock or unlock |
| Sound | a switch | the washer's sounds on or off |
| Water temperature, spin level, rinse count, water level, wash time | a group of switches each, one per value of the washer's own list ("Water Hot", "Water Level 6", "Rinse 2"); the one that is on is the current value | the value of the switch you turn on; the others go off |
| Course | a group of switches, one per course the washer lists, named as on the panel where the model's names are known, else by number; a press for the next number where the washer lists none | the course of the switch you turn on |
| Super Speed, Eco Bubble, Bubble Soak | a switch each, where the washer reports it | that extra on or off |

- Each group is an accessory of its own, so "Show as Single Tile" in Apple Home keeps its switches together in one tile, and each group can be given its own room. **Shape:** rectangles (switches, the default) or round buttons (outlets), chosen in the options. Round opens each group on round buttons, like a power strip; Apple Home takes them as new accessories, so an automation or scene that uses them is added again once, and the same when going back.
- Using a control sends its command; where a washer may take it in more than one form, each form is tried once, in order.
- The log shows what was sent, what the washer answered and what it reports afterwards, in lines that start with `control trial`.
- Models differ. If a control does nothing on yours after you tick it, go back to the settings and untick it.
- A washer may refuse commands until remote control is switched on at its panel.
- The run switch can start a cycle: tick it only when that is what you want.

<p><img src="assets/screenshots/washer-control.png" alt="Washer control in the plugin settings: fourteen controls, all unticked, with the cautions under them" width="320"></p>

As far as we know, this is the first Homebridge plugin that sets a Samsung washer's course, spin, rinse, water temperature, water level, wash time and extras over the local network, without the cloud. If you know another, open an issue and this line will be corrected.

In Apple Home, on a real WA80F16B9CYL top loader: each setting is a group, and a group opens on one switch per value.

<p><img src="assets/screenshots/washer-home-groups.png" alt="Apple Home with a washer: the washer tile, and one tile each for Course, Options, Rinse, Spin, Wash Time, Water Level and Water Temp" width="260"> <img src="assets/screenshots/washer-home-group-open.png" alt="The Wash Time group opened in Apple Home: one switch per value, with 18 switched on" width="260"></p>

#### A washer in Apple Home

The cycle tile is on while a cycle runs, with the time remaining inside it. The sensor turns on when the cycle has finished, for a notification or an automation. On a washer that announces the end of a cycle itself, only that announcement turns the sensor on, so a cancelled cycle gives no notice. The washer is read only; nothing is sent to it unless you tick a control trial (below).

A sensor for each stage the washer names (washing, rinsing, spinning) is detected only during that stage, for automations such as a notice when the spin starts. Drum clean has its own sensor: a top-loader names its drum clean as a stage of its own. The Home app shows no free text on a tile, so the course itself (its name when known, otherwise its number) and the date of the last drum clean are shown in the plugin settings and the log. Each can be switched off in the settings.

<p><img src="assets/screenshots/washer-stages.png" alt="Washer stage sensors in Apple Home: drum clean detected; washing, rinsing, spinning and finished not" width="360"></p>

<p><img src="assets/screenshots/washer-home.png" alt="Washer in Apple Home: a cycle tile and the finished sensor" width="280"></p>

### Samsung TV

#### TV options

The TV's options are three ticks that do not exclude one another: tick all of them, some or none. They sit in two groups.

1. **On the iPhone: the remote like Apple TV**, with keyboard and touch pad, on your home network only. Under it: its pairing code, changed right there (empty means 0000), and the touch area as swipe like Apple TV or a pointer like a mouse.
2. **In the Home app: the TV tile with the Home remote**, at home and away (away through a home hub: an Apple TV, a HomePod or a HomeView). Its code for the Home app is right under it: **scan the picture** from the Home app (+ → Add Accessory) **or type the digits** (More options → pick the TV). With the remote like Apple TV ticked too, the TV has two names in the remote list, the second ending in "+".
3. **In the Home app: switches for automations**. No code: they come with this plugin's bridge. You choose which switches appear.


<p><img src="assets/screenshots/options-tv.png" alt="TV options in the plugin settings: the TV's link to Homebridge, on the iPhone the remote like Apple TV with its pairing code and touch area, and in the Home app the TV tile with its Apple Home code (a sample code) and the switches for automations" width="320"></p>

With a remote like Apple TV chosen, the touch area of that remote can be swipe like Apple TV (tested, every TV) or a pointer like a mouse (tested, newer TVs only; greyed out on older models). The pointer shows in the TV's browser and in some apps.

<p><img src="assets/screenshots/touch-area.png" alt="The choice for the remote's touch area: Swipe like Apple TV, tested, and Pointer like a mouse, for newer TVs" width="300"></p>

#### A Samsung TV in Apple Home

As a TV tile the TV has its own power button and input list.

<p><img src="assets/screenshots/tv-tile.png" alt="A Samsung TV as a tile in Apple Home: power and inputs" width="280"></p>

The remote is in Control Centre: open the remote and choose the TV at the top. Volume up and down are the side buttons of the iPhone or iPad while the remote is open.

<p><img src="assets/screenshots/tv-remote.png" alt="The Control Centre remote for the TV: arrows, back, play and pause, info, mute and power" width="280"></p>

**A remote like Apple TV.** In place of the tile, or beside it, a TV can appear in the same Control Centre remote as an Apple TV: with a touch area and with the iPhone keyboard, which opens when the TV opens one of its own text fields (TV search, settings, browser). It is chosen from the remote list and paired once on each iPhone, iPad or Apple Watch with a code of four digits (0000 unless you choose your own). Limits: apps with their own keyboard, such as YouTube and Netflix, do not accept the keyboard; opening the remote does not always succeed at once, in two different ways: most often a flicker that recovers by itself within one to five seconds, and now and then the phone shows "Can't Connect" and goes back to the list, where choosing the TV again opens it (the stability report counts both kinds, for each TV); it is unofficial and may stop working after an iOS update. It never leaves your network.

<p><img src="assets/screenshots/tv-remote-like-apple-tv.png" alt="The remote like Apple TV on an iPad: the TV chosen in the Control Centre remote with the Apple TV mark, a large touch area, mute, power, play and pause, back and the TV button" width="300"></p>

**The touch area: swipe like Apple TV, or a pointer like a mouse (tried on three newer TVs).** Swipe like Apple TV is the default and works on every TV: a slide moves the selection step by step. Pointer like a mouse moves a pointer on the screen and works on newer TVs only: older Samsung TVs (2016 models among them) show no pointer, so for them the choice is greyed out with a note, decided by what the TV itself reports. The pointer shows in the TV's browser and in some apps; elsewhere nothing moves. A tap right after moving clicks the item under the pointer; once the pointer has been still for 8 seconds, a tap is Select again.

**Switches for automations (optional).** Power, mute, volume up and down, channel up and down, play/pause and home can each be shown as a switch, grouped under one accessory in the bridge, for use in automations and scenes. They work with any remote choice. **Shape:** rectangles (switches, the default) or round buttons (outlets), chosen in the options. Round opens each group on round buttons, like a power strip; Apple Home takes them as new accessories, so an automation or scene that uses them is added again once, and the same when going back.

**Volume slider (trial, optional).** The volume as a level from 0 to 100, shown in the bridge as a light named "… Volume": a light's brightness is the one slider a scene or automation in Apple Home can set. It is read from the TV every few seconds while the screen is on, so it follows the TV's own remote; switching the light off mutes, on brings the sound back. It uses the TV's media renderer (UPnP on port 9197), local like the rest.

**Key sequences (trial, optional).** A switch that presses several remote keys in turn, for a scene or an automation: give it a name and the keys, separated by commas (for example `HOME, RIGHT, RIGHT, ENTER`); `wait 1000` pauses one second. Keys are pressed 0.4 s apart. Nothing is sent while the TV is off, and the log names each key sent.

**Wake address (optional, for a TV on another network).** A TV that is fully off is switched on with a wake-on-network broadcast, which does not cross a router: a TV on another subnet or VLAN than Homebridge cannot be woken that way. For such a TV, write a wake address in its options (under the TV's notes, "Wake address"): an `http://` or `https://` address of something on the TV's own network that sends the wake-up packet there, such as a small script, a router with a wake-on-LAN page or a home server. Switching the TV on from fully off then calls that address once, instead of the broadcast; `{mac}` in it is replaced with the TV's MAC address (`aa:bb:cc:dd:ee:ff`). Any 2xx answer counts as done; anything else, or no answer within 5 s, is a failed switch-on in Apple Home, and the log says why without writing the address. Left empty (the default), the TV is woken as before.

**Inputs of the TV tile (trial, optional).** The tile lists four inputs that every TV takes: TV, HDMI (steps through the HDMI ports), Sources (opens the TV's own list) and Home. A TV does not say over the local network which ports it has, and on many newer models a key for one port (`HDMI1` to `HDMI4`) does nothing. To have inputs that match your TV, write your own in the TV's options: a name and the keys it presses, for example `HDMI1` where that key works, or `SOURCE, wait 800, RIGHT, ENTER` where the port is reached through the Sources menu. Written inputs replace the four, in their order (up to 12); with none written the four stay. An input of one source key (`TV`, `HDMI`, `HDMI1` and the like), or a way through the Sources ribbon to a port (starting with `SOURCE` and ending with `ENTER`), is a source: it stays chosen on the tile, and the tile starts on the first one. Any other input (Home, Smart Hub, a menu) is an action, and the tile goes back to the source after it, so it can be chosen again. A 2014 or 2015 TV has no Home key: Home opens its Smart Hub.

**How to write the keys.** Steps are separated by commas, up to 20. A step is either a key of the Samsung remote, by its name with or without `KEY_` (`SOURCE` and `KEY_SOURCE` are the same), or `wait` and a number of milliseconds (`wait 1500`, up to 10 seconds), which gives the TV time to open a menu before the next key. Names that most Samsung TVs take: `SOURCE`, `HDMI`, `HDMI1` to `HDMI4`, `TV`, `MENU`, `HOME`, `CONTENTS` (Smart Hub), `UP`, `DOWN`, `LEFT`, `RIGHT`, `ENTER`, `RETURN`, `EXIT`, `INFO`, `TOOLS`, `GUIDE`, `CH_LIST`, `CHUP`, `CHDOWN`, `VOLUP`, `VOLDOWN`, `MUTE`, `PLAY`, `PAUSE`, `STOP`, `0` to `9`. Which ones a model obeys differs from model to model; a key it does not take does nothing.

**TVs from 2014 and 2015 (H and J series): a trial, with a library you install yourself.** These TVs are found on the network, but take a remote only over an older, encrypted channel that pairs with a PIN shown on the TV, so the usual "Allow" question never appears on their screen. By itself the plugin says so and does not link them.

The trial: the encryption that channel needs is not part of this plugin and is not shipped with it. It comes from the npm library `samsung-remote-pin-paired`, which you install once next to Homebridge. The settings show the exact command for your system when such a TV is found; it has this form:

```
npm install --prefix "<your Homebridge storage folder>" samsung-remote-pin-paired
```

Then, under **Add an appliance**, type the TV's address and press **Test & discover**: the TV is offered with **Show the PIN on the TV**, you type the PIN from its screen, and it is added like any other TV. What to expect: remote keys, and power as far as the TV allows it. No pointer, no typed text. It has been tried on very few models; without the library nothing changes for anyone.

**Switching these TVs on.** When a TV of these years is switched off, it leaves the network as well: its network link goes down with the screen, so nothing sent over the network reaches it, and it cannot be switched on from Apple Home. The first switch-on is from the TV's own remote or the button on the TV; from then on keys, and switching it off, work from Apple Home. This is how these models behave, as their owners widely report, and not a fault of the link. Apple Home shows the TV as off for as long as it is off the network.

Apple wants every TV tile added on its own. After you add the TV in the plugin settings, its code appears beside it in the list of configured appliances (see [the TV options](#tv-options) above).

Give each TV a fixed address in your router (a DHCP reservation). An air conditioner or washer whose address changes is found again by the plugin; a TV is not, because a TV that is switched off does not answer at all and cannot be told apart from one that moved. If a TV's address does change, press **Change IP** beside it.

### Soundbar (trial)

A Samsung soundbar answers the TV information page too, and many describe themselves there as a TV. The settings page tells it apart by its IP control and lists it under **Soundbars**; IP control has to be on for that. It is controlled over its IP control:

1. In the SmartThings app, open the soundbar and switch **IP control** on.
2. In the plugin settings, find it with **Scan the network** or by its address, and press **Check IP control**.
3. Choose what Apple Home gets, then press **Add to configuration**:
   - its power, always, as a switch;
   - **Volume as a light** (ticked by default): brightness is the volume, off is muted;
   - **A switch for each input** you tick: TV (eARC), TV (ARC), Optical, HDMI 1, HDMI 2, Bluetooth, Wi-Fi. The input in use is on.

The soundbar keeps one access token at a time. If another program uses its IP control, the plugin asks for its own token again by itself. Give the soundbar a fixed address in your router. Some models close IP control in standby; the tiles then show as not responding until the soundbar is on. This is a trial: please report what works on your model.

## Matter (optional)

Homebridge 2 can run a Matter server beside HomeKit for each bridge. Where it is switched on for this plugin's bridge, the same appliances can be shown over Matter too, for Apple Home, Google Home, Alexa, SmartThings, Home Assistant and other Matter controllers. **HomeKit stays exactly as it is until you choose otherwise**: with the choice left on HomeKit, nothing is added, removed or renamed.

1. In Homebridge: **Plugins**, this plugin, **Settings**, **Child Bridge Settings**, tick **Enable Matter**, save and restart the bridge.
   Once it is on, the Matter mark beside this bridge on the Homebridge status page turns green:

   <img src="assets/screenshots/matter-bridge-on.png" alt="The Bridges card on the Homebridge status page: the Matter mark beside Samsung Local is green, and grey beside a bridge without Matter" width="380">

2. In this plugin's settings, under **Matter (optional)**, choose how all appliances are shown: **HomeKit** (as always), **HomeKit and Matter**, or **Matter alone**. Any appliance can have a choice of its own, under **Shown over Matter** in its Options. The choice is applied at once, with no restart (a TV's at the next restart, like its other options).
3. Link the Matter bridge from the other app with the pairing code Homebridge shows under this plugin's **Bridge Settings**. One Matter bridge can be linked to several systems.

**What Matter costs.** Homebridge runs a Matter side for every bridge it is switched on for, which adds work at each start and announcements on the network. Switch it on only for the bridges you use it with, and tell Homebridge which network interface to use (Settings, Network, "Network Interfaces"). The settings page says when Matter is on with no appliance shown through it, and when that interface is not chosen.

**The bridge's name.** Homebridge gives the Matter bridge the same name as the HomeKit bridge, for example "Samsung Local", and has no separate name for Matter. Where both are linked to one home, the two bridges look alike in the list. Rename the Matter one in the app after adding it, for example to "Samsung Local Matter" as in the picture below: the name is kept by that app only, and nothing changes in HomeKit or in Homebridge.

**Linking the Matter bridge to a second system.** The code in Homebridge links the first system only: it is used once. For another (Google Home, Alexa, SmartThings), open this bridge in the first system's app and turn on its pairing mode: in Apple Home, Home Settings, Home Hubs & Bridges, this bridge, "Turn On Pairing Mode"; in Google Home, the bridge's settings, "Linked Matter apps & services"; in Alexa, "Other assistants and apps"; in SmartThings, "Share with other services". The app shows a new code: add a Matter device in the second system's app and enter it. The appliances then show in both, with one state, and removing the bridge from one system leaves the other as it is. The same steps are in the settings page.

<p><img src="assets/screenshots/matter-pairing-mode.png" alt="The Matter bridge's page in the Apple Home app, with Turn On Pairing Mode marked: this is where the code for a second system comes from" width="300"></p>

<p><img src="assets/screenshots/matter-choice.png" alt="The Matter card in the plugin settings: HomeKit and Matter chosen for all appliances, a table saying which choice fits which system, and where the pairing code is" width="360"></p>

| Your system | The choice |
|---|---|
| Apple Home only | **HomeKit**, as now |
| Apple Home with Google Home or Alexa | **HomeKit and Matter**: Apple Home stays on HomeKit, and the Matter bridge is linked to the other system |
| Google Home, Alexa or SmartThings only | **Matter alone** |
| Several systems over Matter, Apple Home among them | **Matter alone**, then the bridge is shared from one system to the next |

There is one appliance and one state: changed from one side, it changes on the other. A command over Matter goes through the same path as one from Apple Home, so the one beep on switching on, the order of commands and the stability figures are the same; an appliance that drops off the network is marked unreachable over Matter as it shows "No Response" in Apple Home. Names and parts are the same either way. An appliance with several parts is one accessory holding them, as in HomeKit; unticking **hold its parts in one accessory** shows each part as its own accessory. Matter works the same with either engine.

<p><img src="assets/screenshots/matter-air-conditioner.png" alt="An air conditioner's Options with the Matter group: shown through, its parts in one accessory, and a table of what shows over Matter and what stays in HomeKit only" width="360"></p>

| Appliance | Over Matter | HomeKit only |
|---|---|---|
| Air conditioners | A room air conditioner, which Apple Home draws with its temperature: on and off, Off, Cool, Heat and Auto (as the standard has it: a heating and a cooling setpoint with no gap, both the unit's one temperature), and Dry and Fan as modes in the systems that show them. It tells what the unit is doing, as the HomeKit tile does, so Apple Home draws it blue while cooling. The temperature moves on the same step as the HomeKit dial: each press up or down in the Home app is one step of the unit. Its fan speed and Auto are part of it (0 is Auto, and the fan never switches the unit off). It comes first in one accessory, as Apple Home draws it; swing up and down, WindFree, Fast, Eco and the other switches are parts of that accessory, by their names. Display light, humidity, outdoor temperature, filter alert. Power and energy, shown in Apple Home itself (tried on the maintainer's units) | Filter life |
| Washers, dryers, dishwashers | The cycle tile as a switch that is on while the cycle runs (Apple Home does not take Matter's valve). Finished, stage, drum clean and alert sensors. Each control group as one accessory holding its switches, as in HomeKit. Power and energy (trial) | Time left, child lock, water used |
| TVs | The automation switches and the volume slider. For the systems that have a TV over Matter, a player with power, play and pause and the remote's keys, and a speaker with volume and mute (trial) | The TV tile, its inputs and Control Centre remote: Apple Home has no TV over Matter, so the tile stays HomeKit's whatever is chosen. The remote like Apple TV is neither, and works as it is |
| Robot vacuums | A vacuum: start a run, send it back to its station, and where it is (trial) | Battery and filters |
| Air purifiers, dehumidifiers | The fan with its speed and Auto, air quality, humidity, the switches | Filters, a dehumidifier's target humidity |
| Refrigerators, ovens and the rest | Each zone's temperature, doors, "running", Power Cool and Power Freeze, a refrigerator's ice makers, Auto Fill and compartment switches, a cooktop's burners | Setting a zone's temperature |

A few things to know. An appliance shown both ways and linked to Apple Home both ways appears there twice: for Apple Home through Matter, choose **Matter alone** for it. It then leaves HomeKit and comes back in Apple Home as a new accessory, so its room, scenes and automations are set again. Over Matter in Apple Home the air conditioner is a thermostat with a fan beside it, where HomeKit shows one tile with the fan and swing inside; and the washer has no time left. So for Apple Home alone, HomeKit remains the fuller choice, and Matter is there for the other systems. Homebridge's Matter support is new and is not certified; some apps say so when linking. What is marked trial was checked against Homebridge's own Matter server and not yet in every app.

## Daily use

What the plugin shows and writes while it runs, and what to send when something looks wrong.

### When an appliance stops answering

When an appliance is unreachable its accessory shows **No Response** on every tile, as Apple Home shows any accessory it cannot reach, and is kept. It is shown once the appliance has been silent for about 30 seconds (about 40 for a washer or dryer, whose state matters more than a quick answer); a shorter pause, which some appliances make every few minutes, is not shown, and a command pressed during it waits up to 10 seconds and is sent when the appliance answers. The log says it once when the appliance goes and once when it is back, with how long it was away; the checks in between are quiet, and the daily line counts the short pauses. Accessories are only removed when you remove the appliance from the plugin settings.

### Diagnostics

- Plugin settings → **Diagnostics** downloads a redacted dump (no serial numbers, MAC or IP addresses, device IDs, Wi-Fi names or keys). TVs have none.
- Once every 24 hours the log states, for each appliance, how many times the connection was lost and the longest gap. Restarts of the bridge are not counted.
- An appliance or TV that is switched off at the wall is not a fault: the log says once, calmly, that it does not answer, and it connects by itself when it has power again.
- Other networks (VLANs): the search covers the networks Homebridge itself is on, and the network of every appliance or TV already added. A device on another network is added by its IP address; after that the search covers that network too. Apple Home and the remote like Apple TV find a TV by announcements that do not cross networks unless your router repeats them (an mDNS reflector).
- The everyday log is short: one line when an appliance connects or is lost, when a remote or the TV keyboard opens and closes, and for anything unexpected.
- Enable Homebridge debug mode for the detail: connection timings, every step of the iPhone remote, typing (lengths only, never the text). Certificates, keys and typed text are never logged.

## Integration with desktop apps

`src/hostControl.js` is an optional interface for a desktop app that runs Homebridge with this plugin in the same process.

- It acts only when the app has set `globalThis.easyBridge` with a `register(pluginName, provider)` function before the plugin loads. In Homebridge itself that object does not exist and the file does nothing.
- The provider offers `list()`, `set(id, key, value)` and `onChange(callback)` for each air conditioner, washer and TV, including controls whose tiles are switched off.
- Values come from the state the plugin already holds; commands take the same path as Apple Home's, over the connection already open.
- It opens no connection, writes no file and writes nothing to the log. It has no setting.

## Maintenance

### Update

Use the Homebridge Plugins tab. The settings, the certificate and the accessories are kept.

Going back to a version before 1.5.0: first untick the remote like Apple TV in the TV options and press Update, so that what it stored is removed; then install the older version. Switches for automations are not known to older versions and disappear from the Home app until you update again.

### Troubleshooting

**A part shows No Response in the Home app, though it is turned off in the settings.**
The plugin has removed it; the Home app is showing its own saved copy. The Eve app shows what the plugin really offers, if you want to check. The plugin tells the Home app by itself after any part is removed. If the part still shows, try these in order and stop at the first one that works:

1. Press **Refresh the Home app** on the plugin settings page (beside the stability report); it reaches the accessories over HomeKit and over Matter. Then close the Home app fully and open it again.
2. Restart the home hub (HomePod or Apple TV).
3. Turn the part on and press Save, wait ten seconds, then turn it off and press Save again.
4. Remove this one accessory from Homebridge's saved accessories (Homebridge settings → **Remove Single Cached Accessory**) and restart this plugin's bridge. The accessory comes back as new: put it back in its room, scenes and automations.
5. The last resort: remove this plugin's bridge from the Home app and add it again. Every accessory comes back as new, without its room, scenes or automations.

### Remove

1. In the Home app, remove the **child bridge** of this plugin (long-press the bridge → Remove Bridge). Uninstalling the plugin does **not** remove its pairing from the Home app. A TV added as a TV tile is its own accessory: remove each one in the Home app as well.
2. Optional: plugin settings → **Delete data**. This deletes only the `samsung-local` folder (certificate, cached readings, TV pairings, Python runtime).
3. Uninstall from the Homebridge Plugins tab. When the plugin stops, its helper process stops with it; nothing keeps running.

Removal never touches other plugins, Home Assistant, the appliances' network settings or their SmartThings registration.

## Credits and licences

MIT. Built on [SmartThings-Local](https://github.com/QuiteYellow/SmartThings-Local) (MIT, Jack Nagy) and the appliance maps of [LocalThings](https://github.com/mbillow/localthings) (MIT, Marc Billow). The JavaScript engine uses the transport of [homebridge-samsung-ocf](https://github.com/aziz66/homebridge-samsung-ocf) (MIT). HomeKit layout inspired by [homebridge-smartthings-oauth](https://github.com/aziz66/homebridge-smartthings) (Apache-2.0). Details in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

"Samsung" and "SmartThings" are trademarks of Samsung Electronics Co., Ltd., used only to name the hardware this software works with.
