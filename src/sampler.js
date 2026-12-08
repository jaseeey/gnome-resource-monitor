import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const decoder = new TextDecoder();
const MIB = 1024 * 1024;
const NVIDIA_VENDOR_ID = '0x10de';
let lastNvidiaGpus = [];

/**
 * Computes CPU utilisation between two samples of the aggregate `cpu` line in /proc/stat.
 *
 * @param {number[]|null} previous - The previous sample, or null when there is none yet.
 * @param {number[]} current - The current sample from parseCpuTimes.
 * @returns {number} - Utilisation in the range 0 to 1.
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
 * Reads VRAM usage of every GPU that reports it: AMD cards through sysfs and NVIDIA cards through nvidia-smi. A source
 * that fails is reported in errors without hiding the GPUs of the other source.
 *
 * @param {Gio.Cancellable} cancellable - Cancels the nvidia-smi query.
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

function isCancelled(err) {
    return err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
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
                total
            });
        }
    }
    return gpus;
}

function listCards(drmPath) {
    const cards = [];
    const enumerator = Gio.File.new_for_path(drmPath)
        .enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    for (let info = enumerator.next_file(null); info; info = enumerator.next_file(null)) {
        if (/^card\d+$/.test(info.get_name())) {
            cards.push(info.get_name());
        }
    }
    enumerator.close(null);
    return cards.sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));
}

function readOptionalText(path) {
    try {
        return readText(path).trim();
    } catch {
        return '';
    }
}

/**
 * Reads VRAM usage of NVIDIA GPUs with nvidia-smi, returning nothing when the tool is not installed. Once the GPUs are
 * known, it skips the query while every NVIDIA card is runtime-suspended, since it would wake them, and reports the last
 * GPUs as unused.
 *
 * @param {Gio.Cancellable} cancellable - Cancels the query.
 * @returns {Promise<GpuUsage[]>} - One entry per NVIDIA GPU.
 */
export async function readNvidiaGpus(cancellable) {
    if (!GLib.find_program_in_path('nvidia-smi')) {
        return [];
    }
    if (lastNvidiaGpus.length > 0 && areNvidiaCardsSuspended()) {
        return lastNvidiaGpus.map(gpu => ({...gpu, used: 0}));
    }
    const process = Gio.Subprocess.new(
        ['nvidia-smi', '--query-gpu=index,name,memory.used,memory.total', '--format=csv,noheader,nounits'],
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
        .map(card => readOptionalText(`${drmPath}/${card}/device/power/runtime_status`));
    return statuses.length > 0 && statuses.every(status => status === 'suspended');
}

/**
 * Parses nvidia-smi CSV output of index, name, used MiB and total MiB, skipping rows it cannot read.
 *
 * @param {string} text - The nvidia-smi output.
 * @returns {GpuUsage[]} - One entry per readable row.
 */
export function parseNvidiaCsv(text) {
    const gpus = [];
    for (const line of text.split('\n')) {
        const fields = line.split(',');
        if (fields.length < 4) {
            continue;
        }
        const index = fields[0].trim();
        const used = Number(fields.at(-2).trim());
        const total = Number(fields.at(-1).trim());
        if (Number.isFinite(used) && total > 0) {
            gpus.push({
                id: `nvidia-${index}`,
                name: fields.slice(1, -2).join(',').trim(),
                used: used * MIB,
                total: total * MIB
            });
        }
    }
    return gpus;
}

/**
 * Formats a usage reading for the top bar as a percentage, used and total size, or both, such as 95% (31.2/32GB).
 * Sizes are counted in units of 1024^3 bytes, the way most system monitors report GB.
 *
 * @param {Usage} usage - Used and total bytes.
 * @param {string} mode - One of percent, size or both.
 * @returns {string} - The label text.
 */
export function formatUsage(usage, mode) {
    const percent = `${Math.round(ratio(usage) * 100)}%`;
    const size = `${toGB(usage.used)}/${toGB(usage.total)}GB`;
    if (mode === 'size') return size;
    if (mode === 'both') return `${percent} (${size})`;
    return percent;
}

function toGB(bytes) {
    return Number((bytes / 1024 ** 3).toFixed(1));
}

/**
 * Returns the used fraction of a reading, treating an empty total as unused.
 *
 * @param {Usage} usage - Used and total bytes.
 * @returns {number} - Utilisation in the range 0 to 1.
 */
export function ratio(usage) {
    return usage.total > 0 ? Math.min(Math.max(usage.used / usage.total, 0), 1) : 0;
}

/**
 * Classifies a utilisation fraction against the warning and critical percentage thresholds.
 *
 * @param {number} fraction - Utilisation in the range 0 to 1.
 * @param {number} warning - The warning threshold as a percentage.
 * @param {number} critical - The critical threshold as a percentage.
 * @returns {string} - One of normal, warning or critical.
 */
export function usageLevel(fraction, warning, critical) {
    const percent = fraction * 100;
    if (percent >= critical) return 'critical';
    if (percent >= warning) return 'warning';
    return 'normal';
}

function readText(path) {
    const [, bytes] = GLib.file_get_contents(path);
    return decoder.decode(bytes);
}

/**
 * @typedef {Object} Usage
 * @property {number} used - Used bytes.
 * @property {number} total - Total bytes.
 */

/**
 * @typedef {Object} GpuUsage
 * @property {string} id - A stable identifier such as nvidia-0 or amd-card1.
 * @property {string} name - The GPU model name.
 * @property {number} used - Used VRAM in bytes.
 * @property {number} total - Total VRAM in bytes.
 */
