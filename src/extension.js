import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {
    cpuUsage,
    netRates,
    readCpuTimes,
    readGpus,
    readLinkSpeed,
    readMemory,
    readNetCounters
} from './sampler.js';
import {
    formatSensor,
    isGpuKind,
    isNetKind,
    loadSensors,
    netInterface,
    sensorIcon,
    sensorLevel,
    sensorName
} from './sensors.js';

const LEVELS = ['warning', 'critical'];

/**
 * Adds the resource monitor indicator to the top bar while the extension is enabled.
 */
export default class ResourceMonitorExtension extends Extension {

    /**
     * Creates the indicator and adds it to the top bar.
     */
    enable() {
        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    /**
     * Destroys the indicator.
     */
    disable() {
        this._indicator.destroy();
        this._indicator = null;
    }
}

/**
 * A top-bar button that shows one icon and value per configured sensor, lists every sensor's full reading in its menu,
 * and polls the resources on a shared timer.
 */
class Indicator extends PanelMenu.Button {

    static {
        GObject.registerClass(this);
    }

    #extension;
    #settings;
    #iconDir;
    #box;
    #placeholder;
    #sensors = [];
    #readings = new Map();
    #gpuNames = new Map();
    #menuSection;
    #previousCpu = null;
    #previousNet = null;
    #previousNetTime = 0;
    #netRates = new Map();
    #timerId = 0;
    #cancellable = new Gio.Cancellable();
    #isReadingGpus = false;
    #lastGpuError = '';
    constructor(extension) {
        super(0.5, extension.metadata.name);
        this.#extension = extension;
        this.#settings = extension.getSettings();
        this.#iconDir = extension.dir.get_child('icons');
        this.#box = new St.BoxLayout();
        this.#placeholder = new St.Icon({
            style_class: 'system-status-icon',
            gicon: new Gio.FileIcon({file: this.#iconDir.get_child('processor-symbolic.svg')})
        });
        this.#box.add_child(this.#placeholder);
        this.add_child(this.#box);
        this.#buildMenu();
        this.#buildSections();
        this.#settings.connectObject('changed', (_settings, key) => this.#onSettingChanged(key), this);
        this.connect('destroy', () => this.#onDestroy());
        this.#update();
        this.#restartTimer();
    }

    #buildMenu() {
        this.#menuSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this.#menuSection);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('Open System Monitor', () => this.#openSystemMonitor());
        this.menu.addAction('Preferences', () => this.#extension.openPreferences());
    }

    #openSystemMonitor() {
        Shell.AppSystem.get_default().lookup_app('org.gnome.SystemMonitor.desktop')?.activate();
        Main.overview.hide();
    }

    #onSettingChanged(key) {
        if (key === 'update-interval') {
            this.#restartTimer();
        } else if (key === 'sensor-config' || key === 'sensors') {
            this.#buildSections();
            this.#applyNetRates();
            this.#render();
            this.#updateGpusIfNeeded();
        }
    }

