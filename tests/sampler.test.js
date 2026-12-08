import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {
    cpuUsage,
    diskRates,
    formatRate,
    formatTemperature,
    formatUsage,
    GB,
    GIB,
    listDisks,
    listNetworkInterfaces,
    netRates,
    parseCpuTimes,
    parseDiskstats,
    parseMeminfo,
    parseMounts,
    parseNetDev,
    parseNvidiaCsv,
    partitionsOfDevice,
    ratio,
    readAmdGpus,
    readCpuTemperature,
    readCpuTimes,
    readMemory,
    readNetCounters,
    usageLevel,
    valueLevel
} from '../src/sampler.js';
import {
    createSensor,
    displayModeLabel,
    displayModeOf,
    formatSensor,
    formatTopBar,
    hasDecimals,
    hasDisplayModes,
    isBinarySize,
    isGpuKind,
    isNetKind,
    kindTarget,
    loadSensors,
    saveSensors,
    sensorFamily,
    sensorIcon,
    sensorLevel,
    sensorName,
    thresholdUnit
} from '../src/sensors.js';

const netDevSample = 'Inter-|   Receive |  Transmit\n face |bytes packets|bytes\n'
    + '    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0\n'
    + 'enp7s0: 5000 4 0 0 0 0 0 3 1000 1 0 0 0 0 0 0\n';
const memorySensor = {kind: 'memory', warning: 75, critical: 90};
let failures = 0;
const schemaSource = Gio.SettingsSchemaSource.new_from_directory('tests/.schemas', null, false);
const schema = schemaSource.lookup('org.gnome.shell.extensions.resource-monitor', false);

function check(name, actual, expected) {
    const isEqual = JSON.stringify(actual) === JSON.stringify(expected);
    if (!isEqual) {
        failures++;
    }
    const detail = isEqual ? '' : `: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`;
    print(`${isEqual ? 'ok  ' : 'FAIL'} ${name}${detail}`);
}

function describe(name, body) {
    print(`\n${name}`);
    body();
}

function at(percent) {
    return {used: percent, total: 100};
}

function writeHwmon(root, path, text) {
    GLib.file_set_contents(`${root}/${path}`, text);
}

function makeDir(root, path) {
    GLib.mkdir_with_parents(`${root}/${path}`, 0o755);
}

function newSettings() {
    return new Gio.Settings({settings_schema: schema, backend: Gio.memory_settings_backend_new()});
}

describe('cpuUsage', () => {

    check('is 0 without a previous sample', cpuUsage(null, [1, 0, 1, 1]), 0);

    check('counts iowait as idle', cpuUsage([0, 0, 0, 0, 0, 0, 0, 0], [30, 0, 20, 40, 10, 0, 0, 0]), 0.5);

    check('handles no elapsed time', cpuUsage([1, 1, 1, 1], [1, 1, 1, 1]), 0);
});

describe('parseCpuTimes', () => {

    check('drops guest counters', parseCpuTimes('cpu  10 0 10 70 10 0 0 0 5 5\ncpu0 1 1 1 1\n'),
        [10, 0, 10, 70, 10, 0, 0, 0]);
});

describe('parseMeminfo', () => {

    check('uses MemAvailable',
        parseMeminfo('MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 400 kB\nSwapTotal: 200 kB\nSwapFree: 150 kB\n'), {
            memory: {used: 600 * 1024, total: 1000 * 1024},
            swap: {used: 50 * 1024, total: 200 * 1024}
        });

    check('reports no swap as zero',
        parseMeminfo('MemTotal: 10 kB\nMemAvailable: 5 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n').swap,
        {used: 0, total: 0});
});

