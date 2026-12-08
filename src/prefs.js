import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import { listNetworkInterfaces, readGpus, readLinkSpeed, readMemory } from './sampler.js';
import {
    createSensor,
    DISPLAY_MODES,
    displayModeLabel,
    displayModeOf,
    hasSize,
    isNetKind,
    loadSensors,
    saveSensors,
    sensorName
} from './sensors.js';

const GIB = 1024 ** 3;

/**
 * Preferences window for adding sensors, choosing how each is shown and setting its thresholds.
 */
export default class ResourceMonitorPreferences extends ExtensionPreferences {

    /**
     * Fills the preferences window with the sensor list and general settings.
     *
     * @param {Adw.PreferencesWindow} window - The window to fill.
     * @returns {Promise<void>} - Resolves once the page is added.
     */
    async fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const resources = await this.#readResources();
        const page = new Adw.PreferencesPage();
        page.add(new SensorsEditor(settings, resources, window).group);
        page.add(this.#buildGeneralGroup(settings));
        window.add(page);
    }

    async #readResources() {
        const {memory, swap} = readMemory();
        const {gpus} = await readGpus(null);
        const gpuNames = new Map(gpus.map(gpu => [`gpu:${gpu.id}`, gpu.name]));
        const networks = listNetworkInterfaces().flatMap(name => {
            const speed = readLinkSpeed(name);
            return [[`net-down:${name}`, speed], [`net-up:${name}`, speed]];
        });
        const totals = [['cpu', 0], ['memory', memory.total], ['swap', swap.total]]
            .concat(gpus.map(gpu => [`gpu:${gpu.id}`, gpu.total]), networks);
        return new Map(totals.map(([kind, total]) => [kind, {name: sensorName(kind, gpuNames), total}]));
    }

    #buildGeneralGroup(settings) {
        const group = new Adw.PreferencesGroup({title: 'General'});
        const row = Adw.SpinRow.new_with_range(1, 10, 1);
        row.set({title: 'Update interval', subtitle: 'Seconds between updates'});
        settings.bind('update-interval', row, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(row);
        return group;
    }
}

/**
 * Edits the list of sensors: adding and removing them, their display mode, and their warning and critical thresholds,
 * which can be set as a percentage or in the resource's unit (GB, or Mbps of the link speed) with the two kept in step.
 */
class SensorsEditor {

