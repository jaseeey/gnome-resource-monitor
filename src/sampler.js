import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const decoder = new TextDecoder();
const MIB = 1024 * 1024;
export const GB = 1e9;
export const GIB = 2 ** 30;
const DECIMAL_SIZES = {base: GB, step: 1000, units: ['GB', 'TB']};
const BINARY_SIZES = {base: GIB, step: 1024, units: ['GiB', 'TiB']};
const SECTOR_BYTES = 512;
const NVIDIA_VENDOR_ID = '0x10de';
const CPU_SENSOR_DRIVERS = ['coretemp', 'k10temp', 'zenpower', 'cpu_thermal'];
// Tdie is the real die temperature; Tctl adds a fan-control offset of up to 27 degrees on some AMD CPUs.
const CPU_PACKAGE_LABELS = [/^Tdie$/, /^(Package id \d+|Tctl)$/];
const RATE_PREFIXES = [[1e9, 'G'], [1e6, 'M'], [1e3, 'K']];

let lastNvidiaGpus = [];

export const FIXED_RATE_UNITS = {'Kbps': 1e3, 'Mbps': 1e6, 'Gbps': 1e9, 'KB/s': 8e3, 'MB/s': 8e6, 'GB/s': 8e9};

/**
 * Computes CPU utilization between two samples of the aggregate `cpu` line in /proc/stat.
 *
 * @param {number[]|null} previous - The previous sample, or null when there is none yet.
 * @param {number[]} current - The current sample from parseCpuTimes.
 * @returns {number} - Utilization in the range 0 to 1.
 */
export function cpuUsage(previous, current) {
    if (!previous) return 0;
    const total = sum(current) - sum(previous);
    const idle = idleTime(current) - idleTime(previous);
    return total > 0 ? Math.min(Math.max((total - idle) / total, 0), 1) : 0;
}

function sum(values) {
    return values.reduce((total, value) => total + value, 0);
}

function idleTime(times) {
    return times[3] + (times[4] ?? 0);
}

/**
 * Reads the aggregate CPU time counters from /proc/stat.
 *
 * @returns {number[]} - The counters for user, nice, system, idle, iowait, irq, softirq and steal.
 */
export function readCpuTimes() {
    return parseCpuTimes(readText('/proc/stat'));
}

/**
 * Parses the aggregate `cpu` line of /proc/stat, leaving out the guest counters that `user` already includes.
 *
 * @param {string} text - The contents of /proc/stat.
 * @returns {number[]} - The counters for user, nice, system, idle, iowait, irq, softirq and steal.
 */
export function parseCpuTimes(text) {
    const line = text.split('\n').find(row => row.startsWith('cpu '));
    if (!line) {
        throw new Error('No aggregate cpu line in /proc/stat');
    }
    return line.trim().split(/\s+/).slice(1, 9).map(Number);
}

/**
 * Reads RAM and swap usage from /proc/meminfo.
 *
 * @returns {{memory: Usage, swap: Usage}} - Used and total bytes for RAM and swap.
 */
export function readMemory() {
    return parseMeminfo(readText('/proc/meminfo'));
}

/**
 * Parses /proc/meminfo, counting RAM as used when it is not available to new allocations.
 *
 * @param {string} text - The contents of /proc/meminfo.
 * @returns {{memory: Usage, swap: Usage}} - Used and total bytes for RAM and swap.
 */
export function parseMeminfo(text) {
    const kib = {};
    for (const line of text.split('\n')) {
        const match = line.match(/^(\w+):\s+(\d+)/);
        if (match) {
            kib[match[1]] = Number(match[2]) * 1024;
        }
    }
    const memoryTotal = kib.MemTotal ?? 0;
    const swapTotal = kib.SwapTotal ?? 0;
    return {
        memory: {used: memoryTotal - (kib.MemAvailable ?? kib.MemFree ?? 0), total: memoryTotal},
        swap: {used: swapTotal - (kib.SwapFree ?? 0), total: swapTotal}
    };
}