describe('readCpuTemperature', () => {
    const hwmon = GLib.dir_make_tmp('hwmon-XXXXXX');
    makeDir(hwmon, 'hwmon0');
    makeDir(hwmon, 'hwmon1');
    writeHwmon(hwmon, 'hwmon0/name', 'nvme\n');
    writeHwmon(hwmon, 'hwmon0/temp1_input', '40000\n');
    writeHwmon(hwmon, 'hwmon1/name', 'k10temp\n');
    writeHwmon(hwmon, 'hwmon1/temp3_input', '70000\n');
    writeHwmon(hwmon, 'hwmon1/temp3_label', 'Tccd1\n');
    writeHwmon(hwmon, 'hwmon1/temp1_input', '61500\n');
    writeHwmon(hwmon, 'hwmon1/temp1_label', 'Tctl\n');

    check('uses Tctl without Tdie', readCpuTemperature(hwmon), 61.5);

    writeHwmon(hwmon, 'hwmon1/temp2_input', '51500\n');
    writeHwmon(hwmon, 'hwmon1/temp2_label', 'Tdie\n');

    check('prefers Tdie over the offset Tctl', readCpuTemperature(hwmon), 51.5);

    check('is null without a CPU sensor', readCpuTemperature('/nonexistent'), null);
});

describe('readAmdGpus', () => {

    check('finds no GPUs in an empty drm directory', readAmdGpus(GLib.dir_make_tmp('drm-XXXXXX')), []);

    check('throws for a missing directory', (() => {
        try {
            return readAmdGpus('/nonexistent');
        } catch {
            return 'threw';
        }
    })(), 'threw');
});

describe('parseNvidiaCsv', () => {

    check('reads several GPUs and commas in names',
        parseNvidiaCsv('0, NVIDIA GeForce RTX 5090, 1024, 32768, 42, 61\n1, Odd, Name, 0, 2048, [N/A], [N/A]\n\n'), [
            {id: 'nvidia-0', name: 'NVIDIA GeForce RTX 5090', used: GIB, total: 32 * GIB, load: 42, temperature: 61},
            {id: 'nvidia-1', name: 'Odd, Name', used: 0, total: 2 * GIB, load: null, temperature: null}
        ]);

    check('skips unsupported rows', parseNvidiaCsv('0, GPU, [N/A], [N/A], 0, 40\n0, GPU, 1, 2\n'), []);
});

describe('listNetworkInterfaces', () => {
    const net = GLib.dir_make_tmp('net-XXXXXX');
    makeDir(net, 'lo');
    makeDir(net, 'eth0/device');
    makeDir(net, 'enp7s0/device');

    check('skips loopback', listNetworkInterfaces(net).includes('lo'), false);

    check('lists only interfaces backed by a device, sorted', listNetworkInterfaces(net), ['enp7s0', 'eth0']);
});

describe('parseNetDev', () => {

    check('reads rx and tx bytes', [...parseNetDev(netDevSample)],
        [['lo', {rx: 100, tx: 100}], ['enp7s0', {rx: 5000, tx: 1000}]]);
});

describe('netRates', () => {

    check('converts bytes per second to Mbps', netRates(
        new Map([['eth', {rx: 0, tx: 0}]]),
        new Map([['eth', {rx: 25e6, tx: 125e3}]]),
        2
    ).get('eth'), {down: 100, up: 0.5});

    check('is 0 without a previous sample',
        netRates(null, new Map([['eth', {rx: 9, tx: 9}]]), 2).get('eth'), {down: 0, up: 0});

    check('is 0 when a counter resets', netRates(
        new Map([['eth', {rx: 500, tx: 500}]]),
        new Map([['eth', {rx: 100, tx: 100}]]),
        1
    ).get('eth'), {down: 0, up: 0});
});

describe('listDisks', () => {
    const block = GLib.dir_make_tmp('disks-XXXXXX');
    makeDir(block, 'sda/device');
    makeDir(block, 'nvme0n1/device');
    makeDir(block, 'loop0');
    makeDir(block, 'zram0');
    makeDir(block, 'dm-0');

    check('skips loop, zram and device-mapper entries',
        listDisks(block).some(name => /^(loop|zram|ram|dm-)/.test(name)), false);

    check('lists only devices backed by hardware, sorted', listDisks(block), ['nvme0n1', 'sda']);
});