    #settings;
    #resources;
    #group;
    #rows = [];
    #sensors = [];
    #savedJson = '';
    #isSyncing = false;
    constructor(settings, resources, window) {
        this.#settings = settings;
        this.#resources = resources;
        this.#group = new Adw.PreferencesGroup({
            title: 'Sensors',
            description: 'Shown in the top bar in this order. Each turns orange at its warning level and red at its '
                + 'critical level.'
        });
        this.#group.set_header_suffix(this.#buildAddButton(window));
        this.#reload();
        const changedId = settings.connect('changed::sensors', () => this.#onSensorsChanged());
        window.connect('close-request', () => {
            settings.disconnect(changedId);
            return false;
        });
    }

    /**
     * The preferences group holding the sensor rows.
     *
     * @returns {Adw.PreferencesGroup} - The group to add to a page.
     */
    get group() {
        return this.#group;
    }

    #buildAddButton(window) {
        const actions = new Gio.SimpleActionGroup();
        const addAction = new Gio.SimpleAction({name: 'add', parameter_type: new GLib.VariantType('s')});
        addAction.connect('activate', (_action, kind) => this.#add(kind.unpack()));
        actions.add_action(addAction);
        window.insert_action_group('sensors', actions);
        const menu = new Gio.Menu();
        for (const [kind, {name}] of this.#resources) {
            const item = Gio.MenuItem.new(name, null);
            item.set_action_and_target_value('sensors.add', new GLib.Variant('s', kind));
            menu.append_item(item);
        }
        return new Gtk.MenuButton({
            icon_name: 'list-add-symbolic',
            tooltip_text: 'Add sensor',
            menu_model: menu,
            valign: Gtk.Align.CENTER,
            css_classes: ['flat']
        });
    }

    #add(kind) {
        this.#sensors.push(createSensor(kind, this.#resources.get(kind)?.total ?? 0));
        this.#save();
        this.#reload();
        this.#rows.at(-1).expanded = true;
    }

    #reload() {
        for (const row of this.#rows) {
            this.#group.remove(row);
        }
        this.#sensors = loadSensors(this.#settings);
        this.#savedJson = JSON.stringify(this.#sensors);
        this.#rows = this.#sensors.map(sensor => this.#buildRow(sensor));
        for (const row of this.#rows) {
            this.#group.add(row);
        }
    }

    #buildRow(sensor) {
        const resource = this.#resources.get(sensor.kind);
        const total = resource?.total ?? 0;
        const row = new Adw.ExpanderRow({title: resource?.name ?? `${sensorName(sensor.kind, new Map())} (not detected)`});
        row.add_suffix(this.#buildRemoveButton(sensor));
        if (hasSize(sensor.kind)) {
            row.add_row(this.#buildDisplayRow(sensor, row));
        }
        row.add_row(this.#buildThresholdRow(sensor, 'warning', 'Warning (orange)', total, row));
        row.add_row(this.#buildThresholdRow(sensor, 'critical', 'Critical (red)', total, row));
        this.#updateSummary(sensor, row);
        return row;
    }

    #buildRemoveButton(sensor) {
        const button = new Gtk.Button({
            icon_name: 'user-trash-symbolic',
            tooltip_text: 'Remove sensor',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat']
        });
        button.connect('clicked', () => {
            this.#sensors.splice(this.#sensors.indexOf(sensor), 1);
            this.#save();
            this.#reload();
        });
        return button;
    }

    #buildDisplayRow(sensor, expander) {
        const row = new Adw.ComboRow({
            title: 'Show',
            model: Gtk.StringList.new(DISPLAY_MODES.map(([mode]) => displayModeLabel(sensor.kind, mode))),
            selected: Math.max(DISPLAY_MODES.findIndex(([mode]) => mode === sensor.display), 0)
        });
        row.connect('notify::selected', () => {
            sensor.display = DISPLAY_MODES[row.selected][0];
            this.#save();
            this.#updateSummary(sensor, expander);
        });
        return row;
    }

    #buildThresholdRow(sensor, key, title, total, expander) {
        const row = new Adw.ActionRow({title});
        const views = this.#thresholdViews(sensor, total).map(view => {
            const spin = this.#buildSpinButton(view.upper, view.step, view.digits);
            row.add_suffix(spin);
            row.add_suffix(new Gtk.Label({label: view.unit, css_classes: ['dim-label']}));
            return {...view, spin};
        });
        const showValue = value => {
            this.#isSyncing = true;
            for (const {spin, toView} of views) {
                spin.value = toView(value);
            }
            this.#isSyncing = false;
        };
        const setValue = value => {
            const ordered = key === 'warning' ? Math.min(value, sensor.critical) : Math.max(value, sensor.warning);
            sensor[key] = ordered;
            showValue(ordered);
            this.#save();
            this.#updateSummary(sensor, expander);
        };
        showValue(sensor[key]);
        // Re-parsing the rounded text on focus-out reports the displayed value; ignore it so the pinned value does not drift.
        for (const {spin, toView, toStored, digits} of views) {
            spin.connect('value-changed', () => {
                if (!this.#isSyncing && !this.#isShownValue(spin.value, toView(sensor[key]), digits)) {
                    setValue(toStored(spin.value));
                }
            });
        }
        return row;
    }

    #thresholdViews(sensor, total) {
        const {kind} = sensor;
        const same = value => value;
        if (isNetKind(kind)) {
            // A threshold saved above a since-renegotiated link speed stays visible rather than clamped.
            const upper = total > 0 ? Math.max(total, sensor.critical) : 100000;
            const mbps = {unit: 'Mbps', upper, step: 1, digits: 1, toView: same, toStored: same};
            const percent = {
                unit: '%',
                upper: upper / total * 100,
                step: 1,
                digits: 1,
                toView: value => value / total * 100,
                toStored: value => value / 100 * total
            };
            return total > 0 ? [mbps, percent] : [mbps];
        }
        const percent = {unit: '%', upper: 100, step: 1, digits: 1, toView: same, toStored: same};
        const gb = {
            unit: 'GB',
            upper: total / GIB,
            step: 0.1,
            digits: 2,
            toView: value => value / 100 * total / GIB,
            toStored: value => value * GIB / total * 100
        };
        return hasSize(kind) && total > 0 ? [percent, gb] : [percent];
    }

    #isShownValue(value, stored, digits) {
        return Math.abs(value - Number(stored.toFixed(digits))) < 1e-9;
    }

    #buildSpinButton(upper, step, digits) {
        return new Gtk.SpinButton({
            adjustment: new Gtk.Adjustment({lower: 0, upper, step_increment: step, page_increment: step * 10}),
            digits,
            width_chars: 5,
            valign: Gtk.Align.CENTER
        });
    }

    #save() {
        this.#savedJson = JSON.stringify(this.#sensors);
        saveSensors(this.#settings, this.#sensors);
    }

    #updateSummary(sensor, row) {
        const [, mode] = DISPLAY_MODES.find(([value]) => value === displayModeOf(sensor)) ?? DISPLAY_MODES[0];
        const unit = isNetKind(sensor.kind) ? 'Mbps' : '%';
        const format = value => `${Number(value.toFixed(1))}${unit}`;
        row.subtitle = `${mode} · Warning at ${format(sensor.warning)} · Critical at ${format(sensor.critical)}`;
    }

    #onSensorsChanged() {
        if (JSON.stringify(loadSensors(this.#settings)) !== this.#savedJson) {
            this.#reload();
        }
    }
}