/**
 * Reads the CPU package temperature from the first CPU hwmon driver (coretemp, k10temp, zenpower or cpu_thermal),
 * preferring the package sensor over individual cores.
 *
 * @param {string} [hwmonPath] - The hwmon class directory to scan.
 * @returns {number|null} - The temperature in degrees Celsius, or null when no CPU sensor is found.
 */
export function readCpuTemperature(hwmonPath = '/sys/class/hwmon') {
    for (const hwmon of listOptionalNames(hwmonPath)) {
        const dir = `${hwmonPath}/${hwmon}`;
        if (CPU_SENSOR_DRIVERS.includes(readOptionalText(`${dir}/name`))) {
            const inputs = listOptionalNames(dir)
                .filter(name => /^temp\d+_input$/.test(name))
                .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));
            const labelOf = name => readOptionalText(`${dir}/${name.replace('_input', '_label')}`);
            const input = CPU_PACKAGE_LABELS.map(label => inputs.find(name => label.test(labelOf(name)))).find(Boolean)
                ?? inputs[0];
            const temperature = input ? readMillidegrees(`${dir}/${input}`) : null;
            if (temperature !== null) return temperature;
        }
    }
    return null;
}

/**
 * Reads VRAM usage of every GPU that reports it: AMD cards through sysfs and NVIDIA cards through nvidia-smi. A source
 * that fails is reported in errors without hiding the GPUs of the other source.
 *
 * @param {Gio.Cancellable|null} cancellable - Cancels the nvidia-smi query.
 * @returns {Promise<{gpus: GpuUsage[], errors: Error[]}>} - One entry per GPU with dedicated memory, and any read errors.
 */
export async function readGpus(cancellable) {
    const results = await Promise.allSettled([Promise.resolve().then(() => readAmdGpus()), readNvidiaGpus(cancellable)]);
    return {
        gpus: results.flatMap(result => result.status === 'fulfilled' ? result.value : []),
        errors: results
            .filter(result => result.status === 'rejected' && !isCancelled(result.reason))
            .map(result => result.reason)
    };
}

/**
 * Reads VRAM usage of AMD GPUs from the amdgpu sysfs counters.
 *
 * @param {string} [drmPath] - The DRM class directory to scan.
 * @returns {GpuUsage[]} - One entry per card that exposes VRAM counters.
 */
export function readAmdGpus(drmPath = '/sys/class/drm') {
    const gpus = [];
    for (const card of listCards(drmPath)) {
        const device = `${drmPath}/${card}/device`;
        if (!GLib.file_test(`${device}/mem_info_vram_total`, GLib.FileTest.EXISTS)) {
            continue;
        }
        const total = Number(readOptionalText(`${device}/mem_info_vram_total`));
        const used = Number(readOptionalText(`${device}/mem_info_vram_used`) || NaN);
        if (total > 0 && Number.isFinite(used)) {
            gpus.push({
                id: `amd-${card}`,
                name: readOptionalText(`${device}/product_name`) || `AMD GPU (${card})`,
                used,
                total,
                ...readAmdActivity(device)
            });
        }
    }
    return gpus;
}

// Reading load or temperature wakes a runtime-suspended card, so a sleeping card is reported idle instead.
function readAmdActivity(device) {
    if (isRuntimeSuspended(device)) return {load: 0, temperature: null};
    const [hwmon] = listOptionalNames(`${device}/hwmon`);
    return {
        load: toOptionalNumber(readOptionalText(`${device}/gpu_busy_percent`)),
        temperature: hwmon ? readMillidegrees(`${device}/hwmon/${hwmon}/temp1_input`) : null
    };
}

function readMillidegrees(path) {
    const value = Number(readOptionalText(path) || NaN);
    return Number.isFinite(value) ? value / 1000 : null;
}