describe('partitionsOfDevice', () => {
    const sys = GLib.dir_make_tmp('block-XXXXXX');
    for (const path of [
        'class/sda1',
        'class/nvme0n1',
        'class/dm-0/slaves/sda1',
        'class/dm-1/slaves/dm-0',
        'class/dm-1/slaves/nvme0n1',
        'dev'
    ]) {
        makeDir(sys, path);
    }
    Gio.File.new_for_path(`${sys}/dev/luks`).make_symbolic_link('../dm-0', null);

    check('keeps a partition', partitionsOfDevice('/dev/sda1', `${sys}/class`), ['sda1']);

    check('follows a device-mapper link through its layers',
        partitionsOfDevice(`${sys}/dev/luks`, `${sys}/class`), ['sda1']);

    check('collects every device under a spanning volume',
        partitionsOfDevice('/dev/dm-1', `${sys}/class`), ['sda1', 'nvme0n1']);

    check('is empty for an unknown device', partitionsOfDevice('/dev/nope', `${sys}/class`), []);
});

describe('parseDiskstats', () => {

    check('counts 512-byte sectors',
        [...parseDiskstats('   8       0 sda 100 0 2000 0 50 0 4000 0 0 0 0 0 0 0 0\n')],
        [['sda', {read: 2000 * 512, write: 4000 * 512}]]);
});

describe('diskRates', () => {

    check('converts bytes per second to MB/s', diskRates(
        new Map([['sda', {read: 0, write: 1e6}]]),
        new Map([['sda', {read: 2e6, write: 0}]]),
        2
    ).get('sda'), {read: 1, write: 0});
});

describe('parseMounts', () => {

    check('keeps block devices once and skips loop devices', parseMounts([
        '/dev/sda1 / ext4 rw 0 0',
        'tmpfs /tmp tmpfs rw 0 0',
        '/dev/loop0 /snap/core squashfs ro 0 0',
        '/dev/sda1 /srv/bind ext4 rw 0 0',
        '/dev/sdb1 /mnt/My\\040Disk ext4 rw 0 0'
    ].join('\n')), [{device: '/dev/sda1', mount: '/'}, {device: '/dev/sdb1', mount: '/mnt/My Disk'}]);
});

describe('formatUsage', () => {

    check('shows percent', formatUsage({used: GB, total: 4 * GB}, 'percent'), '25%');

    check('shows the value', formatUsage({used: 1.5 * GB, total: 4 * GB}, 'value'), '1.5GB');

    check('uses decimal GB', formatUsage({used: 0, total: 32 * GIB}, 'size'), '0/34.4GB');

    check('shows TB from 1000GB', [
        formatUsage({used: 1725.2 * GB, total: 3936.8 * GB}, 'both'),
        formatUsage({used: 806 * GB, total: 1000 * GB}, 'size'),
        formatUsage({used: 999.96 * GB, total: 2000 * GB}, 'value'),
        formatUsage({used: 999.94 * GB, total: 2000 * GB}, 'value', 1),
        formatUsage({used: 1725.2 * GB, total: 3936.8 * GB}, 'size', 2)
    ], ['44% (1.7/3.9TB)', '806GB/1TB', '1TB', '999.9GB', '1.73/3.94TB']);

    check('honours decimal places',
        formatUsage({used: 31.237 * GB, total: 32 * GB}, 'both', 2), '98% (31.24/32GB)');

    check('shows no decimal places when asked', formatUsage({used: 31.6 * GB, total: 32 * GB}, 'value', 0), '32GB');

    check('shows value and maximum', formatUsage({used: 1.5 * GB, total: 4 * GB}, 'size'), '1.5/4GB');

    check('shows percent with value and maximum', formatUsage({used: GB, total: 4 * GB}, 'both'), '25% (1/4GB)');

    check('keeps one decimal by default', formatUsage({used: 31.24 * GB, total: 32 * GB}, 'both'), '98% (31.2/32GB)');

    check('uses binary GiB when asked', formatUsage({used: 30994 * 2 ** 20, total: 32607 * 2 ** 20}, 'both', 1, true),
        '95% (30.3/31.8GiB)');

    check('shows TiB from 1024GiB', [
        formatUsage({used: 1023.94 * GIB, total: 2048 * GIB}, 'size', 1, true),
        formatUsage({used: 1023.96 * GIB, total: 2048 * GIB}, 'size', 1, true)
    ], ['1023.9GiB/2TiB', '1/2TiB']);
});

