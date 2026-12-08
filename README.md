# Resource Monitor

A GNOME Shell extension that shows CPU, RAM, swap and VRAM usage in the top bar, one icon and value per resource. Each
GPU with dedicated memory can have its own entry. A value turns orange at the warning threshold and red at the critical
threshold.

## Requirements

* GNOME Shell 48 to 51 (tested on 51)
* NVIDIA GPUs: `nvidia-smi` on the `PATH` (installed with the proprietary driver)
* AMD GPUs: the `amdgpu` driver, read through sysfs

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

* **Sensors**: add CPU, RAM, swap or any detected GPU with the **+** button; they appear in the top bar in list order.
  The same resource can be added more than once.
* **Show**: per sensor, a percentage (`95%`), used/total (`31.2/32GB`), or both (`95% (31.2/32GB)`) (CPU is always a percentage)
* **Warning / Critical**: per sensor, where it turns orange and red, 75% and 90% by default. Enter either the percentage
  or the GB value; the other follows it, and warning stays at or below critical.
* **Update interval**: 1 to 10 seconds

## Development

```sh
make test
```

The tests exercise the parsers in `src/sampler.js` and read the live `/proc` and sysfs files.

Icons for CPU, RAM and swap come from the GNOME System Monitor extension; all icons are CC0 (see `src/icons/*.license`).

## Licence

GPL-2.0-or-later, see `LICENSE`.