/**
 * Reads VRAM usage, load and temperature of NVIDIA GPUs with nvidia-smi, returning nothing when the tool is not
 * installed. Once the GPUs are known, it skips the query while every NVIDIA card is runtime-suspended, since it would
 * wake them, and reports the last GPUs as idle with no temperature.
 *
 * @param {Gio.Cancellable|null} cancellable - Cancels the query.
 * @returns {Promise<GpuUsage[]>} - One entry per NVIDIA GPU.
 */
export async function readNvidiaGpus(cancellable) {
    if (!GLib.find_program_in_path('nvidia-smi')) {
        return [];
    }
    if (lastNvidiaGpus.length > 0 && areNvidiaCardsSuspended()) {
        return lastNvidiaGpus.map(gpu => ({...gpu, used: 0, load: 0, temperature: null}));
    }
    const process = Gio.Subprocess.new(
        [
            'nvidia-smi',
            '--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu',
            '--format=csv,noheader,nounits'
        ],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
    );
    const [stdout] = await process.communicate_utf8_async(null, cancellable);
    if (!process.get_successful()) {
        throw new Error(`nvidia-smi exited with status ${process.get_exit_status()}`);
    }
    lastNvidiaGpus = parseNvidiaCsv(stdout);
    return lastNvidiaGpus;
}

function areNvidiaCardsSuspended(drmPath = '/sys/class/drm') {
    const statuses = listCards(drmPath)
        .filter(card => readOptionalText(`${drmPath}/${card}/device/vendor`) === NVIDIA_VENDOR_ID)
        .map(card => isRuntimeSuspended(`${drmPath}/${card}/device`));
    return statuses.length > 0 && statuses.every(Boolean);
}

function listCards(drmPath) {
    return listNames(drmPath)
        .filter(name => /^card\d+$/.test(name))
        .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));
}

function isRuntimeSuspended(device) {
    return readOptionalText(`${device}/power/runtime_status`) === 'suspended';
}

/**
 * Parses nvidia-smi CSV output of index, name, used MiB, total MiB, load percentage and temperature, skipping rows it
 * cannot read. A load or temperature the card does not report, such as [N/A], is null.
 *
 * @param {string} text - The nvidia-smi output.
 * @returns {GpuUsage[]} - One entry per readable row.
 */
export function parseNvidiaCsv(text) {
    const gpus = [];
    for (const line of text.split('\n')) {
        const fields = line.split(',');
        if (fields.length < 6) {
            continue;
        }
        const used = Number(fields.at(-4).trim());
        const total = Number(fields.at(-3).trim());
        if (Number.isFinite(used) && total > 0) {
            gpus.push({
                id: `nvidia-${fields[0].trim()}`,
                name: fields.slice(1, -4).join(',').trim(),
                used: used * MIB,
                total: total * MIB,
                load: toOptionalNumber(fields.at(-2).trim()),
                temperature: toOptionalNumber(fields.at(-1).trim())
            });
        }
    }
    return gpus;
}

function toOptionalNumber(text) {
    const value = Number(text || NaN);
    return Number.isFinite(value) ? value : null;
}