describe('formatRate', () => {

    check('shows the value', formatRate({used: 123.4e6, total: 1e9}, 'value'), '123Mbps');

    check('shows percent with value and maximum', formatRate({used: 123.4e6, total: 1e9}, 'both'),
        '12% (123Mbps/1Gbps)');

    check('shows whole units by default', formatRate({used: 23.45e6, total: 1e9}, 'size'), '23Mbps/1Gbps');

    check('keeps a decimal below 10',
        [formatRate({used: 2.5e9, total: 0}, 'value'), formatRate({used: 1.44e9, total: 0}, 'value')],
        ['2.5Gbps', '1.4Gbps']);

    check('moves up a unit when rounding reaches 1000', [
        formatRate({used: 999.6e3, total: 0}, 'value'),
        formatRate({used: 999.7e6 * 8, total: 0}, 'value', 0, 'bytes')
    ], ['1Mbps', '1GB/s']);

    check('honours decimal places', formatRate({used: 2.345e6, total: 1e9}, 'size', 2), '2.35Mbps/1Gbps');

    check('shares a unit when both values reach it',
        formatRate({used: 1.5e9, total: 2.5e9}, 'size', 1), '1.5/2.5Gbps');

    check('shows only the rate without a link speed', formatRate({used: 55e6, total: 0}, 'both'), '55Mbps');

    check('scales down to Kbps', formatRate({used: 12e3, total: 0}, 'value'), '12Kbps');

    check('shows tiny rates in Kbps', formatRate({used: 0, total: 0}, 'value'), '0Kbps');

    check('scales up to Gbps', formatRate({used: 9.5e9, total: 0}, 'value', 1), '9.5Gbps');

    check('shows bytes', formatRate({used: 800e6, total: 8e9}, 'both', 0, 'bytes'), '10% (100MB/s/1GB/s)');

    check('pins a fixed unit', [
        formatRate({used: 123.4e6, total: 1e9}, 'both', 0, 'Mbps'),
        formatRate({used: 2.5e9, total: 0}, 'value', 0, 'Mbps'),
        formatRate({used: 400e3, total: 0}, 'value', 0, 'Mbps'),
        formatRate({used: 800e6, total: 0}, 'value', 1, 'GB/s')
    ], ['12% (123/1000Mbps)', '2500Mbps', '0Mbps', '0.1GB/s']);
});

describe('formatTemperature', () => {

    check('rounds to whole degrees by default and honours decimals',
        [formatTemperature(62.44), formatTemperature(62.44, 1)], ['62°C', '62.4°C']);
});

describe('ratio', () => {

    check('is 0 for an empty total', ratio({used: 0, total: 0}), 0);
});

describe('usageLevel', () => {

    check('is normal below the warning threshold', usageLevel(0.5, 75, 90), 'normal');

    check('is warning at the warning threshold', usageLevel(0.75, 75, 90), 'warning');

    check('is critical at the critical threshold', usageLevel(0.9, 75, 90), 'critical');

    check('is critical when critical sits below warning', usageLevel(0.6, 75, 50), 'critical');
});

describe('valueLevel', () => {

    check('compares in the same unit',
        [valueLevel(500, 750, 900), valueLevel(800, 750, 900), valueLevel(950, 750, 900)],
        ['normal', 'warning', 'critical']);
});

describe('createSensor', () => {

    check('scales network thresholds to the link speed', createSensor('net-down:eth', 2500), {
        kind: 'net-down:eth', display: 'percent', warning: 1875, critical: 2250, decimals: 0, unit: 'bits', label: ''
    });

    check('assumes 1000 Mbps without a link speed',
        [createSensor('net-up:wlan', 0).warning, createSensor('memory').critical], [750, 90]);

    check('shows disk rates in bytes', createSensor('disk-write:sda'), {
        kind: 'disk-write:sda', display: 'percent', warning: 750, critical: 900, decimals: 0, unit: 'bytes', label: ''
    });

    check('uses degree thresholds for temperatures',
        [createSensor('cpu-temp').warning, createSensor('gpu-temp:nvidia-0').critical], [80, 95]);
});

describe('displayModeOf', () => {

    check('forces percent for CPU', displayModeOf({kind: 'cpu', display: 'both'}), 'percent');

    check('keeps the mode for VRAM', displayModeOf({kind: 'gpu:nvidia-0', display: 'both'}), 'both');

    check('shows the value for temperatures and disk rates', [
        displayModeOf({kind: 'cpu-temp', display: 'both'}),
        displayModeOf({kind: 'disk-read:sda', display: 'both'})
    ], ['value', 'value']);
});