    #buildSections() {
        for (const {section} of this.#sensors) {
            section.destroy();
        }
        this.#menuSection.removeAll();
        this.#sensors = loadSensors(this.#settings).map(sensor => {
            const iconFile = this.#iconDir.get_child(`${sensorIcon(sensor.kind)}.svg`);
            const section = new Section(iconFile);
            const item = new SensorMenuItem(iconFile);
            this.#box.add_child(section);
            this.#menuSection.addMenuItem(item);
            return {sensor, section, item};
        });
    }

    #restartTimer() {
        this.#stopTimer();
        const interval = this.#settings.get_uint('update-interval');
        this.#timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, interval, () => {
            this.#update();
            return GLib.SOURCE_CONTINUE;
        });
    }

    #update() {
        const cpuTimes = readCpuTimes();
        const cpu = cpuUsage(this.#previousCpu, cpuTimes);
        this.#previousCpu = cpuTimes;
        const {memory, swap} = readMemory();
        this.#readings.set('cpu', {used: cpu, total: 1});
        this.#readings.set('memory', memory);
        this.#readings.set('swap', swap);
        this.#updateNetwork();
        this.#render();
        this.#updateGpusIfNeeded();
    }

    #updateNetwork() {
        const now = GLib.get_monotonic_time();
        const counters = readNetCounters();
        this.#netRates = netRates(this.#previousNet, counters, (now - this.#previousNetTime) / GLib.USEC_PER_SEC);
        this.#previousNet = counters;
        this.#previousNetTime = now;
        this.#applyNetRates();
    }

    #applyNetRates() {
        for (const {sensor} of this.#sensors) {
            if (isNetKind(sensor.kind)) {
                const name = netInterface(sensor.kind);
                this.#setNetReading(sensor.kind, this.#netRates.get(name), name);
            }
        }
    }

    #setNetReading(kind, rate, name) {
        if (!rate) {
            this.#readings.delete(kind);
            return;
        }
        const used = kind.startsWith('net-down:') ? rate.down : rate.up;
        this.#readings.set(kind, {used, total: readLinkSpeed(name)});
    }

    #updateGpusIfNeeded() {
        if (this.#sensors.some(({sensor}) => isGpuKind(sensor.kind))) {
            this.#updateGpus();
        } else {
            this.#storeGpus([]);
        }
    }

    async #updateGpus() {
        if (this.#isReadingGpus) return;
        this.#isReadingGpus = true;
        try {
            const {gpus, errors} = await readGpus(this.#cancellable);
            if (this.#cancellable.is_cancelled()) return;
            this.#logGpuErrors(errors);
            this.#storeGpus(gpus);
            this.#render();
        } finally {
            this.#isReadingGpus = false;
        }
    }

    #logGpuErrors(errors) {
        const message = errors.map(err => err.message).join('; ');
        if (message && message !== this.#lastGpuError) {
            console.warn(`${this.#extension.uuid}: could not read VRAM: ${message}`);
        }
        this.#lastGpuError = message;
    }

    #storeGpus(gpus) {
        for (const kind of this.#readings.keys()) {
            if (isGpuKind(kind)) {
                this.#readings.delete(kind);
            }
        }
        for (const gpu of gpus) {
            const kind = `gpu:${gpu.id}`;
            this.#readings.set(kind, gpu);
            this.#gpuNames.set(kind, gpu.name);
        }
    }

    #render() {
        for (const {sensor, section, item} of this.#sensors) {
            const reading = this.#readings.get(sensor.kind);
            const name = sensorName(sensor.kind, this.#gpuNames);
            const level = reading ? sensorLevel(sensor, reading) : 'normal';
            section.visible = Boolean(reading);
            if (reading) {
                section.setReading(formatSensor(sensor, reading), level);
                section.accessible_name = name;
            }
            // The menu always shows the full reading, whatever the sensor shows in the top bar.
            item.setReading(name, reading ? formatSensor({...sensor, display: 'both'}, reading) : 'Unavailable', level);
        }
        this.#placeholder.visible = !this.#sensors.some(({section}) => section.visible);
    }

    #onDestroy() {
        this.#stopTimer();
        this.#cancellable.cancel();
        this.#settings = null;
    }

    #stopTimer() {
        if (this.#timerId) {
            GLib.source_remove(this.#timerId);
            this.#timerId = 0;
        }
    }
}

/**
 * One icon and value pair in the top bar, coloured by its usage level.
 */
class Section extends St.BoxLayout {

    static {
        GObject.registerClass(this);
    }

    #label;
    constructor(iconFile) {
        super({style_class: 'resource-monitor-section'});
        this.add_child(new St.Icon({style_class: 'resource-monitor-icon', gicon: new Gio.FileIcon({file: iconFile})}));
        this.#label = new St.Label({style_class: 'resource-monitor-label', y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this.#label);
    }

    /**
     * Shows a new value and switches the colour to match its usage level.
     *
     * @param {string} text - The value to show.
     * @param {string} level - One of normal, warning or critical.
     */
    setReading(text, level) {
        this.#label.text = text;
        setLevelClass(this, level);
    }
}

/**
 * A menu row with a sensor's icon, name and full reading, coloured by its usage level.
 */
class SensorMenuItem extends PopupMenu.PopupBaseMenuItem {

    static {
        GObject.registerClass(this);
    }

    #name;
    #value;
    constructor(iconFile) {
        super({reactive: false, style_class: 'resource-monitor-item'});
        this.add_child(new St.Icon({style_class: 'popup-menu-icon', gicon: new Gio.FileIcon({file: iconFile})}));
        this.#name = new St.Label({x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this.#value = new St.Label({style_class: 'resource-monitor-value', y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this.#name);
        this.add_child(this.#value);
    }

    /**
     * Shows the sensor's name and reading and switches the colour to match its usage level.
     *
     * @param {string} name - The sensor's name.
     * @param {string} text - The reading to show.
     * @param {string} level - One of normal, warning or critical.
     */
    setReading(name, text, level) {
        this.#name.text = name;
        this.#value.text = text;
        this.accessible_name = level === 'normal' ? `${name}: ${text}` : `${name}: ${text}, ${level}`;
        setLevelClass(this, level);
    }
}

function setLevelClass(actor, level) {
    for (const name of LEVELS) {
        if (name === level) {
            actor.add_style_class_name(name);
        } else {
            actor.remove_style_class_name(name);
        }
    }
}
