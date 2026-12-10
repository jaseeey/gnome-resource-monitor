# Resource Monitor

A GNOME Shell extension that shows CPU, memory, GPU, disk and network usage, plus temperatures, in the top bar. Each
sensor gets its own icon and value, which turns orange at a warning threshold and red at a critical one, so a busy
resource stands out at a glance.

Clicking the indicator opens a menu that lists every sensor with its full reading, such as `RAM 95% (30.3/31.8GiB)`,
with shortcuts to GNOME System Monitor and the extension's preferences.

## Features

* **Processor**: CPU usage and CPU package temperature
* **Memory**: RAM and swap usage
* **Graphics**: VRAM usage, load and temperature for each NVIDIA or AMD GPU
* **Storage**: space used on each mounted drive, and the read and write rates of each physical disk
* **Network**: download and upload rates for each physical network interface
* Per-sensor thresholds, display format, units, decimal places and an optional label
* Averaging and a switch-back margin to stop values and colours from flickering
* A choice of where the indicator sits in the top bar

Every sensor is optional and can be added more than once, for example to watch two drives or two GPUs side by side.

## Requirements

* GNOME Shell 48, 49, 50 or 51 (tested on 51)
* NVIDIA GPUs: `nvidia-smi` on the `PATH`, which comes with the proprietary driver
* AMD GPUs: the `amdgpu` kernel driver, read through sysfs
* CPU temperature: one of the `coretemp` (Intel), `k10temp` or `zenpower` (AMD), or `cpu_thermal` (Arm) hwmon
  drivers

Integrated Intel graphics share system RAM and have no VRAM of their own, so they are not listed.

## Installation

### From source

You need `git`, `make` and the `gnome-extensions` tool, which ships with GNOME Shell.

```sh
git clone https://github.com/jaseeey/gnome-resource-monitor.git
cd gnome-resource-monitor
make install
```

Log out and back in so GNOME Shell finds the new extension, then turn it on in the Extensions app or with:

```sh
gnome-extensions enable resource-monitor@jasey.io
```

To update, pull the latest changes, run `make install` again and log out and back in. GNOME Shell keeps an
extension's code loaded until the session ends, so new code only takes effect after logging back in.

### Uninstalling

```sh
gnome-extensions uninstall resource-monitor@jasey.io
```

## Configuration

Open the preferences from the indicator's menu, or from the Extensions app.

### Sensors

Add sensors with the **+** button. They appear in the top bar in list order, and can be reordered by dragging. Drives
are named after the partition they live on, such as `Disk (/home on sda1)`, looking through LUKS and LVM layers to the
physical partition.

Each sensor has these settings:

| Setting            | What it does                                                                                       |
|--------------------|----------------------------------------------------------------------------------------------------|
| **Label**          | A short name shown in square brackets before the value, such as `[Work] 54%`                       |
| **Show**           | A percentage (`95%`), the value (`30.3GiB`), value/max (`30.3/31.8GiB`) or both                    |
| **Units**          | For rates: automatic bits (`Kbps` to `Gbps`), automatic bytes (`KB/s` to `GB/s`) or one fixed unit |
| **Decimal places** | 0 to 2; sizes default to 1 and everything else to 0                                                |
| **Warning**        | Where the value turns orange: 75% by default, or 80°C for temperatures                             |
| **Critical**       | Where the value turns red: 90% by default, or 95°C for temperatures                                |

CPU usage and GPU load are always shown as percentages, and temperatures and disk rates always as values. Percentages
are whole numbers.

Size thresholds can be entered as a percentage or as a size, and the two stay in step. Warning stays at or below
critical. Rate thresholds use the sensor's fixed unit, or Mbps (network) or MB/s (disk) when the unit is automatic.
Network thresholds are a share of the interface's link speed; Wi-Fi does not report one, so Wi-Fi sensors show only
the rate and take their thresholds as a rate.

### General

| Setting                 | What it does                                                                           | Default |
|-------------------------|----------------------------------------------------------------------------------------|---------|
| **Update interval**     | Seconds between readings, from 1 to 10                                                 | 2       |
| **Average over**        | Readings averaged before a value is shown, from 1 to 10, to smooth out spikes          | 1       |
| **Switch-back margin**  | How far below a threshold, as a percentage of it, a value must fall to lose its colour | 5%      |
| **Top-bar area**        | The left, centre or right of the top bar                                               | Right   |
| **Position in top bar** | The order among the other icons in that area, where 0 is first                         | 0       |

### Units

RAM, swap and VRAM are shown in binary units (GiB, 2^30 bytes), as memory is sized and GNOME System Monitor reports it,
so a 32GB graphics card shows as 32GiB. Drives are shown in decimal units (GB, 10^9 bytes), as they are sold and as
Files reports them. Sizes move up to TiB from 1024GiB and to TB from 1000GB.

## How it works

The extension reads everything locally and makes no network requests:

* CPU, memory and swap from `/proc/stat` and `/proc/meminfo`
* Disk space from the mounted filesystems, and disk rates from `/proc/diskstats`
* Network rates from `/proc/net/dev`, and link speeds from `/sys/class/net`
* CPU temperature from hwmon in `/sys/class/hwmon`
* NVIDIA GPUs from `nvidia-smi`, and AMD GPUs (including their temperature) from `/sys/class/drm`

`nvidia-smi` only runs while a GPU sensor is configured. While every NVIDIA card is runtime-suspended, as on
hybrid-graphics laptops, it is skipped so the GPU is not woken, and the card shows as idle. Suspended AMD GPUs are
skipped in the same way. A GPU that cannot be read drops out of the top bar and returns once reads succeed.

## Troubleshooting

* **A sensor is missing from the + menu**: the hardware or driver it needs was not found; see
  [Requirements](#requirements).
* **The indicator does not appear after installing**: log out and back in, then check that the extension is turned
  on with `gnome-extensions info resource-monitor@jasey.io`.
* **Changes do not show after reinstalling**: log out and back in; GNOME Shell cannot reload an extension's code in
  a running session.
* **Anything else**: errors are written to the GNOME Shell log, which you can follow with
  `journalctl -f -o cat /usr/bin/gnome-shell`. Please include the relevant lines when reporting an issue.

## Development

```sh
make test     # run the tests
make pack     # build resource-monitor@jasey.io.shell-extension.zip
make install  # build and install for the current user
make clean    # remove build output
```

The tests need `gjs` and `glib-compile-schemas`. They cover the parsers, formatting and settings using fixture files,
plus a few smoke checks against the live `/proc` files.

To try changes without logging out, run a separate GNOME Shell in a window. Each run is a fresh session that loads the
installed code:

```sh
dbus-run-session gnome-shell --devkit --wayland
```

Source layout:

* `src/extension.js`: the top-bar indicator and its menu
* `src/prefs.js`: the preferences window
* `src/sampler.js`: reading and formatting system data
* `src/sensors.js`: sensor definitions, settings and display rules
* `src/schemas/`: the GSettings schema

Bug reports and pull requests are welcome at
[github.com/jaseeey/gnome-resource-monitor](https://github.com/jaseeey/gnome-resource-monitor/issues).

## Credits

The CPU, RAM, swap, download and upload icons come from the GNOME System Monitor extension, and the rest were drawn for
this extension. All icons are CC0; see `src/icons/*.license`.

## Licence

GPL-2.0-or-later; see `LICENSE`.