describe('hasDisplayModes', () => {

    check('needs a size or a network maximum',
        ['cpu', 'memory', 'disk:/', 'net-up:eth', 'disk-read:sda', 'cpu-temp', 'gpu-load:nvidia-0']
            .map(hasDisplayModes),
        [false, true, true, true, false, false, false]);
});

describe('hasDecimals', () => {

    check('is false only for percentages',
        ['cpu', 'gpu-load:nvidia-0', 'memory', 'disk-write:sda', 'gpu-temp:nvidia-0'].map(hasDecimals),
        [false, false, true, true, true]);
});

describe('sensorFamily', () => {

    check('maps kinds to percent, size, rate or temperature',
        ['cpu', 'gpu:amd-card1', 'disk:/home', 'disk-read:sda', 'net-down:eth', 'cpu-temp', 'gpu-load:x']
            .map(sensorFamily),
        ['percent', 'size', 'size', 'rate', 'rate', 'temperature', 'percent']);
});

describe('isGpuKind', () => {

    check('recognises GPU kinds',
        [isGpuKind('gpu:nvidia-0'), isGpuKind('gpu-load:nvidia-0'), isGpuKind('gpu-temp:nvidia-0'), isGpuKind('swap')],
        [true, true, true, false]);
});

describe('isNetKind', () => {

    check('recognises network kinds', [isNetKind('net-up:eth'), isNetKind('cpu')], [true, false]);
});

describe('kindTarget', () => {

    check('returns the interface of a network kind', kindTarget('net-up:eth'), 'eth');

    check('keeps colons and slashes in mount points', kindTarget('disk:/mnt/a:b'), '/mnt/a:b');
});

describe('sensorIcon', () => {

    check('maps CPU and GPU memory', [sensorIcon('cpu'), sensorIcon('gpu:nvidia-0')],
        ['processor-symbolic', 'gpu-symbolic']);

    check('maps temperature, load and disk sensors',
        ['cpu-temp', 'gpu-temp:x', 'gpu-load:x', 'disk:/', 'disk-read:sda', 'disk-write:sda'].map(sensorIcon),
        ['temperature-symbolic', 'temperature-symbolic', 'gauge-symbolic', 'drive-symbolic', 'drive-read-symbolic',
            'drive-write-symbolic']);

    check('maps network sensors', [sensorIcon('net-down:eth'), sensorIcon('net-up:eth')],
        ['download-symbolic', 'upload-symbolic']);
});

describe('sensorName', () => {

    check('uses the GPU model', sensorName('gpu:nvidia-0', new Map([['gpu:nvidia-0', 'RTX']])), 'VRAM (RTX)');

    check('falls back to the GPU id', sensorName('gpu:nvidia-1', new Map()), 'VRAM (nvidia-1)');

    check('names downstream', sensorName('net-down:eth', new Map()), 'Downstream (eth)');

    check('names upstream', sensorName('net-up:eth', new Map()), 'Upstream (eth)');

    check('names temperature, load and disk sensors', [
        sensorName('cpu-temp', new Map()),
        sensorName('gpu-temp:nvidia-0', new Map([['gpu:nvidia-0', 'RTX']])),
        sensorName('gpu-load:amd-card1', new Map()),
        sensorName('disk:/home', new Map()),
        sensorName('disk-read:sda', new Map()),
        sensorName('disk-write:nvme0n1', new Map())
    ], ['CPU temperature', 'GPU temperature (RTX)', 'GPU load (amd-card1)', 'Disk (/home)', 'Disk read (sda)',
        'Disk write (nvme0n1)']);

    check('names the partition under a mount', [
        sensorName('disk:/data', new Map([['disk:/data', 'sda1 and nvme0n1']])),
        sensorName('disk-read:sda', new Map())
    ], ['Disk (/data on sda1 and nvme0n1)', 'Disk read (sda)']);
});

