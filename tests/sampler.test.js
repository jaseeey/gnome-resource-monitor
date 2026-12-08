import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {
    cpuUsage,
    diskRates,
    formatRate,
    formatTemperature,
    formatUsage,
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

const GIB = 1024 ** 3;
const GB = 1e9;
let failures = 0;

function check(name, actual, expected) {
    const isEqual = JSON.stringify(actual) === JSON.stringify(expected);
    if (!isEqual) {
        failures++;
    }
    const detail = isEqual ? '' : `: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`;
    print(`${isEqual ? 'ok  ' : 'FAIL'} ${name}${detail}`);
}

check('parseCpuTimes drops guest counters', parseCpuTimes('cpu  10 0 10 70 10 0 0 0 5 5\ncpu0 1 1 1 1\n'),
    [10, 0, 10, 70, 10, 0, 0, 0]);
check('cpuUsage is 0 without a previous sample', cpuUsage(null, [1, 0, 1, 1]), 0);
check('cpuUsage counts iowait as idle', cpuUsage([0, 0, 0, 0, 0, 0, 0, 0], [30, 0, 20, 40, 10, 0, 0, 0]), 0.5);
check('cpuUsage handles no elapsed time', cpuUsage([1, 1, 1, 1], [1, 1, 1, 1]), 0);
check('parseMeminfo uses MemAvailable',
    parseMeminfo('MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 400 kB\nSwapTotal: 200 kB\nSwapFree: 150 kB\n'), {
    memory: {used: 600 * 1024, total: 1000 * 1024},
    swap: {used: 50 * 1024, total: 200 * 1024}
});
check('parseMeminfo with no swap',
    parseMeminfo('MemTotal: 10 kB\nMemAvailable: 5 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n').swap, {used: 0, total: 0});
check('parseNvidiaCsv reads several GPUs and commas in names',
    parseNvidiaCsv('0, NVIDIA GeForce RTX 5090, 1024, 32768, 42, 61\n1, Odd, Name, 0, 2048, [N/A], [N/A]\n\n'), [
    {id: 'nvidia-0', name: 'NVIDIA GeForce RTX 5090', used: GIB, total: 32 * GIB, load: 42, temperature: 61},
    {id: 'nvidia-1', name: 'Odd, Name', used: 0, total: 2 * GIB, load: null, temperature: null}
]);
check('parseNvidiaCsv skips unsupported rows', parseNvidiaCsv('0, GPU, [N/A], [N/A], 0, 40\n0, GPU, 1, 2\n'), []);
check('formatUsage percent', formatUsage({used: GB, total: 4 * GB}, 'percent'), '25%');
check('formatUsage value', formatUsage({used: 1.5 * GB, total: 4 * GB}, 'value'), '1.5GB');
check('formatUsage uses decimal GB', formatUsage({used: 0, total: 32 * GIB}, 'size'), '0/34.4GB');
check('formatUsage shows TB from 1000GB', [
    formatUsage({used: 1725.2 * GB, total: 3936.8 * GB}, 'both'),
    formatUsage({used: 806 * GB, total: 1000 * GB}, 'size'),
    formatUsage({used: 999.96 * GB, total: 2000 * GB}, 'value'),
    formatUsage({used: 999.94 * GB, total: 2000 * GB}, 'value', 1),
    formatUsage({used: 1725.2 * GB, total: 3936.8 * GB}, 'size', 2)
], ['44% (1.7/3.9TB)', '806GB/1TB', '1TB', '999.9GB', '1.73/3.94TB']);
check('formatRate value', formatRate({used: 123.4e6, total: 1e9}, 'value'), '123Mbps');
check('formatUsage honours decimal places', formatUsage({used: 31.237 * GB, total: 32 * GB}, 'both', 2), '98% (31.24/32GB)');
check('formatUsage with no decimal places', formatUsage({used: 31.6 * GB, total: 32 * GB}, 'value', 0), '32GB');
check('formatUsage size', formatUsage({used: 1.5 * GB, total: 4 * GB}, 'size'), '1.5/4GB');
check('formatUsage both', formatUsage({used: GB, total: 4 * GB}, 'both'), '25% (1/4GB)');
check('formatUsage keeps one decimal', formatUsage({used: 31.24 * GB, total: 32 * GB}, 'both'), '98% (31.2/32GB)');
check('ratio of an empty total is 0', ratio({used: 0, total: 0}), 0);
check('usageLevel normal', usageLevel(0.5, 75, 90), 'normal');
check('usageLevel warning at threshold', usageLevel(0.75, 75, 90), 'warning');
check('usageLevel critical at threshold', usageLevel(0.9, 75, 90), 'critical');
check('usageLevel critical wins when below warning', usageLevel(0.6, 75, 50), 'critical');
check('readCpuTimes reads 8 live counters', readCpuTimes().length, 8);
check('readMemory reads a live total', readMemory().memory.total > 0, true);
check('readAmdGpus scans live sysfs without throwing', Array.isArray(readAmdGpus()), true);
check('readAmdGpus throws for a missing directory', (() => {
    try {
        return readAmdGpus('/nonexistent');
    } catch {
        return 'threw';
    }
})(), 'threw');
check('displayModeOf forces percent for CPU', displayModeOf({kind: 'cpu', display: 'both'}), 'percent');
check('displayModeOf keeps the mode for VRAM', displayModeOf({kind: 'gpu:nvidia-0', display: 'both'}), 'both');
check('displayModeOf shows the value for temperatures and disk rates',
    [displayModeOf({kind: 'cpu-temp', display: 'both'}), displayModeOf({kind: 'disk-read:sda', display: 'both'})],
    ['value', 'value']);
check('hasDisplayModes needs a size or a network maximum',
    ['cpu', 'memory', 'disk:/', 'net-up:eth', 'disk-read:sda', 'cpu-temp', 'gpu-load:nvidia-0'].map(hasDisplayModes),
    [false, true, true, true, false, false, false]);
check('hasDecimals is false only for percentages',
    ['cpu', 'gpu-load:nvidia-0', 'memory', 'disk-write:sda', 'gpu-temp:nvidia-0'].map(hasDecimals),
    [false, false, true, true, true]);
check('sensorFamily',
    ['cpu', 'gpu:amd-card1', 'disk:/home', 'disk-read:sda', 'net-down:eth', 'cpu-temp', 'gpu-load:x'].map(sensorFamily),
    ['percent', 'size', 'size', 'rate', 'rate', 'temperature', 'percent']);
check('isGpuKind',
    [isGpuKind('gpu:nvidia-0'), isGpuKind('gpu-load:nvidia-0'), isGpuKind('gpu-temp:nvidia-0'), isGpuKind('swap')],
    [true, true, true, false]);
check('sensorIcon', [sensorIcon('cpu'), sensorIcon('gpu:nvidia-0')], ['processor-symbolic', 'gpu-symbolic']);
check('sensorName uses the GPU model', sensorName('gpu:nvidia-0', new Map([['gpu:nvidia-0', 'RTX']])), 'VRAM (RTX)');
check('sensorName falls back to the GPU id', sensorName('gpu:nvidia-1', new Map()), 'VRAM (nvidia-1)');
const NET_DEV = 'Inter-|   Receive |  Transmit\n face |bytes packets|bytes\n'
    + '    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0\n'
    + 'enp7s0: 5000 4 0 0 0 0 0 3 1000 1 0 0 0 0 0 0\n';
check('parseNetDev reads rx and tx bytes',
    [...parseNetDev(NET_DEV)], [['lo', {rx: 100, tx: 100}], ['enp7s0', {rx: 5000, tx: 1000}]]);
check('netRates converts bytes per second to Mbps', netRates(
    new Map([['eth', {rx: 0, tx: 0}]]),
    new Map([['eth', {rx: 25e6, tx: 125e3}]]),
    2
).get('eth'), {down: 100, up: 0.5});
check('netRates is 0 without a previous sample',
    netRates(null, new Map([['eth', {rx: 9, tx: 9}]]), 2).get('eth'), {down: 0, up: 0});
check('netRates is 0 when a counter resets', netRates(
    new Map([['eth', {rx: 500, tx: 500}]]),
    new Map([['eth', {rx: 100, tx: 100}]]),
    1
).get('eth'), {down: 0, up: 0});
check('formatRate both', formatRate({used: 123.4e6, total: 1e9}, 'both'), '12% (123Mbps/1Gbps)');
check('formatRate shows whole units by default', formatRate({used: 23.45e6, total: 1e9}, 'size'), '23Mbps/1Gbps');
check('formatRate keeps a decimal below 10', [formatRate({used: 2.5e9, total: 0}, 'value'),
    formatRate({used: 1.44e9, total: 0}, 'value')], ['2.5Gbps', '1.4Gbps']);
check('formatRate moves up a unit when rounding reaches 1000',
    [formatRate({used: 999.6e3, total: 0}, 'value'), formatRate({used: 999.7e6 * 8, total: 0}, 'value', 0, 'bytes')],
    ['1Mbps', '1GB/s']);
check('formatRate honours decimal places', formatRate({used: 2.345e6, total: 1e9}, 'size', 2), '2.35Mbps/1Gbps');
check('formatRate shares a unit when both values reach it', formatRate({used: 1.5e9, total: 2.5e9}, 'size', 1), '1.5/2.5Gbps');
check('formatRate shows only the rate without a link speed', formatRate({used: 55e6, total: 0}, 'both'), '55Mbps');
check('formatRate scales down to Kbps', formatRate({used: 12e3, total: 0}, 'value'), '12Kbps');
check('formatRate shows tiny rates in Kbps', formatRate({used: 0, total: 0}, 'value'), '0Kbps');
check('formatRate scales up to Gbps', formatRate({used: 9.5e9, total: 0}, 'value', 1), '9.5Gbps');
check('formatRate shows bytes', formatRate({used: 800e6, total: 8e9}, 'both', 0, 'bytes'), '10% (100MB/s/1GB/s)');
check('formatRate pins a fixed unit', [
    formatRate({used: 123.4e6, total: 1e9}, 'both', 0, 'Mbps'),
    formatRate({used: 2.5e9, total: 0}, 'value', 0, 'Mbps'),
    formatRate({used: 400e3, total: 0}, 'value', 0, 'Mbps'),
    formatRate({used: 800e6, total: 0}, 'value', 1, 'GB/s')
], ['12% (123/1000Mbps)', '2500Mbps', '0Mbps', '0.1GB/s']);
check('formatTemperature', [formatTemperature(62.44), formatTemperature(62.44, 1)], ['62°C', '62.4°C']);
check('valueLevel compares in the same unit',
    [valueLevel(500, 750, 900), valueLevel(800, 750, 900), valueLevel(950, 750, 900)],
    ['normal', 'warning', 'critical']);
check('createSensor scales network thresholds to the link speed', createSensor('net-down:eth', 2500),
    {kind: 'net-down:eth', display: 'percent', warning: 1875, critical: 2250, decimals: 0, unit: 'bits', label: ''});
check('createSensor assumes 1000 Mbps without a link speed',
    [createSensor('net-up:wlan', 0).warning, createSensor('memory').critical],
    [750, 90]);
check('createSensor shows disk rates in bytes', createSensor('disk-write:sda'),
    {kind: 'disk-write:sda', display: 'percent', warning: 750, critical: 900, decimals: 0, unit: 'bytes', label: ''});
check('createSensor uses degree thresholds for temperatures',
    [createSensor('cpu-temp').warning, createSensor('gpu-temp:nvidia-0').critical], [80, 95]);
const memorySensor = {kind: 'memory', warning: 75, critical: 90};
const at = percent => ({used: percent, total: 100});
check('sensorLevel rises without a margin',
    [sensorLevel(memorySensor, at(76), 'normal', 5), sensorLevel(memorySensor, at(91), 'warning', 5)],
    ['warning', 'critical']);
check('sensorLevel holds a level within the switch-back margin',
    [sensorLevel(memorySensor, at(72), 'warning', 5), sensorLevel(memorySensor, at(86), 'critical', 5)],
    ['warning', 'critical']);
check('sensorLevel drops a level past the switch-back margin',
    [sensorLevel(memorySensor, at(71), 'warning', 5), sensorLevel(memorySensor, at(85), 'critical', 5),
        sensorLevel(memorySensor, at(50), 'critical', 5)],
    ['normal', 'warning', 'normal']);
check('sensorLevel without a margin drops at once', sensorLevel(memorySensor, at(74.9), 'warning'), 'normal');
check('sensorLevel compares temperatures in degrees',
    sensorLevel({kind: 'cpu-temp', warning: 80, critical: 95}, {used: 85, total: 0}), 'warning');
check('sensorLevel uses Mbps for network sensors',
    sensorLevel({kind: 'net-up:eth', warning: 100, critical: 200}, {used: 150, total: 1000}),
    'warning');
check('formatSensor formats network rates',
    formatSensor({kind: 'net-down:eth', display: 'size', decimals: 0, unit: 'bits', label: ''}, {used: 40, total: 1000}),
    '40Mbps/1Gbps');
check('formatSensor shows network rates in bytes',
    formatSensor({kind: 'net-down:eth', display: 'value', decimals: 0, unit: 'bytes', label: ''}, {used: 800, total: 1000}),
    '100MB/s');
check('formatSensor converts disk rates from MB/s',
    ['bytes', 'bits'].map(unit => formatSensor({kind: 'disk-read:sda', display: 'both', decimals: 0, unit},
        {used: 123, total: 0})),
    ['123MB/s', '984Mbps']);
check('formatSensor formats temperatures and GPU load', [
    formatSensor({kind: 'cpu-temp', display: 'both', decimals: 1}, {used: 62.44, total: 0}),
    formatSensor({kind: 'gpu-load:nvidia-0', display: 'both', decimals: 0}, {used: 42, total: 100})
], ['62.4°C', '42%']);
check('formatTopBar puts the label in square brackets', [
    formatTopBar({kind: 'disk:/home', display: 'percent', decimals: 1, label: 'Work'}, {used: 54, total: 100}),
    formatTopBar({kind: 'disk:/home', display: 'percent', decimals: 1, label: ''}, {used: 54, total: 100})
], ['[Work] 54%', '54%']);
check('network kind helpers',
    [isNetKind('net-up:eth'), kindTarget('net-up:eth'), sensorName('net-down:eth', new Map())],
    [true, 'eth', 'Downstream (eth)']);
check('kindTarget keeps colons and slashes in mount points', kindTarget('disk:/mnt/a:b'), '/mnt/a:b');
check('sensorName names the new sensors', [
    sensorName('cpu-temp', new Map()),
    sensorName('gpu-temp:nvidia-0', new Map([['gpu:nvidia-0', 'RTX']])),
    sensorName('gpu-load:amd-card1', new Map()),
    sensorName('disk:/home', new Map()),
    sensorName('disk-read:sda', new Map()),
    sensorName('disk-write:nvme0n1', new Map())
], ['CPU temperature', 'GPU temperature (RTX)', 'GPU load (amd-card1)', 'Disk (/home)', 'Disk read (sda)',
    'Disk write (nvme0n1)']);
check('new sensor icons',
    ['cpu-temp', 'gpu-temp:x', 'gpu-load:x', 'disk:/', 'disk-read:sda', 'disk-write:sda'].map(sensorIcon),
    ['temperature-symbolic', 'temperature-symbolic', 'gauge-symbolic', 'drive-symbolic', 'drive-read-symbolic',
        'drive-write-symbolic']);
check('parseDiskstats counts 512-byte sectors',
    [...parseDiskstats('   8       0 sda 100 0 2000 0 50 0 4000 0 0 0 0 0 0 0 0\n')],
    [['sda', {read: 2000 * 512, write: 4000 * 512}]]);
check('diskRates converts bytes per second to MB/s', diskRates(
    new Map([['sda', {read: 0, write: 1e6}]]),
    new Map([['sda', {read: 2e6, write: 0}]]),
    2
).get('sda'), {read: 1, write: 0});
check('parseMounts keeps block devices once and skips loop devices', parseMounts([
    '/dev/sda1 / ext4 rw 0 0',
    'tmpfs /tmp tmpfs rw 0 0',
    '/dev/loop0 /snap/core squashfs ro 0 0',
    '/dev/sda1 /srv/bind ext4 rw 0 0',
    '/dev/sdb1 /mnt/My\\040Disk ext4 rw 0 0'
].join('\n')), [{device: '/dev/sda1', mount: '/'}, {device: '/dev/sdb1', mount: '/mnt/My Disk'}]);
check('listDisks skips loop and zram devices', listDisks().some(name => /^(loop|zram|ram|dm-)/.test(name)), false);
const hwmon = GLib.dir_make_tmp('hwmon-XXXXXX');
const writeHwmon = (path, text) => GLib.file_set_contents(`${hwmon}/${path}`, text);
GLib.mkdir_with_parents(`${hwmon}/hwmon0`, 0o755);
GLib.mkdir_with_parents(`${hwmon}/hwmon1`, 0o755);
writeHwmon('hwmon0/name', 'nvme\n');
writeHwmon('hwmon0/temp1_input', '40000\n');
writeHwmon('hwmon1/name', 'k10temp\n');
writeHwmon('hwmon1/temp3_input', '70000\n');
writeHwmon('hwmon1/temp3_label', 'Tccd1\n');
writeHwmon('hwmon1/temp1_input', '61500\n');
writeHwmon('hwmon1/temp1_label', 'Tctl\n');
check('readCpuTemperature uses Tctl without Tdie', readCpuTemperature(hwmon), 61.5);
writeHwmon('hwmon1/temp2_input', '51500\n');
writeHwmon('hwmon1/temp2_label', 'Tdie\n');
check('readCpuTemperature prefers Tdie over the offset Tctl', readCpuTemperature(hwmon), 51.5);
check('readCpuTemperature is null without a CPU sensor', readCpuTemperature('/nonexistent'), null);
const sys = GLib.dir_make_tmp('block-XXXXXX');
const makeDir = path => GLib.mkdir_with_parents(`${sys}/${path}`, 0o755);
for (const path of ['class/sda1', 'class/nvme0n1', 'class/dm-0/slaves/sda1', 'class/dm-1/slaves/dm-0', 'class/dm-1/slaves/nvme0n1', 'dev']) {
    makeDir(path);
}
Gio.File.new_for_path(`${sys}/dev/luks`).make_symbolic_link('../dm-0', null);
check('partitionsOfDevice keeps a partition', partitionsOfDevice('/dev/sda1', `${sys}/class`), ['sda1']);
check('partitionsOfDevice follows a device-mapper link through its layers',
    partitionsOfDevice(`${sys}/dev/luks`, `${sys}/class`), ['sda1']);
check('partitionsOfDevice collects every device under a spanning volume', partitionsOfDevice('/dev/dm-1', `${sys}/class`),
    ['sda1', 'nvme0n1']);
check('partitionsOfDevice is empty for an unknown device', partitionsOfDevice('/dev/nope', `${sys}/class`), []);
check('sensorName names the partition under a mount', [
    sensorName('disk:/data', new Map([['disk:/data', 'sda1 and nvme0n1']])),
    sensorName('disk-read:sda', new Map())
], ['Disk (/data on sda1 and nvme0n1)', 'Disk read (sda)']);
const liveTemperature = readCpuTemperature();
check('readCpuTemperature reads a live value or nothing', liveTemperature === null || liveTemperature > 0, true);
check('sensorName names upstream', sensorName('net-up:eth', new Map()), 'Upstream (eth)');
check('network icons',
    [sensorIcon('net-down:eth'), sensorIcon('net-up:eth')], ['download-symbolic', 'upload-symbolic']);
check('listNetworkInterfaces skips loopback', listNetworkInterfaces().includes('lo'), false);
check('readNetCounters reads loopback', readNetCounters().has('lo'), true);
check('displayModeLabel uses GB for memory',
    ['percent', 'value', 'size', 'both'].map(mode => displayModeLabel('memory', mode)),
    ['Percentage: 98%', 'Value: 31.2GB', 'Value/max: 31.2/32GB', 'Both: 98% (31.2/32GB)']);
check('displayModeLabel uses Mbps for network',
    ['percent', 'value', 'size', 'both'].map(mode => displayModeLabel('net-down:eth', mode)),
    ['Percentage: 12%', 'Value: 123Mbps', 'Value/max: 123Mbps/1Gbps', 'Both: 12% (123Mbps/1Gbps)']);
check('displayModeLabel follows a fixed rate unit', displayModeLabel('net-down:eth', 'both', 0, 'Mbps'),
    'Both: 12% (123/1000Mbps)');
check('thresholdUnit converts from the stored unit', [
    thresholdUnit({kind: 'net-down:eth', unit: 'bits', label: ''}),
    thresholdUnit({kind: 'net-down:eth', unit: 'bytes', label: ''}),
    thresholdUnit({kind: 'net-down:eth', unit: 'Gbps'}),
    thresholdUnit({kind: 'disk-read:sda', unit: 'bytes', label: ''}),
    thresholdUnit({kind: 'disk-read:sda', unit: 'Mbps', label: ''}),
    thresholdUnit({kind: 'disk-read:sda', unit: 'KB/s'})
], [['Mbps', 1], ['MB/s', 0.125], ['Gbps', 0.001], ['MB/s', 1], ['Mbps', 8], ['KB/s', 1000]]);
check('displayModeLabel follows the chosen rate unit', displayModeLabel('net-down:eth', 'value', 1, 'bytes'),
    'Value: 15.4MB/s');
check('displayModeLabel uses the given decimals', displayModeLabel('memory', 'value', 2), 'Value: 31.2GB');
check('displayModeLabel rounds to whole GB', displayModeLabel('memory', 'value', 0), 'Value: 31GB');
const schemaSource = Gio.SettingsSchemaSource.new_from_directory('tests/.schemas', null, false);
const schema = schemaSource.lookup('org.gnome.shell.extensions.resource-monitor', false);
const newSettings = () => new Gio.Settings({settings_schema: schema, backend: Gio.memory_settings_backend_new()});
check('loadSensors reads the defaults', loadSensors(newSettings()).map(sensor => [sensor.kind, sensor.decimals]),
    [['cpu', 0], ['memory', 1], ['swap', 1]]);
const legacy = newSettings();
legacy.set_value('sensors', new GLib.Variant('a(ssdd)', [['net-up:eth', 'value', 100, 200]]));
check('loadSensors carries over the earlier format', loadSensors(legacy),
    [{kind: 'net-up:eth', display: 'value', warning: 100, critical: 200, decimals: 0, unit: 'bits', label: ''}]);
const roundTrip = newSettings();
const saved = [
    {kind: 'gpu:nvidia-0', display: 'both', warning: 80, critical: 93.5, decimals: 2, unit: 'bits', label: ''},
    {kind: 'disk-read:sda', display: 'value', warning: 300, critical: 500, decimals: 1, unit: 'bytes', label: ''},
    {kind: 'net-up:eth', display: 'both', warning: 100, critical: 200, decimals: 0, unit: 'Mbps', label: ''}
];
saveSensors(roundTrip, saved);
check('saveSensors round-trips through loadSensors', loadSensors(roundTrip), saved);
saveSensors(legacy, loadSensors(legacy));
check('saving replaces the earlier format', legacy.get_user_value('sensor-config') !== null, true);
check('saving clears the earlier format', legacy.get_user_value('sensors'), null);
const labelled = newSettings();
saveSensors(labelled, [{...saved[0], label: 'Main'}]);
check('labels round-trip and are trimmed on load', loadSensors(labelled)[0].label, 'Main');
labelled.set_value('sensor-config', new GLib.Variant('aa{sv}', [
    {kind: GLib.Variant.new_string('cpu'), label: GLib.Variant.new_string('  Box  ')}
]));
check('loadSensors trims labels', loadSensors(labelled)[0].label, 'Box');
const unitless = newSettings();
unitless.set_value('sensor-config', new GLib.Variant('aa{sv}', [{kind: GLib.Variant.new_string('disk-read:sda')}]));
check('loadSensors fills defaults for the new fields', loadSensors(unitless),
    [{kind: 'disk-read:sda', display: 'percent', warning: 750, critical: 900, decimals: 0, unit: 'bytes', label: ''}]);
check('new settings have sensible defaults', ['average-samples', 'switch-back-margin', 'panel-index']
    .map(key => newSettings().get_uint(key)).concat(newSettings().get_string('panel-box')), [1, 5, 0, 'right']);
print(failures ? `${failures} failed` : 'all passed');
imports.system.exit(failures ? 1 : 0);