function isCancelled(err) {
    return err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

/**
 * Lists the physical network interfaces, leaving out loopback, bridges, VPNs and container interfaces.
 *
 * @param {string} [netPath] - The network class directory to scan.
 * @returns {string[]} - Interface names in alphabetical order.
 */
export function listNetworkInterfaces(netPath = '/sys/class/net') {
    return listNames(netPath)
        .filter(name => GLib.file_test(`${netPath}/${name}/device`, GLib.FileTest.EXISTS))
        .sort();
}

/**
 * Reads an interface's negotiated link speed, which Wi-Fi and disconnected interfaces do not report.
 *
 * @param {string} name - The interface name.
 * @param {string} [netPath] - The network class directory.
 * @returns {number} - The link speed in Mbps, or 0 when it is unknown.
 */
export function readLinkSpeed(name, netPath = '/sys/class/net') {
    const speed = Number(readOptionalText(`${netPath}/${name}/speed`));
    return speed > 0 ? speed : 0;
}

/**
 * Reads the received and transmitted byte counters of every interface from /proc/net/dev.
 *
 * @returns {Map<string, NetCounters>} - Counters keyed by interface name.
 */
export function readNetCounters() {
    return parseNetDev(readText('/proc/net/dev'));
}

/**
 * Parses /proc/net/dev into received and transmitted byte counters per interface.
 *
 * @param {string} text - The contents of /proc/net/dev.
 * @returns {Map<string, NetCounters>} - Counters keyed by interface name.
 */
export function parseNetDev(text) {
    const counters = new Map();
    for (const line of text.split('\n').slice(2)) {
        const [name, values] = line.split(':');
        if (values) {
            const fields = values.trim().split(/\s+/).map(Number);
            counters.set(name.trim(), {rx: fields[0], tx: fields[8]});
        }
    }
    return counters;
}

/**
 * Computes download and upload rates between two counter samples, reporting 0 when a counter went backwards.
 *
 * @param {Map<string, NetCounters>|null} previous - The previous sample, or null when there is none yet.
 * @param {Map<string, NetCounters>} current - The current sample.
 * @param {number} seconds - Seconds between the two samples.
 * @returns {Map<string, {down: number, up: number}>} - Rates in Mbps keyed by interface name.
 */
export function netRates(previous, current, seconds) {
    const rates = new Map();
    for (const [name, {rx, tx}] of current) {
        const before = previous?.get(name);
        rates.set(name, {
            down: before && seconds > 0 ? toMbps(rx - before.rx, seconds) : 0,
            up: before && seconds > 0 ? toMbps(tx - before.tx, seconds) : 0
        });
    }
    return rates;
}

function toMbps(bytes, seconds) {
    return Math.max(bytes, 0) * 8 / seconds / 1e6;
}

/**
 * Lists the physical disks, leaving out loop, RAM, zram and device-mapper devices, which have no backing device.
 *
 * @param {string} [blockPath] - The block device directory to scan.
 * @returns {string[]} - Disk names, such as nvme0n1 or sda, in alphabetical order.
 */
export function listDisks(blockPath = '/sys/block') {
    return listOptionalNames(blockPath)
        .filter(name => GLib.file_test(`${blockPath}/${name}/device`, GLib.FileTest.EXISTS))
        .sort();
}

/**
 * Finds the partitions or disks a block device is stored on, following device-mapper devices, such as LUKS or LVM
 * volumes, down to the devices beneath them.
 *
 * @param {string} device - The device path, such as /dev/nvme0n1p3 or /dev/mapper/luks-1234.
 * @param {string} [classPath] - The block class directory.
 * @returns {string[]} - Partition or disk names, such as sda1, or an empty list when the device is unknown.
 */
export function partitionsOfDevice(device, classPath = '/sys/class/block') {
    return underlyingDevices(GLib.path_get_basename(readLinkOr(device, device)), classPath);
}

function readLinkOr(path, fallback) {
    try {
        return GLib.file_read_link(path);
    } catch {
        return fallback;
    }
}

function underlyingDevices(name, classPath) {
    const entry = `${classPath}/${name}`;
    if (!GLib.file_test(entry, GLib.FileTest.EXISTS)) return [];
    const slaves = listOptionalNames(`${entry}/slaves`).sort();
    if (slaves.length === 0) return [name];
    return [...new Set(slaves.flatMap(slave => underlyingDevices(slave, classPath)))];
}

/**
 * Reads the bytes read and written by every block device from /proc/diskstats.
 *
 * @returns {Map<string, DiskCounters>} - Counters keyed by device name.
 */
export function readDiskCounters() {
    return parseDiskstats(readText('/proc/diskstats'));
}

/**
 * Parses /proc/diskstats into bytes read and written per device, counting sectors as 512 bytes as the kernel does.
 *
 * @param {string} text - The contents of /proc/diskstats.
 * @returns {Map<string, DiskCounters>} - Counters keyed by device name.
 */
export function parseDiskstats(text) {
    const counters = new Map();
    for (const line of text.split('\n')) {
        const fields = line.trim().split(/\s+/);
        if (fields.length >= 10) {
            counters.set(fields[2], {read: Number(fields[5]) * SECTOR_BYTES, write: Number(fields[9]) * SECTOR_BYTES});
        }
    }
    return counters;
}

/**
 * Computes read and write rates between two disk counter samples, reporting 0 when a counter went backwards.
 *
 * @param {Map<string, DiskCounters>|null} previous - The previous sample, or null when there is none yet.
 * @param {Map<string, DiskCounters>} current - The current sample.
 * @param {number} seconds - Seconds between the two samples.
 * @returns {Map<string, {read: number, write: number}>} - Rates in MB/s keyed by device name.
 */
export function diskRates(previous, current, seconds) {
    const rates = new Map();
    for (const [name, {read, write}] of current) {
        const before = previous?.get(name);
        rates.set(name, {
            read: before && seconds > 0 ? Math.max(read - before.read, 0) / seconds / 1e6 : 0,
            write: before && seconds > 0 ? Math.max(write - before.write, 0) / seconds / 1e6 : 0
        });
    }
    return rates;
}

/**
 * Lists mounted filesystems backed by a block device, once per device, leaving out loop devices such as snaps.
 *
 * @returns {Mount[]} - The mounts in mount order.
 */
export function listMounts() {
    return parseMounts(readText('/proc/self/mounts'));
}

/**
 * Parses a mount table, keeping the first mount point of each block device and skipping loop devices, so bind mounts and
 * snaps do not appear twice or at all.
 *
 * @param {string} text - The contents of /proc/self/mounts.
 * @returns {Mount[]} - The mounts in mount order.
 */
export function parseMounts(text) {
    const mounts = new Map();
    for (const line of text.split('\n')) {
        const [device, target] = line.split(' ');
        if (device?.startsWith('/dev/') && !device.startsWith('/dev/loop') && target && !mounts.has(device)) {
            mounts.set(device, unescapeMountPath(target));
        }
    }
    return [...mounts].map(([device, mount]) => ({device, mount}));
}

/**
 * Reads every current mount point, including bind mounts and loop devices.
 *
 * @returns {Set<string>} - The mount points.
 */
export function readMountPoints() {
    return new Set(readText('/proc/self/mounts').split('\n').map(line => unescapeMountPath(line.split(' ')[1] ?? '')));
}

function unescapeMountPath(path) {
    return path.replace(/\\([0-7]{3})/g, (_match, octal) => String.fromCharCode(parseInt(octal, 8)));
}

/**
 * Reads how much of a mounted filesystem is used, counting space reserved for root as used, so it reaches 100% when
 * ordinary users can no longer write to it.
 *
 * @param {string} mount - The mount point.
 * @returns {Usage|null} - Used and total bytes, or null when the filesystem cannot be read.
 */
export function readDiskUsage(mount) {
    try {
        const info = Gio.File.new_for_path(mount).query_filesystem_info('filesystem::size,filesystem::free', null);
        const total = info.get_attribute_uint64('filesystem::size');
        return total > 0 ? {used: total - info.get_attribute_uint64('filesystem::free'), total} : null;
    } catch {
        return null;
    }
}

/**
 * Formats a usage reading for the top bar as a percentage, the used size, used and total size, or the percentage with
 * used and total size, such as 95% (31.2/32GB). Sizes are in decimal GB and TB (10^9 and 10^12 bytes), as drives are
 * sold and Files reports them, or in binary GiB and TiB (2^30 and 2^40 bytes), as memory is sized and GNOME System
 * Monitor reports it. The larger unit takes over once the rounded value reaches 1000GB or 1024GiB.
 *
 * @param {Usage} usage - Used and total bytes.
 * @param {string} mode - One of percent, value, size or both.
 * @param {number} [decimals] - Decimal places for the sizes; trailing zeros are dropped.
 * @param {boolean} [isBinary] - Whether to use GiB and TiB rather than GB and TB.
 * @returns {string} - The label text.
 */
export function formatUsage(usage, mode, decimals = 1, isBinary = false) {
    const sizes = isBinary ? BINARY_SIZES : DECIMAL_SIZES;
    const percent = `${Math.round(ratio(usage) * 100)}%`;
    const [used, usedUnit] = scaleSize(usage.used, decimals, sizes);
    const [total, totalUnit] = scaleSize(usage.total, decimals, sizes);
    const size = usedUnit === totalUnit ? `${used}/${total}${totalUnit}` : `${used}${usedUnit}/${total}${totalUnit}`;
    if (mode === 'value') return `${used}${usedUnit}`;
    if (mode === 'size') return size;
    if (mode === 'both') return `${percent} (${size})`;
    return percent;
}

// Rounding decides the unit, so 999.96GB shows as 1TB rather than 1000GB.
function scaleSize(bytes, decimals, {base, step, units}) {
    const value = Number((bytes / base).toFixed(decimals));
    return value < step ? [value, units[0]] : [Number((bytes / base / step).toFixed(decimals)), units[1]];
}

/**
 * Formats a rate for the top bar in bits (Kbps, Mbps or Gbps) or bytes (KB/s, MB/s or GB/s), either scaling each value to
 * the largest unit it reaches, such as 12% (123Mbps/1Gbps), or in one fixed unit, such as 12% (123/1000Mbps). Without a
 * maximum it shows only the rate, such as 123Mbps.
 *
 * @param {Usage} rate - The current rate and the maximum in bits per second, with a maximum of 0 when it is unknown.
 * @param {string} mode - One of percent, value, size or both.
 * @param {number} [decimals] - Decimal places, at least one below 10 when scaling automatically; trailing zeros are dropped.
 * @param {string} [unit] - Bits or bytes to scale automatically, or a fixed unit from FIXED_RATE_UNITS such as Mbps.
 * @returns {string} - The label text.
 */
export function formatRate(rate, mode, decimals = 0, unit = 'bits') {
    const [used, usedUnit] = scaleRate(rate.used, decimals, unit);
    if (rate.total <= 0 || mode === 'value') return `${used}${usedUnit}`;
    const [total, totalUnit] = scaleRate(rate.total, decimals, unit);
    const percent = `${Math.round(ratio(rate) * 100)}%`;
    const size = usedUnit === totalUnit ? `${used}/${total}${totalUnit}` : `${used}${usedUnit}/${total}${totalUnit}`;
    if (mode === 'size') return size;
    if (mode === 'both') return `${percent} (${size})`;
    return percent;
}

function scaleRate(bitsPerSecond, decimals, unit) {
    if (FIXED_RATE_UNITS[unit]) return [Number((bitsPerSecond / FIXED_RATE_UNITS[unit]).toFixed(decimals)), unit];
    const value = unit === 'bytes' ? bitsPerSecond / 8 : bitsPerSecond;
    const found = RATE_PREFIXES.findIndex(([limit]) => value >= limit);
    const natural = found < 0 ? RATE_PREFIXES.length - 1 : found;
    // A value that rounds up to 1000 moves to the next unit, so 999.6Kbps shows as 1Mbps rather than 1000Kbps.
    const index = natural > 0 && roundRate(value / RATE_PREFIXES[natural][0], decimals) >= 1000 ? natural - 1 : natural;
    const [divisor, prefix] = RATE_PREFIXES[index];
    return [roundRate(value / divisor, decimals), unit === 'bytes' ? `${prefix}B/s` : `${prefix}bps`];
}

// Single-digit values keep one decimal place, so 2.5Gbps does not round to 3Gbps.
function roundRate(value, decimals) {
    return Number(value.toFixed(value < 9.95 ? Math.max(decimals, 1) : decimals));
}

/**
 * Formats a temperature for the top bar, such as 62°C.
 *
 * @param {number} celsius - The temperature in degrees Celsius.
 * @param {number} [decimals] - Decimal places; trailing zeros are dropped.
 * @returns {string} - The label text.
 */
export function formatTemperature(celsius, decimals = 0) {
    return `${Number(celsius.toFixed(decimals))}°C`;
}

/**
 * Returns the used fraction of a reading, treating an empty total as unused.
 *
 * @param {Usage} usage - Used and total bytes.
 * @returns {number} - Utilization in the range 0 to 1.
 */
export function ratio(usage) {
    return usage.total > 0 ? Math.min(Math.max(usage.used / usage.total, 0), 1) : 0;
}

/**
 * Classifies a utilization fraction against the warning and critical percentage thresholds.
 *
 * @param {number} fraction - Utilization in the range 0 to 1.
 * @param {number} warning - The warning threshold as a percentage.
 * @param {number} critical - The critical threshold as a percentage.
 * @returns {string} - One of normal, warning or critical.
 */
export function usageLevel(fraction, warning, critical) {
    return valueLevel(fraction * 100, warning, critical);
}

/**
 * Classifies a value against warning and critical thresholds in the same unit.
 *
 * @param {number} value - The value, such as a percentage or a rate in Mbps.
 * @param {number} warning - The warning threshold.
 * @param {number} critical - The critical threshold.
 * @returns {string} - One of normal, warning or critical.
 */
export function valueLevel(value, warning, critical) {
    if (value >= critical) return 'critical';
    if (value >= warning) return 'warning';
    return 'normal';
}

function readOptionalText(path) {
    try {
        return readText(path).trim();
    } catch {
        return '';
    }
}

function readText(path) {
    const [, bytes] = GLib.file_get_contents(path);
    return decoder.decode(bytes);
}

function listOptionalNames(path) {
    try {
        return listNames(path);
    } catch {
        return [];
    }
}

function listNames(path) {
    const names = [];
    const enumerator = Gio.File.new_for_path(path).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    for (let info = enumerator.next_file(null); info; info = enumerator.next_file(null)) {
        names.push(info.get_name());
    }
    enumerator.close(null);
    return names;
}

/**
 * A reading measured against a limit, shared by every sensor family.
 *
 * @typedef {Object} Usage
 * @property {number} used - Used bytes, a percentage over a total of 100, degrees Celsius, or a rate in the stored unit.
 * @property {number} total - Total bytes, 100 for percentages, the maximum rate, or 0 when there is no maximum.
 */

/**
 * @typedef {Object} GpuUsage
 * @property {string} id - A stable identifier such as nvidia-0 or amd-card1.
 * @property {string} name - The GPU model name.
 * @property {number} used - Used VRAM in bytes.
 * @property {number} total - Total VRAM in bytes.
 * @property {number|null} load - GPU utilization as a percentage, or null when it is not reported.
 * @property {number|null} temperature - GPU temperature in degrees Celsius, or null when it is not reported.
 */

/**
 * @typedef {Object} NetCounters
 * @property {number} rx - Bytes received since the interface came up.
 * @property {number} tx - Bytes transmitted since the interface came up.
 */

/**
 * @typedef {Object} DiskCounters
 * @property {number} read - Bytes read since boot.
 * @property {number} write - Bytes written since boot.
 */

/**
 * @typedef {Object} Mount
 * @property {string} device - The block device, such as /dev/nvme0n1p3.
 * @property {string} mount - The mount point, such as /home.
 */