describe('sensorLevel', () => {

    check('rises without a margin',
        [sensorLevel(memorySensor, at(76), 'normal', 5), sensorLevel(memorySensor, at(91), 'warning', 5)],
        ['warning', 'critical']);

    check('holds a level within the switch-back margin',
        [sensorLevel(memorySensor, at(72), 'warning', 5), sensorLevel(memorySensor, at(86), 'critical', 5)],
        ['warning', 'critical']);

    check('drops a level past the switch-back margin', [
        sensorLevel(memorySensor, at(71), 'warning', 5),
        sensorLevel(memorySensor, at(85), 'critical', 5),
        sensorLevel(memorySensor, at(50), 'critical', 5)
    ], ['normal', 'warning', 'normal']);

    check('drops at once without a margin', sensorLevel(memorySensor, at(74.9), 'warning'), 'normal');

    check('compares temperatures in degrees',
        sensorLevel({kind: 'cpu-temp', warning: 80, critical: 95}, {used: 85, total: 0}), 'warning');

    check('compares network sensors in Mbps',
        sensorLevel({kind: 'net-up:eth', warning: 100, critical: 200}, {used: 150, total: 1000}), 'warning');
});

describe('isBinarySize', () => {

    check('uses binary units for memory and decimal units for disks',
        ['memory', 'swap', 'gpu:nvidia-0', 'disk:/'].map(isBinarySize), [true, true, true, false]);
});

describe('formatSensor', () => {

    check('shows VRAM in GiB', formatSensor({kind: 'gpu:nvidia-0', display: 'both', decimals: 1, unit: 'bits', label: ''},
        {used: 30994 * 2 ** 20, total: 32607 * 2 ** 20}), '95% (30.3/31.8GiB)');

    check('shows disks in GB', formatSensor({kind: 'disk:/', display: 'size', decimals: 1, unit: 'bits', label: ''},
        {used: 806e9, total: 1e12}), '806GB/1TB');

    check('formats network rates',
        formatSensor({kind: 'net-down:eth', display: 'size', decimals: 0, unit: 'bits', label: ''},
            {used: 40, total: 1000}),
        '40Mbps/1Gbps');

    check('shows network rates in bytes',
        formatSensor({kind: 'net-down:eth', display: 'value', decimals: 0, unit: 'bytes', label: ''},
            {used: 800, total: 1000}),
        '100MB/s');

    check('converts disk rates from MB/s',
        ['bytes', 'bits'].map(unit => formatSensor({kind: 'disk-read:sda', display: 'both', decimals: 0, unit},
            {used: 123, total: 0})),
        ['123MB/s', '984Mbps']);

    check('formats temperatures and GPU load', [
        formatSensor({kind: 'cpu-temp', display: 'both', decimals: 1}, {used: 62.44, total: 0}),
        formatSensor({kind: 'gpu-load:nvidia-0', display: 'both', decimals: 0}, {used: 42, total: 100})
    ], ['62.4°C', '42%']);
});

describe('formatTopBar', () => {

    check('puts the label in square brackets', [
        formatTopBar({kind: 'disk:/home', display: 'percent', decimals: 1, label: 'Work'}, {used: 54, total: 100}),
        formatTopBar({kind: 'disk:/home', display: 'percent', decimals: 1, label: ''}, {used: 54, total: 100})
    ], ['[Work] 54%', '54%']);
});

describe('displayModeLabel', () => {

    check('uses GiB for memory',
        ['percent', 'value', 'size', 'both'].map(mode => displayModeLabel('memory', mode)),
        ['Percentage: 98%', 'Value: 31.2GiB', 'Value/max: 31.2/32GiB', 'Both: 98% (31.2/32GiB)']);

    check('uses GB and TB for disks', displayModeLabel('disk:/', 'both'), 'Both: 41% (412GB/1TB)');

    check('uses Mbps for network',
        ['percent', 'value', 'size', 'both'].map(mode => displayModeLabel('net-down:eth', mode)),
        ['Percentage: 12%', 'Value: 123Mbps', 'Value/max: 123Mbps/1Gbps', 'Both: 12% (123Mbps/1Gbps)']);

    check('follows a fixed rate unit', displayModeLabel('net-down:eth', 'both', 0, 'Mbps'),
        'Both: 12% (123/1000Mbps)');

    check('follows the chosen rate unit', displayModeLabel('net-down:eth', 'value', 1, 'bytes'), 'Value: 15.4MB/s');

    check('uses the given decimals', displayModeLabel('memory', 'value', 2), 'Value: 31.2GiB');

    check('rounds to whole GiB', displayModeLabel('memory', 'value', 0), 'Value: 31GiB');
});

