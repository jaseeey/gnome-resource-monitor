# Resource Monitor

A GNOME Shell extension that shows CPU, RAM, swap, GPU, disk and network usage and temperatures in the top bar, one icon
and value per resource. Each GPU, disk and network interface can have its own entries. A value turns orange at the warning threshold and red
at the critical threshold. Clicking the indicator lists every sensor with its full reading, such as `95% (31.2/32GiB)`.

## Requirements

* GNOME Shell 48 to 51 (tested on 51)
* NVIDIA GPUs: `nvidia-smi` on the `PATH` (installed with the proprietary driver)
* AMD GPUs: the `amdgpu` driver, read through sysfs
* CPU temperature: the `coretemp` (Intel), `k10temp` or `zenpower` (AMD), or `cpu_thermal` (Arm) hwmon driver

Integrated Intel graphics share system RAM and have no VRAM to report, so they are not listed. While every NVIDIA card is
runtime-suspended (hybrid-graphics laptops), the extension skips `nvidia-smi` so it does not wake the GPU, and shows it
as unused. A GPU that cannot be read drops out of the top bar and comes back once reads succeed.

## Install

```sh
make install
```

On Wayland, log out and back in so GNOME Shell picks up the new extension, then enable it in the Extensions app or with
`gnome-extensions enable resource-monitor@jasey.io`. After later changes, run `make install` again and log back in.

## Settings

Open the preferences from the extension's menu or the Extensions app.

* **Sensors**: add any of these with the **+** button; they appear in the top bar in list order, and the same resource
  can be added more than once:
  * Processor: CPU usage and CPU temperature
  * Memory: RAM and swap
  * Graphics: VRAM, load and temperature of each GPU
  * Storage: usage of each mounted drive, and the read and write rates of each physical disk. Drives are named by
    the partition they are stored on, such as `Disk (/home on sda1)`, looking through LUKS and LVM volumes.
  * Network: the downstream and upstream rates of each physical network interface
* **Label**: per sensor, an optional short name shown in square brackets before the value in the top bar, such as
  `[Work] 54%`, to tell similar sensors apart
* **Show**: per sensor, a percentage (`95%`), the value (`31.2GiB`), value/max (`31.2/32GiB`), or both
  (`95% (31.2/32GiB)`). CPU usage and GPU load are always percentages, and temperatures and disk rates always values.
* **Units**: per rate sensor, automatic bits (`Kbps`, `Mbps` or `Gbps`, whichever fits the value) or automatic bytes
  (`KB/s`, `MB/s` or `GB/s`), or one fixed unit such as `Mbps` (`123/1000Mbps`); network sensors default to automatic
  bits and disk rates to automatic bytes. Thresholds are set in the fixed unit, or in Mbps or MB/s when automatic.
* **Decimal places**: per sensor, 0 to 2 (1 for sizes and 0 otherwise by default); percentages are whole numbers
* **Warning / Critical**: per sensor, where it turns orange and red: 75% and 90% by default, or 80°C and 95°C for
  temperatures. Enter either the percentage or the size; the other follows it, and warning stays at or below
  critical.
* **Rate thresholds** follow the sensor's units. Network thresholds are pinned to a percentage of the interface's link
  speed. Wi-Fi does not report a link speed, so Wi-Fi sensors show only the rate (`123Mbps`) and take thresholds in the
  rate alone, as disk rates do.
* **Update interval**: 1 to 10 seconds
* **Average over**: 1 to 10 updates averaged before a value is shown, to smooth out spikes (1, no averaging, by default)
* **Switch-back margin**: how far below a threshold, as a percentage of it, a value must fall before its colour clears,
  so a value hovering at a threshold does not flicker (5% by default)
* **Top-bar area** and **Position in top bar**: the left, centre or right of the top bar, and the order among the
  other icons there

RAM, swap and VRAM are in binary GiB (2^30 bytes), as memory is sized and GNOME System Monitor reports it, so a 32GB card
shows as 32GiB. Disks are in decimal GB (10^9 bytes), as drives are sold and Files reports them. Sizes switch to TiB from
1024GiB and to TB from 1000GB.

## Development

```sh
make test
```

The tests exercise the parsers in `src/sampler.js` and read the live `/proc` and sysfs files.

Icons for CPU, RAM, swap, download and upload come from the GNOME System Monitor extension, and the rest were drawn for
this extension; all icons are CC0 (see `src/icons/*.license`).

## Licence

GPL-2.0-or-later, see `LICENSE`.