describe('thresholdUnit', () => {

    check('converts from the stored unit', [
        thresholdUnit({kind: 'net-down:eth', unit: 'bits', label: ''}),
        thresholdUnit({kind: 'net-down:eth', unit: 'bytes', label: ''}),
        thresholdUnit({kind: 'net-down:eth', unit: 'Gbps'}),
        thresholdUnit({kind: 'disk-read:sda', unit: 'bytes', label: ''}),
        thresholdUnit({kind: 'disk-read:sda', unit: 'Mbps', label: ''}),
        thresholdUnit({kind: 'disk-read:sda', unit: 'KB/s'})
    ], [['Mbps', 1], ['MB/s', 0.125], ['Gbps', 0.001], ['MB/s', 1], ['Mbps', 8], ['KB/s', 1000]]);
});

describe('loadSensors', () => {

    check('reads the defaults', loadSensors(newSettings()).map(sensor => [sensor.kind, sensor.decimals]),
        [['cpu', 0], ['memory', 1], ['swap', 1]]);

    const legacy = newSettings();
    legacy.set_value('sensors', new GLib.Variant('a(ssdd)', [['net-up:eth', 'value', 100, 200]]));

    check('carries over the earlier format', loadSensors(legacy), [
        {kind: 'net-up:eth', display: 'value', warning: 100, critical: 200, decimals: 0, unit: 'bits', label: ''}
    ]);

    const labelled = newSettings();
    labelled.set_value('sensor-config', new GLib.Variant('aa{sv}', [
        {kind: GLib.Variant.new_string('cpu'), label: GLib.Variant.new_string('  Box  ')}
    ]));

    check('trims labels', loadSensors(labelled)[0].label, 'Box');

    const unitless = newSettings();
    unitless.set_value('sensor-config', new GLib.Variant('aa{sv}', [
        {kind: GLib.Variant.new_string('disk-read:sda')}
    ]));

    check('fills defaults for fields missing from stored sensors', loadSensors(unitless), [
        {kind: 'disk-read:sda', display: 'percent', warning: 750, critical: 900, decimals: 0, unit: 'bytes', label: ''}
    ]);
});

describe('saveSensors', () => {
    const saved = [
        {kind: 'gpu:nvidia-0', display: 'both', warning: 80, critical: 93.5, decimals: 2, unit: 'bits', label: ''},
        {kind: 'disk-read:sda', display: 'value', warning: 300, critical: 500, decimals: 1, unit: 'bytes', label: ''},
        {kind: 'net-up:eth', display: 'both', warning: 100, critical: 200, decimals: 0, unit: 'Mbps', label: ''}
    ];
    const roundTrip = newSettings();
    saveSensors(roundTrip, saved);

    check('round-trips through loadSensors', loadSensors(roundTrip), saved);

    const legacy = newSettings();
    legacy.set_value('sensors', new GLib.Variant('a(ssdd)', [['net-up:eth', 'value', 100, 200]]));
    saveSensors(legacy, loadSensors(legacy));

    check('replaces the earlier format', legacy.get_user_value('sensor-config') !== null, true);

    check('clears the earlier format', legacy.get_user_value('sensors'), null);

    const labelled = newSettings();
    saveSensors(labelled, [{...saved[0], label: 'Main'}]);

    check('round-trips labels', loadSensors(labelled)[0].label, 'Main');
});

describe('settings schema', () => {

    check('has sensible defaults', ['average-samples', 'switch-back-margin', 'panel-index']
        .map(key => newSettings().get_uint(key)).concat(newSettings().get_string('panel-box')), [1, 5, 0, 'right']);
});

describe('live host smoke checks', () => {

    check('readCpuTimes reads 8 counters', readCpuTimes().length, 8);

    check('readMemory reads a total', readMemory().memory.total > 0, true);

    check('readCpuTemperature reads a value or nothing', (() => {
        const temperature = readCpuTemperature();
        return temperature === null || temperature > 0;
    })(), true);

    check('readNetCounters reads loopback', readNetCounters().has('lo'), true);
});

print(failures ? `${failures} failed` : 'all passed');
imports.system.exit(failures ? 1 : 0);
